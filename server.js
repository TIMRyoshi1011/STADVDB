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

function createExternalPool(port, password) {
  return mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(port),
    user: process.env.DB_USER,
    password: password,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
  });
}

const pools = {
  node1: createExternalPool(
    process.env.NODE1_PORT,
    process.env.NODE1_DB_PASS
  ),
  node2: createExternalPool(
    process.env.NODE2_PORT,
    process.env.NODE2_DB_PASS
  ),
  node3: createExternalPool(
    process.env.NODE3_PORT,
    process.env.NODE3_DB_PASS
  )
};

// Application-level Reader-Writer Lock.
// Multiple readers may run together, but a writer runs exclusively.
// FIFO queueing prevents new readers from indefinitely delaying a waiting writer.
function createReaderWriterLock() {
  let activeReaders = 0;
  let activeWriter = false;
  const queue = [];

  function grantNext() {
    if (activeWriter || queue.length === 0) return;

    if (queue[0].type === 'write') {
      if (activeReaders > 0) return;
      const request = queue.shift();
      activeWriter = true;
      request.resolve(createRelease('write'));
      return;
    }

    // Grant the consecutive readers at the front of the queue together.
    while (queue.length > 0 && queue[0].type === 'read' && !activeWriter) {
      const request = queue.shift();
      activeReaders += 1;
      request.resolve(createRelease('read'));
    }
  }

  function createRelease(type) {
    let released = false;
    return function release() {
      if (released) return;
      released = true;

      if (type === 'read') activeReaders -= 1;
      else activeWriter = false;

      grantNext();
    };
  }

  function acquire(type) {
    return new Promise((resolve) => {
      const canEnterImmediately = queue.length === 0 && !activeWriter &&
        (type === 'read' || activeReaders === 0);

      if (canEnterImmediately) {
        if (type === 'read') activeReaders += 1;
        else activeWriter = true;
        resolve(createRelease(type));
        return;
      }

      queue.push({ type, resolve });
      grantNext();
    });
  }

  return {
    acquireRead: () => acquire('read'),
    acquireWrite: () => acquire('write'),
  };
}

const transactionLock = createReaderWriterLock();

// Hold the lock until the HTTP response finishes or the client disconnects.
function lockMiddleware(lockType) {
  return async (req, res, next) => {
    const release = lockType === 'read'
      ? await transactionLock.acquireRead()
      : await transactionLock.acquireWrite();

    let released = false;
    const unlock = () => {
      if (released) return;
      released = true;
      release();
    };

    res.once('finish', unlock);
    res.once('close', unlock);

    try {
      next();
    } catch (err) {
      unlock();
      next(err);
    }
  };
}

const readLock = lockMiddleware('read');
const writeLock = lockMiddleware('write');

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

async function queryOnPool(pool, sql, params = []) {
  const conn = await pool.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const [result] = await conn.query(sql, params);
    await conn.query('COMMIT');
    return result;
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

/**
 * Executes a replicated write across Central Node 1 and the matching fragment node.
 * When one node is offline (simulated or real error), executes on the survivor
 * and queues a PENDING log entry atomically via executeWriteWithRecovery.
 */
async function executeReplicatedWrite({
  targetNodeKey,
  sqlCommand,
  params,
  replaySql,
  formatSuccess,
}) {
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
        recoveryMeta = {
          recoveryQueued: true,
          targetNode: failed.nodeKey,
          survivorNode,
        };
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

  const allSucceeded =
    failures.length === 0 &&
    Object.values(status).every((v) => !v.startsWith('ERROR:'));

  return {
    httpStatus: allSucceeded ? null : 207,
    body: {
      hostedOn: APP_LOCATION,
      ...(recoveryMeta || {}),
      status,
    },
  };
}

// READ ROUTES: shared read lock

app.get('/api/status', readLock, async (req, res) => {
  const meta = [
    {
      key: 'node1',
      name: 'Node 1 (hera — Central)',
      endpoint: `${process.env.DB_HOST}:${process.env.NODE1_PORT}`,
    },
    {
      key: 'node2',
      name: 'Node 2 (artemis — <= 500k)',
      endpoint: `${process.env.DB_HOST}:${process.env.NODE2_PORT}`,
    },
    {
      key: 'node3',
      name: 'Node 3 (athena — > 500k)',
      endpoint: `${process.env.DB_HOST}:${process.env.NODE3_PORT}`,
    },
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
        const [[row]] = await pools[m.key].query(
          'SELECT COUNT(*) AS count FROM order_item'
        );

        const [[pendingRow]] = await pools[m.key].query(
          "SELECT COUNT(*) AS pending FROM order_recovery_log WHERE status = 'PENDING'"
        );

        pendingRecoveryJobs += Number(pendingRow.pending || 0);

        return {
          ...m,
          status: 'ONLINE',
          simulatedOffline: false,
          count: row.count,
        };
      } catch (err) {
        return {
          ...m,
          status: 'OFFLINE',
          simulatedOffline: false,
          count: null,
          error: err.message,
        };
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

app.get('/api/items/:orderId', readLock, async (req, res) => {
  const orderId = Number(req.params.orderId);

  if (!Number.isInteger(orderId) || orderId <= 0) {
    return res.status(400).json({
      error: 'orderId must be a positive integer.',
    });
  }

  const target = routeOrderItem(orderId);

  try {
    if (isNodeSimulatedOffline(target.key)) {
      throw new Error(`${target.key} is simulated OFFLINE`);
    }

    const [rows] = await target.pool.query(
      'SELECT orderId, productId, quantity, createdAt, updatedAt FROM order_item WHERE orderId = ?',
      [orderId]
    );

    return res.json({
      hostedOn: APP_LOCATION,
      routedTo: target.label,
      rule: target.rule,
      failover: false,
      records: rows,
    });
  } catch (err) {
    try {
      if (isNodeSimulatedOffline('node1')) {
        throw new Error('node1 is simulated OFFLINE');
      }

      const [rows] = await pools.node1.query(
        'SELECT orderId, productId, quantity, createdAt, updatedAt FROM order_item WHERE orderId = ?',
        [orderId]
      );

      return res.json({
        hostedOn: APP_LOCATION,
        routedTo: `Node 1 (hera :${process.env.NODE1_PORT} — Failover)`,
        rule: target.rule,
        failover: true,
        warning: `Primary fragment offline: ${err.message}`,
        records: rows,
      });
    } catch (centralErr) {
      return res.status(503).json({
        error: 'Both target fragment node and Central Node 1 are unreachable.',
        details: centralErr.message,
      });
    }
  }
});

app.get('/api/items', readLock, async (req, res) => {
  try {
    if (
      isNodeSimulatedOffline('node2') ||
      isNodeSimulatedOffline('node3')
    ) {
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

app.get(
  '/api/nodes/:nodeKey/items/:orderId/:productId',
  readLock,
  async (req, res) => {
    const { nodeKey } = req.params;
    const oid = Number(req.params.orderId);
    const pid = Number(req.params.productId);

    if (!VALID_NODES.includes(nodeKey)) {
      return res.status(400).json({
        error: `Invalid nodeKey: ${nodeKey}`,
      });
    }

    if (
      !Number.isInteger(oid) ||
      oid <= 0 ||
      !Number.isInteger(pid) ||
      pid <= 0
    ) {
      return res.status(400).json({
        error: 'Valid numeric orderId and productId are required.',
      });
    }

    if (isNodeSimulatedOffline(nodeKey)) {
      return res.status(503).json({
        error: `${nodeKey} is simulated OFFLINE`,
      });
    }

    try {
      const [rows] = await pools[nodeKey].query(
        'SELECT orderId, productId, quantity, createdAt, updatedAt FROM order_item WHERE orderId = ? AND productId = ?',
        [oid, pid]
      );

      return res.json({
        node: nodeKey,
        records: rows,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
);

// WRITE ROUTES: exclusive write lock

app.post('/api/items', writeLock, async (req, res) => {
  const oid = Number(req.body.orderId);
  const pid = Number(req.body.productId);
  const qty =
    req.body.quantity !== undefined && req.body.quantity !== ''
      ? Number(req.body.quantity)
      : 1;

  if (
    !Number.isInteger(oid) ||
    oid <= 0 ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !Number.isFinite(qty)
  ) {
    return res.status(400).json({
      error: 'Valid numeric orderId, productId, and quantity are required.',
    });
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
    [
      rowData.orderId,
      rowData.productId,
      rowData.quantity,
      rowData.createdAt,
      rowData.updatedAt,
    ]
  );

  const target = routeOrderItem(oid);

  try {
    const result = await executeReplicatedWrite({
      targetNodeKey: target.key,
      sqlCommand: 'INSERT INTO order_item SET ?',
      params: [rowData],
      replaySql,
      formatSuccess: () => 'COMMITTED',
    });

    res.status(result.httpStatus || 201).json({
      ...result.body,
      routedTo: target.label,
      rule: target.rule,
      inserted: rowData,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put(
  '/api/items/:orderId/:productId',
  writeLock,
  async (req, res) => {
    const oid = Number(req.params.orderId);
    const pid = Number(req.params.productId);
    const qty = Number(req.body.quantity);

    if (
      !Number.isInteger(oid) ||
      oid <= 0 ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isFinite(qty)
    ) {
      return res.status(400).json({
        error: 'Valid numeric orderId, productId, and quantity are required.',
      });
    }

    const updatedAt = nowMySQL();

    const sqlCommand =
      'UPDATE order_item SET quantity = ?, updatedAt = ? WHERE orderId = ? AND productId = ?';

    const params = [qty, updatedAt, oid, pid];
    const replaySql = mysql.format(sqlCommand, params);
    const target = routeOrderItem(oid);

    try {
      const result = await executeReplicatedWrite({
        targetNodeKey: target.key,
        sqlCommand,
        params,
        replaySql,
        formatSuccess: (r) => `UPDATED (${r.affectedRows} row)`,
      });

      res.status(result.httpStatus || 200).json({
        ...result.body,
        routedTo: target.label,
        rule: target.rule,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

app.delete(
  '/api/items/:orderId/:productId',
  writeLock,
  async (req, res) => {
    const oid = Number(req.params.orderId);
    const pid = Number(req.params.productId);

    if (
      !Number.isInteger(oid) ||
      oid <= 0 ||
      !Number.isInteger(pid) ||
      pid <= 0
    ) {
      return res.status(400).json({
        error: 'Valid numeric orderId and productId are required.',
      });
    }

    const sqlCommand =
      'DELETE FROM order_item WHERE orderId = ? AND productId = ?';

    const params = [oid, pid];
    const replaySql = mysql.format(sqlCommand, params);
    const target = routeOrderItem(oid);

    try {
      const result = await executeReplicatedWrite({
        targetNodeKey: target.key,
        sqlCommand,
        params,
        replaySql,
        formatSuccess: (r) => `DELETED (${r.affectedRows} row)`,
      });

      res.status(result.httpStatus || 200).json({
        ...result.body,
        routedTo: target.label,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Recovery-log reads use a shared read lock.

app.get('/api/recovery-logs', readLock, async (req, res) => {
  const requestedLimit = Number(req.query.limit || 25);

  const limit =
    Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 100)
      : 25;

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
    const timeDiff =
      new Date(b.createdAt).getTime() -
      new Date(a.createdAt).getTime();

    return timeDiff !== 0 ? timeDiff : b.log_id - a.log_id;
  });

  res.json({
    logs: logs.slice(0, limit),
    simulatedStates: getSimulatedNodeStates(),
  });
});

// Recovery-log deletion uses an exclusive write lock.

app.delete(
  '/api/recovery-logs/:nodeKey/:logId',
  writeLock,
  async (req, res) => {
    const { nodeKey } = req.params;
    const logId = Number(req.params.logId);

    if (!VALID_NODES.includes(nodeKey)) {
      return res.status(400).json({
        error: `Invalid nodeKey: ${nodeKey}`,
      });
    }

    if (!Number.isInteger(logId) || logId <= 0) {
      return res.status(400).json({
        error: 'Valid numeric logId is required.',
      });
    }

    if (isNodeSimulatedOffline(nodeKey)) {
      return res.status(503).json({
        error: `${nodeKey} is simulated OFFLINE`,
      });
    }

    try {
      const result = await queryOnPool(
        pools[nodeKey],
        "DELETE FROM order_recovery_log WHERE log_id = ? AND status = 'COMPLETED'",
        [logId]
      );

      return res.json({
        node: nodeKey,
        logId,
        deletedRows: result.affectedRows ?? 0,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
);

// Node state changes use an exclusive write lock.

app.post('/api/nodes/:nodeKey/offline', writeLock, (req, res) => {
  const { nodeKey } = req.params;

  if (!VALID_NODES.includes(nodeKey)) {
    return res.status(400).json({
      error: `Invalid nodeKey: ${nodeKey}`,
    });
  }

  setNodeSimulatedOffline(nodeKey, true);

  res.json({
    node: nodeKey,
    status: 'OFFLINE',
    simulatedOffline: true,
    simulatedStates: getSimulatedNodeStates(),
  });
});

app.post('/api/nodes/:nodeKey/online', writeLock, async (req, res) => {
  const { nodeKey } = req.params;

  if (!VALID_NODES.includes(nodeKey)) {
    return res.status(400).json({
      error: `Invalid nodeKey: ${nodeKey}`,
    });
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

// Recovery simulation uses an exclusive write lock because it directly
// modifies database rows, changes node states, and executes recovery.

app.post('/api/simulate/recovery', writeLock, async (req, res) => {
  const scenario = req.body?.scenario;
  const rawConc = Number(req.body?.concurrency ?? 3);

  const concurrency = Number.isInteger(rawConc)
    ? Math.max(1, Math.min(rawConc, 5))
    : 3;

  const scenarios = {
    case1_2_node2: {
      mode: 'insert',
      orderId: 499981,
      fragment: 'node2',
      failedNode: 'node1',
      survivorNode: 'node2',
    },
    case1_2_node3: {
      mode: 'insert',
      orderId: 1000981,
      fragment: 'node3',
      failedNode: 'node1',
      survivorNode: 'node3',
    },
    case3_4_node2: {
      mode: 'update',
      orderId: 499982,
      fragment: 'node2',
      failedNode: 'node2',
      survivorNode: 'node1',
    },
    case3_4_node3: {
      mode: 'update',
      orderId: 1000982,
      fragment: 'node3',
      failedNode: 'node3',
      survivorNode: 'node1',
    },
  };

  const cfg = scenarios[scenario];

  if (!cfg) {
    return res.status(400).json({
      error:
        'Invalid scenario. Expected case1_2_node2, case1_2_node3, case3_4_node2, or case3_4_node3.',
    });
  }

  const productIds = Array.from(
    { length: concurrency },
    (_, idx) => 951 + idx
  );

  const steps = [];
  let recoveryResult = null;
  let consistencyVerified = false;

  try {
    for (const k of VALID_NODES) {
      setNodeSimulatedOffline(k, false);
    }

    // Pre-clean synthetic rows.
    await Promise.all(
      productIds.flatMap((pid) => [
        queryOnPool(
          pools.node1,
          'DELETE FROM order_item WHERE orderId = ? AND productId = ?',
          [cfg.orderId, pid]
        ),
        queryOnPool(
          pools[cfg.fragment],
          'DELETE FROM order_item WHERE orderId = ? AND productId = ?',
          [cfg.orderId, pid]
        ),
      ])
    );

    if (cfg.mode === 'update') {
      const seedTs = nowMySQL();

      await Promise.all(
        productIds.flatMap((pid) => {
          const row = {
            orderId: cfg.orderId,
            productId: pid,
            quantity: 10,
            createdAt: seedTs,
            updatedAt: seedTs,
          };

          return [
            queryOnPool(
              pools.node1,
              'INSERT INTO order_item SET ?',
              [row]
            ),
            queryOnPool(
              pools[cfg.fragment],
              'INSERT INTO order_item SET ?',
              [row]
            ),
          ];
        })
      );

      steps.push({
        step: 'Seed initial rows (quantity=10)',
        orderId: cfg.orderId,
        productIds,
      });
    }

    setNodeSimulatedOffline(cfg.failedNode, true);

    steps.push({
      step: `Simulated ${cfg.failedNode} OFFLINE`,
      simulatedStates: getSimulatedNodeStates(),
    });

    const queuedResults = await Promise.all(
      productIds.map((pid, idx) => {
        const ts = nowMySQL();

        if (cfg.mode === 'insert') {
          const row = {
            orderId: cfg.orderId,
            productId: pid,
            quantity: 10 + idx,
            createdAt: ts,
            updatedAt: ts,
          };

          const replaySql = mysql.format(
            'INSERT INTO order_item (orderId, productId, quantity, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE quantity = VALUES(quantity), updatedAt = VALUES(updatedAt)',
            [
              row.orderId,
              row.productId,
              row.quantity,
              row.createdAt,
              row.updatedAt,
            ]
          );

          return executeWriteWithRecovery({
            pools,
            targetNode: cfg.failedNode,
            survivorNode: cfg.survivorNode,
            sqlCommand: 'INSERT INTO order_item SET ?',
            params: [row],
            replaySql,
          }).then((r) => ({
            orderId: cfg.orderId,
            productId: pid,
            quantity: row.quantity,
            ...r,
          }));
        }

        const newQty = 20 + idx * 10;

        const sqlCommand =
          'UPDATE order_item SET quantity = ?, updatedAt = ? WHERE orderId = ? AND productId = ?';

        const params = [newQty, ts, cfg.orderId, pid];

        return executeWriteWithRecovery({
          pools,
          targetNode: cfg.failedNode,
          survivorNode: cfg.survivorNode,
          sqlCommand,
          params,
          replaySql: mysql.format(sqlCommand, params),
        }).then((r) => ({
          orderId: cfg.orderId,
          productId: pid,
          quantity: newQty,
          ...r,
        }));
      })
    );

    steps.push({
      step: `Executed ${concurrency} concurrent ${cfg.mode.toUpperCase()}s on ${cfg.survivorNode} with PENDING logs`,
      queuedResults,
    });

    setNodeSimulatedOffline(cfg.failedNode, false);

    recoveryResult = await runRecovery(pools, cfg.failedNode);

    steps.push({
      step: `Brought ${cfg.failedNode} ONLINE and ran recovery`,
      recovery: recoveryResult,
    });

    const [n1Rows] = await pools.node1.query(
      `SELECT orderId, productId, quantity
      FROM order_item
      WHERE orderId = ?
      AND productId IN (${productIds.map(() => '?').join(',')})
      ORDER BY productId ASC`,
      [cfg.orderId, ...productIds]
    );

    const [fragRows] = await pools[cfg.fragment].query(
      `SELECT orderId, productId, quantity
      FROM order_item
      WHERE orderId = ?
      AND productId IN (${productIds.map(() => '?').join(',')})
      ORDER BY productId ASC`,
      [cfg.orderId, ...productIds]
    );

    const logIds = queuedResults.map((q) => q.logId);

    const [logStatuses] = await pools[cfg.survivorNode].query(
      `SELECT log_id, target_node, status FROM order_recovery_log WHERE log_id IN (${logIds.map(() => '?').join(',')}) ORDER BY log_id ASC`,
      logIds
    );

    consistencyVerified =
      n1Rows.length === concurrency &&
      fragRows.length === concurrency &&
      n1Rows.every(
        (r, i) =>
          r.productId === fragRows[i].productId &&
          r.quantity === fragRows[i].quantity
      ) &&
      logStatuses.every((l) => l.status === 'COMPLETED');

    steps.push({
      step: 'Verified post-recovery consistency & log COMPLETED status',
      consistencyVerified,
      node1Rows: n1Rows,
      fragmentRows: fragRows,
      logStatuses,
    });

    await Promise.all(
      productIds.flatMap((pid) => [
        queryOnPool(
          pools.node1,
          'DELETE FROM order_item WHERE orderId = ? AND productId = ?',
          [cfg.orderId, pid]
        ),
        queryOnPool(
          pools[cfg.fragment],
          'DELETE FROM order_item WHERE orderId = ? AND productId = ?',
          [cfg.orderId, pid]
        ),
      ])
    );

    res.json({
      scenario,
      failedNode: cfg.failedNode,
      survivorNode: cfg.survivorNode,
      concurrency,
      consistencyVerified,
      recovery: recoveryResult,
      steps,
    });
  } catch (err) {
    res.status(500).json({
      error: err.message,
      steps,
    });
  } finally {
    for (const k of VALID_NODES) {
      setNodeSimulatedOffline(k, false);
    }
  }
});

const PORT = Number(process.env.PORT || 3000);

app.listen(PORT, '0.0.0.0', () => {
  console.log(
    `[${APP_LOCATION}] DDB Web App (ecomm_source.order_item) running at http://localhost:${PORT}`
  );
});