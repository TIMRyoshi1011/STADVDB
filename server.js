require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');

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

function nowMySQL() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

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

async function logPendingRecovery(targetNode, sqlCommand) {
  const createdAt = nowMySQL();
  for (const [nodeKey, pool] of Object.entries(pools)) {
    if (nodeKey === targetNode) continue;
    try {
      await pool.query(
        'INSERT INTO order_recovery_log (target_node, sql_command, status, createdAt) VALUES (?, ?, ?, ?)',
        [targetNode, sqlCommand, 'PENDING', createdAt]
      );
      return true;
    } catch {
    }
  }
  return false;
}

async function processRecoveryLogs() {
  let replayed = 0;
  let remaining = 0;

  for (const [logHostKey, logPool] of Object.entries(pools)) {
    let pendingRows = [];
    try {
      const [rows] = await logPool.query(
        "SELECT log_id, target_node, sql_command FROM order_recovery_log WHERE status = 'PENDING' ORDER BY log_id ASC"
      );
      pendingRows = rows;
    } catch {
      continue;
    }

    for (const row of pendingRows) {
      const targetPool = pools[row.target_node];
      if (!targetPool) continue;

      try {
        await targetPool.query(row.sql_command);
        await logPool.query("UPDATE order_recovery_log SET status = 'DONE' WHERE log_id = ?", [row.log_id]);
        replayed++;
        console.log(`[RECOVERY] Replayed log #${row.log_id} onto ${row.target_node} (from ${logHostKey})`);
      } catch {
        remaining++;
      }
    }
  }

  return { replayed, remaining };
}

setInterval(() => {
  processRecoveryLogs().catch(() => {});
}, 5000);

app.get('/api/status', async (req, res) => {
  const recovery = await processRecoveryLogs();

  const meta = [
    { key: 'node1', name: 'Node 1 (hera — Central)', endpoint: `${process.env.DB_HOST}:${process.env.NODE1_PORT}` },
    { key: 'node2', name: 'Node 2 (artemis — <= 500k)', endpoint: `${process.env.DB_HOST}:${process.env.NODE2_PORT}` },
    { key: 'node3', name: 'Node 3 (athena — > 500k)', endpoint: `${process.env.DB_HOST}:${process.env.NODE3_PORT}` },
  ];

  const nodes = await Promise.all(
    meta.map(async (m) => {
      try {
        const [[row]] = await pools[m.key].query('SELECT COUNT(*) AS count FROM order_item');
        return { ...m, status: 'ONLINE', count: row.count };
      } catch (err) {
        return { ...m, status: 'OFFLINE', count: null, error: err.message };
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
    pendingRecoveryJobs: recovery.remaining,
    justRecovered: recovery.replayed,
  });
});

app.get('/api/items/:orderId', async (req, res) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    return res.status(400).json({ error: 'orderId must be a positive integer.' });
  }

  const target = routeOrderItem(orderId);

  try {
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

app.get('/api/items', async (req, res) => {
  try {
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

app.post('/api/items', async (req, res) => {
  const oid = Number(req.body.orderId);
  const pid = Number(req.body.productId);
  const qty = req.body.quantity !== undefined && req.body.quantity !== '' ? Number(req.body.quantity) : 1;

  if (!Number.isInteger(oid) || oid <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return res.status(400).json({ error: 'Valid numeric orderId and productId are required.' });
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
  const status = {};

  for (const [k, pool] of [
    ['node1', pools.node1],
    [target.key, target.pool],
  ]) {
    try {
      await pool.query('INSERT INTO order_item SET ?', [rowData]);
      status[k] = 'COMMITTED';
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        status[k] = `ERROR: ${err.message}`;
      } else {
        const logged = await logPendingRecovery(k, replaySql);
        status[k] = logged
          ? `LOGGED IN order_recovery_log (${err.code || err.message})`
          : `FAILED & NO SURVIVING LOG NODE (${err.message})`;
      }
    }
  }

  const allCommitted = status.node1 === 'COMMITTED' && status[target.key] === 'COMMITTED';
  res.status(allCommitted ? 201 : 207).json({
    hostedOn: APP_LOCATION,
    routedTo: target.label,
    rule: target.rule,
    inserted: rowData,
    status,
  });
});

app.put('/api/items/:orderId/:productId', async (req, res) => {
  const oid = Number(req.params.orderId);
  const pid = Number(req.params.productId);
  const qty = Number(req.body.quantity);
  const updatedAt = nowMySQL();

  const replaySql = mysql.format(
    'UPDATE order_item SET quantity = ?, updatedAt = ? WHERE orderId = ? AND productId = ?',
    [qty, updatedAt, oid, pid]
  );

  const target = routeOrderItem(oid);
  const status = {};

  for (const [k, pool] of [
    ['node1', pools.node1],
    [target.key, target.pool],
  ]) {
    try {
      const [r] = await pool.query(
        'UPDATE order_item SET quantity = ?, updatedAt = ? WHERE orderId = ? AND productId = ?',
        [qty, updatedAt, oid, pid]
      );
      status[k] = `UPDATED (${r.affectedRows} row)`;
    } catch (err) {
      const logged = await logPendingRecovery(k, replaySql);
      status[k] = logged
        ? `LOGGED IN order_recovery_log (${err.code || err.message})`
        : `FAILED (${err.message})`;
    }
  }

  res.json({
    hostedOn: APP_LOCATION,
    routedTo: target.label,
    rule: target.rule,
    status,
  });
});

app.delete('/api/items/:orderId/:productId', async (req, res) => {
  const oid = Number(req.params.orderId);
  const pid = Number(req.params.productId);

  const replaySql = mysql.format('DELETE FROM order_item WHERE orderId = ? AND productId = ?', [oid, pid]);

  const target = routeOrderItem(oid);
  const status = {};

  for (const [k, pool] of [
    ['node1', pools.node1],
    [target.key, target.pool],
  ]) {
    try {
      const [r] = await pool.query('DELETE FROM order_item WHERE orderId = ? AND productId = ?', [oid, pid]);
      status[k] = `DELETED (${r.affectedRows} row)`;
    } catch (err) {
      const logged = await logPendingRecovery(k, replaySql);
      status[k] = logged
        ? `LOGGED IN order_recovery_log (${err.code || err.message})`
        : `FAILED (${err.message})`;
    }
  }

  res.json({
    hostedOn: APP_LOCATION,
    routedTo: target.label,
    status,
  });
});

app.get('/api/recovery-logs', async (req, res) => {
  const logs = [];
  for (const [k, pool] of Object.entries(pools)) {
    try {
      const [rows] = await pool.query(
        'SELECT log_id, target_node, sql_command, status, createdAt FROM order_recovery_log ORDER BY log_id DESC LIMIT 10'
      );
      logs.push(...rows.map((r) => ({ loggedOn: k, ...r })));
    } catch {
    }
  }
  res.json({ logs });
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[${APP_LOCATION}] DDB Web App (ecomm_source.order_item) running at http://localhost:${PORT}`);
});
