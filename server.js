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
    connectTimeout: 5000,
    enableKeepAlive: true,
  });
}

const pools = {
  node1: createExternalPool(process.env.NODE1_PORT), // 61258 -> hera (Central)
  node2: createExternalPool(process.env.NODE2_PORT), // 61259 -> artemis (<= 500000)
  node3: createExternalPool(process.env.NODE3_PORT), // 61260 -> athena (> 500000)
};

/**
 * Horizontal Fragmentation Criterion on source_order_id:
 * - source_order_id <= 500000 -> Node 2 (artemis :61259)
 * - source_order_id > 500000  -> Node 3 (athena :61260)
 */
function routeOrderItem(sourceOrderId) {
  const id = Number(sourceOrderId);
  if (id <= SPLIT_ID) {
    return {
      key: 'node2',
      label: `Node 2 (artemis :${process.env.NODE2_PORT})`,
      pool: pools.node2,
      rule: `source_order_id <= ${SPLIT_ID}`,
    };
  }
  return {
    key: 'node3',
    label: `Node 3 (athena :${process.env.NODE3_PORT})`,
    pool: pools.node3,
    rule: `source_order_id > ${SPLIT_ID}`,
  };
}

// 1. Cluster Health & Fragment Completeness Verification
app.get('/api/status', async (req, res) => {
  const meta = [
    { key: 'node1', name: 'Node 1 (hera — Central)', endpoint: `${process.env.DB_HOST}:${process.env.NODE1_PORT}` },
    { key: 'node2', name: 'Node 2 (artemis — <= 500k)', endpoint: `${process.env.DB_HOST}:${process.env.NODE2_PORT}` },
    { key: 'node3', name: 'Node 3 (athena — > 500k)', endpoint: `${process.env.DB_HOST}:${process.env.NODE3_PORT}` },
  ];

  const nodes = await Promise.all(
    meta.map(async (m) => {
      try {
        const [[row]] = await pools[m.key].query('SELECT COUNT(*) AS count FROM orderitem');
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
  });
});

// 2. Targeted Read by source_order_id (Routes to Node 2 or Node 3, fails over to Node 1)
app.get('/api/items/:sourceOrderId', async (req, res) => {
  const sourceOrderId = Number(req.params.sourceOrderId);
  if (!Number.isInteger(sourceOrderId) || sourceOrderId <= 0) {
    return res.status(400).json({ error: 'source_order_id must be a positive integer.' });
  }

  const target = routeOrderItem(sourceOrderId);

  try {
    const [rows] = await target.pool.query(
      'SELECT order_item_id, source_order_id, order_number, quantity, sales_amount FROM orderitem WHERE source_order_id = ?',
      [sourceOrderId]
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
        'SELECT order_item_id, source_order_id, order_number, quantity, sales_amount FROM orderitem WHERE source_order_id = ?',
        [sourceOrderId]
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

// 3. Distributed UNION Sample Across Nodes 2 & 3
app.get('/api/items', async (req, res) => {
  try {
    const [[r2], [r3]] = await Promise.all([
      pools.node2.query(
        'SELECT order_item_id, source_order_id, order_number, quantity, sales_amount, "Node 2 (<=500k)" AS fragment FROM orderitem ORDER BY source_order_id ASC LIMIT 5'
      ),
      pools.node3.query(
        'SELECT order_item_id, source_order_id, order_number, quantity, sales_amount, "Node 3 (>500k)" AS fragment FROM orderitem ORDER BY source_order_id ASC LIMIT 5'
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

// 4. Replicated Insert (Writes to Central Node 1 AND matching Fragment Node)
app.post('/api/items', async (req, res) => {
  const { order_item_id, source_order_id, order_number, quantity, sales_amount } = req.body;
  const itemId = Number(order_item_id);
  const orderId = Number(source_order_id);

  if (!Number.isInteger(itemId) || itemId <= 0 || !Number.isInteger(orderId) || orderId <= 0) {
    return res.status(400).json({ error: 'Valid numeric order_item_id and source_order_id are required.' });
  }

  const rowData = {
    order_item_id: itemId,
    source_order_id: orderId,
    order_number: order_number || `ORD-${orderId}`,
    quantity: quantity !== undefined && quantity !== '' ? Number(quantity) : 1,
    sales_amount: sales_amount !== undefined && sales_amount !== '' ? Number(sales_amount) : 0.0,
  };

  const target = routeOrderItem(orderId);
  const status = {};

  for (const [k, pool] of [
    ['node1', pools.node1],
    [target.key, target.pool],
  ]) {
    try {
      await pool.query('INSERT INTO orderitem SET ?', [rowData]);
      status[k] = 'COMMITTED';
    } catch (err) {
      status[k] = `ERROR: ${err.message}`;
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

// 5. Replicated Update (Updates quantity & sales_amount on Node 1 AND matching Fragment Node)
app.put('/api/items/:orderItemId/:sourceOrderId', async (req, res) => {
  const itemId = Number(req.params.orderItemId);
  const orderId = Number(req.params.sourceOrderId);
  const { quantity, sales_amount } = req.body;

  const target = routeOrderItem(orderId);
  const status = {};

  for (const [k, pool] of [
    ['node1', pools.node1],
    [target.key, target.pool],
  ]) {
    try {
      const [r] = await pool.query(
        'UPDATE orderitem SET quantity = ?, sales_amount = ? WHERE order_item_id = ? AND source_order_id = ?',
        [Number(quantity), Number(sales_amount), itemId, orderId]
      );
      status[k] = `UPDATED (${r.affectedRows} row)`;
    } catch (err) {
      status[k] = `ERROR: ${err.message}`;
    }
  }

  res.json({
    hostedOn: APP_LOCATION,
    routedTo: target.label,
    rule: target.rule,
    status,
  });
});

// 6. Replicated Delete (Deletes from Central Node 1 AND matching Fragment Node)
app.delete('/api/items/:orderItemId/:sourceOrderId', async (req, res) => {
  const itemId = Number(req.params.orderItemId);
  const orderId = Number(req.params.sourceOrderId);
  const target = routeOrderItem(orderId);
  const status = {};

  for (const [k, pool] of [
    ['node1', pools.node1],
    [target.key, target.pool],
  ]) {
    try {
      const [r] = await pool.query(
        'DELETE FROM orderitem WHERE order_item_id = ? AND source_order_id = ?',
        [itemId, orderId]
      );
      status[k] = `DELETED (${r.affectedRows} row)`;
    } catch (err) {
      status[k] = `ERROR: ${err.message}`;
    }
  }

  res.json({
    hostedOn: APP_LOCATION,
    routedTo: target.label,
    status,
  });
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[${APP_LOCATION}] External DDB Web App running at http://localhost:${PORT}`);
});