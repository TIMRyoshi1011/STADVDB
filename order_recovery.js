const mysql = require('mysql2/promise');

const VALID_NODES = ['node1', 'node2', 'node3'];

const simulatedOffline = {
  node1: false,
  node2: false,
  node3: false,
};

const recoveryInFlight = new Map();

function assertValidNode(nodeKey) {
  if (!VALID_NODES.includes(nodeKey)) {
    throw new Error(`Invalid node key: ${nodeKey}`);
  }
}

function isNodeSimulatedOffline(nodeKey) {
  return Boolean(simulatedOffline[nodeKey]);
}

function setNodeSimulatedOffline(nodeKey, isOffline) {
  assertValidNode(nodeKey);
  simulatedOffline[nodeKey] = Boolean(isOffline);
  return simulatedOffline[nodeKey];
}

function getSimulatedNodeStates() {
  return { ...simulatedOffline };
}

function nowMySQL() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Checks if a node is reachable (and not simulated offline) and returns a dedicated pooled connection.
 * Callers must call conn.release() when done.
 */
async function checkNodeConnection(pool, nodeKey) {
  if (isNodeSimulatedOffline(nodeKey)) {
    return { alive: false, reason: 'Simulated OFFLINE' };
  }
  if (!pool) {
    return { alive: false, reason: `Pool not configured for ${nodeKey}` };
  }

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.ping();
    return { alive: true, conn };
  } catch (err) {
    if (conn) conn.release();
    return { alive: false, reason: err.message };
  }
}

/**
 * Executes a write on the surviving node and records the pending replay command
 * in order_recovery_log within a single atomic transaction (Cases 1 and 3).
 */
async function executeWriteWithRecovery({
  pools,
  targetNode,
  survivorNode,
  sqlCommand,
  params,
  replaySql,
}) {
  assertValidNode(targetNode);
  assertValidNode(survivorNode);

  if (isNodeSimulatedOffline(survivorNode)) {
    throw new Error(`Survivor node ${survivorNode} is simulated OFFLINE.`);
  }

  const survivorConn = await pools[survivorNode].getConnection();
  try {
    await survivorConn.query('START TRANSACTION');
    const [writeResult] = await survivorConn.query(sqlCommand, params);
    const [logResult] = await survivorConn.query(
      "INSERT INTO order_recovery_log (target_node, sql_command, status, createdAt) VALUES (?, ?, 'PENDING', ?)",
      [targetNode, replaySql, nowMySQL()]
    );
    await survivorConn.query('COMMIT');

    return {
      status: 'PENDING locally queued',
      survivorNode,
      targetNode,
      logId: logResult.insertId,
      affectedRows: writeResult.affectedRows ?? 0,
    };
  } catch (err) {
    try {
      await survivorConn.query('ROLLBACK');
    } catch {
      // Ignore rollback failure when connection is already broken
    }
    throw err;
  } finally {
    survivorConn.release();
  }
}

/**
 * Replays PENDING logs onto targetNodeName from its survivor source node(s)
 * and marks each replayed log as COMPLETED (Cases 2 and 4).
 */
async function runRecoveryInternal(pools, targetNodeName) {
  assertValidNode(targetNodeName);
  console.log(`\n=== Initiating Recovery Protocol for ${targetNodeName} ===`);

  const targetStatus = await checkNodeConnection(pools[targetNodeName], targetNodeName);
  if (!targetStatus.alive) {
    console.log(`[Recovery Process] Aborting: ${targetNodeName} is still offline (${targetStatus.reason}).\n`);
    return {
      status: 'ABORTED',
      targetNode: targetNodeName,
      reason: targetStatus.reason,
      replayedTotal: 0,
      replayedLogs: [],
      skippedSources: [],
      errors: [],
    };
  }

  const targetConn = targetStatus.conn;
  const sourceNodes = targetNodeName === 'node1' ? ['node2', 'node3'] : ['node1'];
  let replayedTotal = 0;
  const replayedLogs = [];
  const skippedSources = [];
  const errors = [];

  try {
    console.log(`[Recovery Process] ${targetNodeName} is ONLINE. Starting statement-based replay...`);

    for (const sourceName of sourceNodes) {
      const sourceStatus = await checkNodeConnection(pools[sourceName], sourceName);
      if (!sourceStatus.alive) {
        console.log(`[Recovery Process] Skipping ${sourceName} as it is currently offline (${sourceStatus.reason}).`);
        skippedSources.push(sourceName);
        continue;
      }

      const sourceConn = sourceStatus.conn;
      try {
        const [rows] = await sourceConn.query(
          "SELECT log_id, sql_command FROM order_recovery_log WHERE target_node = ? AND status = 'PENDING' ORDER BY log_id ASC",
          [targetNodeName]
        );

        if (rows.length === 0) {
          console.log(`[Recovery Process] No pending logs found on ${sourceName} targeting ${targetNodeName}.`);
        } else {
          console.log(`[Recovery Process] Found ${rows.length} pending transaction(s) on ${sourceName}. Replaying...`);
        }

        for (const row of rows) {
          let targetCommitted = false;
          try {
            await targetConn.query('START TRANSACTION');
            await targetConn.query(row.sql_command);
            await targetConn.query('COMMIT');
            targetCommitted = true;

            await sourceConn.query('START TRANSACTION');
            await sourceConn.query(
              "UPDATE order_recovery_log SET status = 'COMPLETED' WHERE log_id = ?",
              [row.log_id]
            );
            await sourceConn.query('COMMIT');

            replayedTotal++;
            replayedLogs.push({
              log_id: row.log_id,
              sourceNode: sourceName,
              sql_command: row.sql_command,
              status: 'COMPLETED',
            });
            console.log(`[Recovery Process] -> Successfully applied log_id ${row.log_id} to ${targetNodeName}.`);
          } catch (rowErr) {
            const connToRollback = targetCommitted ? sourceConn : targetConn;
            try {
              await connToRollback.query('ROLLBACK');
            } catch {
              // Ignore rollback failure
            }
            errors.push({
              log_id: row.log_id,
              sourceNode: sourceName,
              stage: targetCommitted ? 'mark_completed' : 'replay_target',
              error: rowErr.message,
            });
            console.error(`[Recovery Process] Failed log_id ${row.log_id} from ${sourceName}: ${rowErr.message}`);
          }
        }
      } catch (err) {
        errors.push({ sourceNode: sourceName, stage: 'fetch_logs', error: err.message });
        console.error(`[Recovery Process] Error during replay from ${sourceName}:`, err.message);
      } finally {
        sourceConn.release();
      }
    }
  } finally {
    targetConn.release();
  }

  console.log(`[Recovery Process] Recovery complete. ${replayedTotal} transactions successfully replayed to ${targetNodeName}.\n`);
  return {
    status: 'Recovery COMPLETE',
    targetNode: targetNodeName,
    replayedTotal,
    replayedLogs,
    skippedSources,
    errors,
  };
}

/**
 * Serializes recovery per target node so concurrent triggers share the active run.
 */
function runRecovery(pools, targetNodeName) {
  if (recoveryInFlight.has(targetNodeName)) {
    return recoveryInFlight.get(targetNodeName);
  }
  const promise = runRecoveryInternal(pools, targetNodeName).finally(() => {
    recoveryInFlight.delete(targetNodeName);
  });
  recoveryInFlight.set(targetNodeName, promise);
  return promise;
}

if (require.main === module) {
  require('dotenv').config();
  const target = process.argv[2];
  if (!VALID_NODES.includes(target)) {
    console.log('Usage: node order_recovery.js <node1|node2|node3>');
    process.exit(target ? 1 : 0);
  }

  const createPool = (port, password) =>
    mysql.createPool({
      host: process.env.DB_HOST,
      port: Number(port),
      user: process.env.DB_USER,
      password: password,
      database: process.env.DB_NAME,
      waitForConnections: true,
      connectionLimit: 4,
      connectTimeout: 4000,
    });

  const cliPools = {
    node1: createPool(process.env.NODE1_PORT, process.env.NODE1_DB_PASS),
    node2: createPool(process.env.NODE2_PORT, process.env.NODE2_DB_PASS),
    node3: createPool(process.env.NODE3_PORT, process.env.NODE3_DB_PASS),
  };

  runRecovery(cliPools, target)
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error('Recovery CLI failed:', err.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      await Promise.all(Object.values(cliPools).map((p) => p.end().catch(() => {})));
    });
}

module.exports = {
  VALID_NODES,
  isNodeSimulatedOffline,
  setNodeSimulatedOffline,
  getSimulatedNodeStates,
  nowMySQL,
  checkNodeConnection,
  executeWriteWithRecovery,
  runRecovery,
};
