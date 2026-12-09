require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');
const {
  VALID_NODES,
  isNodeSimulatedOffline,
  setNodeSimulatedOffline,
  getSimulatedNodeStates,
  nowMySQL,
  executeWriteWithRecovery,
  runRecovery,
} = require('./order_recovery');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const SPLIT_ID = Number(process.env.SPLIT_THRESHOLD || 500000);
const APP_LOCATION = process.env.APP_LOCATION || 'External Web Server';

function createExternalPool(port) {
  return mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(port),
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    connectTimeout: 4000,
    enableKeepAlive: true,
  });
}

const pools = {
  node1: createExternalPool(process.env.NODE1_PORT),
  node2: createExternalPool(process.env.NODE2_PORT),
  node3: createExternalPool(process.env.NODE3_PORT),
};

function routeOrderItem(orderId) {
  const id = Number(orderId);
  if (id <= SPLIT_ID) {
    return {
      key: 'node2',
      label: `Node 2 (artemis :${process.env.NODE2_PORT})`,
      pool: pools.node2,
      rule: `orderId <= ${SPLIT_ID}`,
    };
  }
  return {
    key: 'node3',
    label: `Node 3 (athena :${process.env.NODE3_PORT})`,
    pool: pools.node3,
    rule: `orderId > ${SPLIT_ID}`,
  };
}

function parseSleepSeconds(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { value: 0 };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 60) {
    return { error: 'sleepSeconds must be a number between 0 and 60.' };
  }
  return { value: n };
}

function getNodeLabel(nodeKey) {
  switch (nodeKey) {
    case 'node1':
      return `Node 1 (hera :${process.env.NODE1_PORT} — Central)`;
    case 'node2':
      return `Node 2 (artemis :${process.env.NODE2_PORT})`;
    case 'node3':
      return `Node 3 (athena :${process.env.NODE3_PORT})`;
    default:
      return nodeKey;
  }
}

async function runTimedTransaction(pool, sql, params = [], { sleepSeconds = 0, sleepBeforeQuery = false } = {}) {
  const conn = await pool.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [[startRow]] = await conn.query("SELECT DATE_FORMAT(NOW(6), '%Y-%m-%d %H:%i:%s.%f') AS ts");
    if (sleepBeforeQuery && sleepSeconds > 0) {
      await conn.query('SELECT SLEEP(?)', [sleepSeconds]);
    }
    const [result] = await conn.query(sql, params);
    if (!sleepBeforeQuery && sleepSeconds > 0) {
      await conn.query('SELECT SLEEP(?)', [sleepSeconds]);
    }
    const [[endRow]] = await conn.query("SELECT DATE_FORMAT(NOW(6), '%Y-%m-%d %H:%i:%s.%f') AS ts");
    await conn.query('COMMIT');
    const [[commitRow]] = await conn.query("SELECT DATE_FORMAT(NOW(6), '%Y-%m-%d %H:%i:%s.%f') AS ts");
    return {
      result,
      timestamps: {
        start: startRow.ts,
        end: endRow.ts,
        committed: commitRow.ts,
      },
    };
  } catch (err) {
    try {
      await conn.query('ROLLBACK');
    } catch {
      // Ignore rollback error
    }
    throw err;
  } finally {
    conn.release();
  }
}

async function queryOnPool(pool, sql, params = []) {
  const { result } = await runTimedTransaction(pool, sql, params);
  return result;
}

/**
 * Executes a replicated write across Central Node 1 and the matching fragment node.
 * When one node is offline (simulated or real error), executes on the survivor
 * and queues a PENDING log entry atomically via executeWriteWithRecovery.
 */
async function executeReplicatedWrite({ targetNodeKey, sqlCommand, params, replaySql, formatSuccess }) {
  const n1Offline = isNodeSimulatedOffline('node1');
  const fragOffline = isNodeSimulatedOffline(targetNodeKey);

  if (n1Offline && fragOffline) {
    return {
      httpStatus: 503,
      body: {
        error: `Both Central Node 1 and ${targetNodeKey} are offline.`,
      },
    };
  }

  if (n1Offline || fragOffline) {
    const targetNode = n1Offline ? 'node1' : targetNodeKey;
    const survivorNode = n1Offline ? targetNodeKey : 'node1';
    const queued = await executeWriteWithRecovery({
      pools,
      targetNode,
      survivorNode,
      sqlCommand,
      params,
      replaySql,
    });

    return {
      httpStatus: 207,
      body: {
        hostedOn: APP_LOCATION,
        recoveryQueued: true,
        targetNode,
        survivorNode,
        logId: queued.logId,
        status: {
          [survivorNode]: 'COMMITTED',
          [targetNode]: queued.status,
        },
      },
    };
  }

  const status = {};
  const pairs = [
    ['node1', pools.node1],
    [targetNodeKey, pools[targetNodeKey]],
  ];
  const failures = [];

  for (const [nodeKey, pool] of pairs) {
    try {
      const result = await queryOnPool(pool, sqlCommand, params);
      status[nodeKey] = formatSuccess(result);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        status[nodeKey] = `ERROR: ${err.message}`;
      } else {
        failures.push({ nodeKey, err });
      }
    }
  }

  let recoveryMeta = null;
  if (failures.length === 1) {
    const failed = failures[0];
    const survivorNode = failed.nodeKey === 'node1' ? targetNodeKey : 'node1';
    if (!status[survivorNode]?.startsWith('ERROR:')) {
      try {
        await queryOnPool(
          pools[survivorNode],
          "INSERT INTO order_recovery_log (target_node, sql_command, status, createdAt) VALUES (?, ?, 'PENDING', ?)",
          [failed.nodeKey, replaySql, nowMySQL()]
        );
        status[failed.nodeKey] = 'PENDING locally queued';
        recoveryMeta = { recoveryQueued: true, targetNode: failed.nodeKey, survivorNode };
      } catch (logErr) {
        status[failed.nodeKey] = `FAILED & LOG ERROR (${logErr.message})`;
      }
    } else {
      status[failed.nodeKey] = `FAILED (${failed.err.message})`;
    }
  } else if (failures.length === 2) {
    return {
      httpStatus: 503,
      body: {
        error: 'Both Central Node 1 and target fragment node failed.',
        details: failures.map((f) => `${f.nodeKey}: ${f.err.message}`),
      },
    };
  }

  const allSucceeded = failures.length === 0 && Object.values(status).every((v) => !v.startsWith('ERROR:'));
  return {
    httpStatus: allSucceeded ? null : 207,
    body: {
      hostedOn: APP_LOCATION,
      ...(recoveryMeta || {}),
      status,
    },
  };
}

app.get('/api/status', async (req, res) => {
  const meta = [
    { key: 'node1', name: 'Node 1 (hera — Central)', endpoint: `${process.env.DB_HOST}:${process.env.NODE1_PORT}` },
    { key: 'node2', name: 'Node 2 (artemis — <= 500k)', endpoint: `${process.env.DB_HOST}:${process.env.NODE2_PORT}` },
    { key: 'node3', name: 'Node 3 (athena — > 500k)', endpoint: `${process.env.DB_HOST}:${process.env.NODE3_PORT}` },
  ];

  let pendingRecoveryJobs = 0;

  const nodes = await Promise.all(
    meta.map(async (m) => {
      if (isNodeSimulatedOffline(m.key)) {
        return {
          ...m,
          status: 'OFFLINE',
          simulatedOffline: true,
          count: null,
          error: 'Simulated node failure (offline)',
        };
      }
      try {
        const [[row]] = await pools[m.key].query('SELECT COUNT(*) AS count FROM order_item');
        const [[pendingRow]] = await pools[m.key].query(
          "SELECT COUNT(*) AS pending FROM order_recovery_log WHERE status = 'PENDING'"
        );
        pendingRecoveryJobs += Number(pendingRow.pending || 0);
        return { ...m, status: 'ONLINE', simulatedOffline: false, count: row.count };
      } catch (err) {
        return { ...m, status: 'OFFLINE', simulatedOffline: false, count: null, error: err.message };
      }
    })
  );

  const n1 = nodes[0].count;
  const n2 = nodes[1].count;
  const n3 = nodes[2].count;
  const combined = n2 !== null && n3 !== null ? n2 + n3 : null;

  res.json({
    hostedOn: APP_LOCATION,
    nodes,
    combined,
    node1Total: n1,
    isComplete: combined !== null && combined === n1,
    pendingRecoveryJobs,
    simulatedStates: getSimulatedNodeStates(),
  });
});

app.get('/api/items/:orderId', async (req, res) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    return res.status(400).json({ error: 'orderId must be a positive integer.' });
  }

  const nodeParam = req.query.node !== undefined && req.query.node !== '' ? String(req.query.node) : 'auto';
  if (nodeParam !== 'auto' && !VALID_NODES.includes(nodeParam)) {
    return res.status(400).json({ error: `Invalid node: ${nodeParam}` });
  }

  const sleepParsed = parseSleepSeconds(req.query.sleep);
  if (sleepParsed.error) {
    return res.status(400).json({ error: sleepParsed.error });
  }
  const sleepSeconds = sleepParsed.value;

  let productId = null;
  if (req.query.productId !== undefined && req.query.productId !== '') {
    productId = Number(req.query.productId);
    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: 'productId must be a positive integer.' });
    }
  }

  let sql = 'SELECT orderId, productId, quantity, createdAt, updatedAt FROM order_item WHERE orderId = ?';
  const params = [orderId];
  if (productId !== null) {
    sql += ' AND productId = ?';
    params.push(productId);
  }

  if (VALID_NODES.includes(nodeParam)) {
    if (isNodeSimulatedOffline(nodeParam)) {
      return res.status(503).json({ error: `${nodeParam} is simulated OFFLINE` });
    }
    try {
      const { result, timestamps } = await runTimedTransaction(pools[nodeParam], sql, params, {
        sleepSeconds,
        sleepBeforeQuery: true,
      });
      return res.json({
        hostedOn: APP_LOCATION,
        mode: 'SINGLE_NODE',
        node: nodeParam,
        routedTo: getNodeLabel(nodeParam),
        rule: `Direct read on ${nodeParam}`,
        isolationLevel: 'REPEATABLE READ (Default)',
        sleepSeconds,
        timestamps,
        failover: false,
        records: result,
      });
    } catch (err) {
      return res.status(503).json({ error: err.message });
    }
  }

  const target = routeOrderItem(orderId);
  try {
    if (isNodeSimulatedOffline('node1')) {
      throw new Error('node1 is simulated OFFLINE');
    }
    const { result, timestamps } = await runTimedTransaction(pools.node1, sql, params, {
      sleepSeconds,
      sleepBeforeQuery: true,
    });
    return res.json({
      hostedOn: APP_LOCATION,
      mode: 'AUTO',
      routedTo: getNodeLabel('node1'),
      rule: 'Central Node (Node 1 first)',
      isolationLevel: 'REPEATABLE READ (Default)',
      sleepSeconds,
      timestamps,
      failover: false,
      records: result,
    });
  } catch (err) {
    try {
      if (isNodeSimulatedOffline(target.key)) {
        throw new Error(`${target.key} is simulated OFFLINE`);
      }
      const { result, timestamps } = await runTimedTransaction(target.pool, sql, params, {
        sleepSeconds,
        sleepBeforeQuery: true,
      });
      return res.json({
        hostedOn: APP_LOCATION,
        mode: 'AUTO',
        routedTo: `${target.label} — Failover`,
        rule: target.rule,
        isolationLevel: 'REPEATABLE READ (Default)',
        sleepSeconds,
        timestamps,
        failover: true,
        warning: `Central Node 1 offline: ${err.message}`,
        records: result,
      });
    } catch (fragErr) {
      return res.status(503).json({
        error: 'Both Central Node 1 and target fragment node are unreachable.',
        details: fragErr.message,
      });
    }
  }
});

app.get('/api/items', async (req, res) => {
  try {
    if (isNodeSimulatedOffline('node2') || isNodeSimulatedOffline('node3')) {
      return res.status(503).json({
        error: 'Cannot compute fragment UNION while Node 2 or Node 3 is offline.',
        simulatedStates: getSimulatedNodeStates(),
      });
    }
    const [[r2], [r3]] = await Promise.all([
      pools.node2.query(
        'SELECT orderId, productId, quantity, createdAt, updatedAt, "Node 2 (<=500k)" AS fragment FROM order_item ORDER BY orderId ASC LIMIT 5'
      ),
      pools.node3.query(
        'SELECT orderId, productId, quantity, createdAt, updatedAt, "Node 3 (>500k)" AS fragment FROM order_item ORDER BY orderId ASC LIMIT 5'
      ),
    ]);
    res.json({
      hostedOn: APP_LOCATION,
      source: 'UNION of Node 2 (:61259) + Node 3 (:61260)',
      records: [...r2, ...r3],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/nodes/:nodeKey/items/:orderId/:productId', async (req, res) => {
  const { nodeKey } = req.params;
  const oid = Number(req.params.orderId);
  const pid = Number(req.params.productId);

  if (!VALID_NODES.includes(nodeKey)) {
    return res.status(400).json({ error: `Invalid nodeKey: ${nodeKey}` });
  }
  if (!Number.isInteger(oid) || oid <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return res.status(400).json({ error: 'Valid numeric orderId and productId are required.' });
  }
  if (isNodeSimulatedOffline(nodeKey)) {
    return res.status(503).json({ error: `${nodeKey} is simulated OFFLINE` });
  }

  try {
    const [rows] = await pools[nodeKey].query(
      'SELECT orderId, productId, quantity, createdAt, updatedAt FROM order_item WHERE orderId = ? AND productId = ?',
      [oid, pid]
    );
    return res.json({ node: nodeKey, records: rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

async function handleWriteRequest({
  req,
  res,
  routedTarget,
  sqlCommand,
  params,
  replaySql,
  formatSuccess,
  autoStatus,
  singleStatus,
  includeRule = true,
  extraBody = {},
}) {
  const rawNode = req.body?.targetNode ?? req.query?.targetNode ?? 'auto';
  const targetNode = rawNode === '' ? 'auto' : String(rawNode);
  if (targetNode !== 'auto' && !VALID_NODES.includes(targetNode)) {
    return res.status(400).json({ error: `Invalid targetNode: ${targetNode}` });
  }

  const sleepParsed = parseSleepSeconds(req.body?.sleepSeconds ?? req.query?.sleepSeconds ?? 0);
  if (sleepParsed.error) {
    return res.status(400).json({ error: sleepParsed.error });
  }
  const sleepSeconds = sleepParsed.value;

  if (VALID_NODES.includes(targetNode)) {
    if (isNodeSimulatedOffline(targetNode)) {
      return res.status(503).json({ error: `${targetNode} is simulated OFFLINE.` });
    }
    try {
      const { result, timestamps } = await runTimedTransaction(pools[targetNode], sqlCommand, params, {
        sleepSeconds,
        sleepBeforeQuery: false,
      });
      return res.status(singleStatus).json({
        hostedOn: APP_LOCATION,
        mode: 'SINGLE_NODE',
        targetNode,
        routedTo: getNodeLabel(targetNode),
        isolationLevel: 'REPEATABLE READ (Default)',
        sleepSeconds,
        timestamps,
        status: {
          [targetNode]: formatSuccess(result),
        },
        ...extraBody,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  try {
    const result = await executeReplicatedWrite({
      targetNodeKey: routedTarget.key,
      sqlCommand,
      params,
      replaySql,
      formatSuccess,
    });

    return res.status(result.httpStatus || autoStatus).json({
      ...result.body,
      isolationLevel: 'REPEATABLE READ (Default)',
      routedTo: routedTarget.label,
      ...(includeRule ? { rule: routedTarget.rule } : {}),
      ...extraBody,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

app.post('/api/items', async (req, res) => {
  const oid = Number(req.body.orderId);
  const pid = Number(req.body.productId);
  const qty = req.body.quantity !== undefined && req.body.quantity !== '' ? Number(req.body.quantity) : 1;

  if (!Number.isInteger(oid) || oid <= 0 || !Number.isInteger(pid) || pid <= 0 || !Number.isFinite(qty)) {
    return res.status(400).json({ error: 'Valid numeric orderId, productId, and quantity are required.' });
  }

  const ts = nowMySQL();
  const rowData = {
    orderId: oid,
    productId: pid,
    quantity: qty,
    createdAt: req.body.createdAt || ts,
    updatedAt: req.body.updatedAt || ts,
  };

  const replaySql = mysql.format(
    'INSERT INTO order_item (orderId, productId, quantity, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE quantity = VALUES(quantity), updatedAt = VALUES(updatedAt)',
    [rowData.orderId, rowData.productId, rowData.quantity, rowData.createdAt, rowData.updatedAt]
  );

  const target = routeOrderItem(oid);
  return handleWriteRequest({
    req,
    res,
    routedTarget: target,
    sqlCommand: 'INSERT INTO order_item SET ?',
    params: [rowData],
    replaySql,
    formatSuccess: () => 'COMMITTED',
    autoStatus: 201,
    singleStatus: 201,
    includeRule: true,
    extraBody: { inserted: rowData },
  });
});

app.put('/api/items/:orderId/:productId', async (req, res) => {
  const oid = Number(req.params.orderId);
  const pid = Number(req.params.productId);
  const qty = Number(req.body.quantity);

  if (!Number.isInteger(oid) || oid <= 0 || !Number.isInteger(pid) || pid <= 0 || !Number.isFinite(qty)) {
    return res.status(400).json({ error: 'Valid numeric orderId, productId, and quantity are required.' });
  }

  const updatedAt = nowMySQL();
  const sqlCommand = 'UPDATE order_item SET quantity = ?, updatedAt = ? WHERE orderId = ? AND productId = ?';
  const params = [qty, updatedAt, oid, pid];
  const replaySql = mysql.format(sqlCommand, params);

  const target = routeOrderItem(oid);
  return handleWriteRequest({
    req,
    res,
    routedTarget: target,
    sqlCommand,
    params,
    replaySql,
    formatSuccess: (r) => `UPDATED (${r.affectedRows} row)`,
    autoStatus: 200,
    singleStatus: 200,
    includeRule: true,
  });
});

app.delete('/api/items/:orderId/:productId', async (req, res) => {
  const oid = Number(req.params.orderId);
  const pid = Number(req.params.productId);

  if (!Number.isInteger(oid) || oid <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return res.status(400).json({ error: 'Valid numeric orderId and productId are required.' });
  }

  const sqlCommand = 'DELETE FROM order_item WHERE orderId = ? AND productId = ?';
  const params = [oid, pid];
  const replaySql = mysql.format(sqlCommand, params);

  const target = routeOrderItem(oid);
  return handleWriteRequest({
    req,
    res,
    routedTarget: target,
    sqlCommand,
    params,
    replaySql,
    formatSuccess: (r) => `DELETED (${r.affectedRows} row)`,
    autoStatus: 200,
    singleStatus: 200,
    includeRule: false,
  });
});

app.get('/api/recovery-logs', async (req, res) => {
  const requestedLimit = Number(req.query.limit || 25);
  const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;

  const logs = [];
  for (const [k, pool] of Object.entries(pools)) {
    if (isNodeSimulatedOffline(k)) continue;
    try {
      const [rows] = await pool.query(
        'SELECT log_id, target_node, sql_command, status, createdAt FROM order_recovery_log ORDER BY log_id DESC LIMIT ?',
        [limit]
      );
      logs.push(...rows.map((r) => ({ loggedOn: k, ...r })));
    } catch {
      // Skip unreachable node
    }
  }

  logs.sort((a, b) => {
    const timeDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    return timeDiff !== 0 ? timeDiff : b.log_id - a.log_id;
  });

  res.json({
    logs: logs.slice(0, limit),
    simulatedStates: getSimulatedNodeStates(),
  });
});

app.delete('/api/recovery-logs/:nodeKey/:logId', async (req, res) => {
  const { nodeKey } = req.params;
  const logId = Number(req.params.logId);

  if (!VALID_NODES.includes(nodeKey)) {
    return res.status(400).json({ error: `Invalid nodeKey: ${nodeKey}` });
  }
  if (!Number.isInteger(logId) || logId <= 0) {
    return res.status(400).json({ error: 'Valid numeric logId is required.' });
  }
  if (isNodeSimulatedOffline(nodeKey)) {
    return res.status(503).json({ error: `${nodeKey} is simulated OFFLINE` });
  }

  try {
    const result = await queryOnPool(
      pools[nodeKey],
      "DELETE FROM order_recovery_log WHERE log_id = ? AND status = 'COMPLETED'",
      [logId]
    );
    return res.json({ node: nodeKey, logId, deletedRows: result.affectedRows ?? 0 });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/nodes/:nodeKey/offline', (req, res) => {
  const { nodeKey } = req.params;
  if (!VALID_NODES.includes(nodeKey)) {
    return res.status(400).json({ error: `Invalid nodeKey: ${nodeKey}` });
  }
  setNodeSimulatedOffline(nodeKey, true);
  res.json({
    node: nodeKey,
    status: 'OFFLINE',
    simulatedOffline: true,
    simulatedStates: getSimulatedNodeStates(),
  });
});

app.post('/api/nodes/:nodeKey/online', async (req, res) => {
  const { nodeKey } = req.params;
  if (!VALID_NODES.includes(nodeKey)) {
    return res.status(400).json({ error: `Invalid nodeKey: ${nodeKey}` });
  }
  setNodeSimulatedOffline(nodeKey, false);
  try {
    const recovery = await runRecovery(pools, nodeKey);
    res.json({
      node: nodeKey,
      status: 'ONLINE',
      simulatedOffline: false,
      simulatedStates: getSimulatedNodeStates(),
      recovery,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[${APP_LOCATION}] DDB Web App (ecomm_source.order_item) running at http://localhost:${PORT}`);
});
