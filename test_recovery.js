const fs = require('fs');
const path = require('path');
const assert = require('assert');

function parseArgs(argv) {
  let baseUrl = process.env.TEST_BASE_URL || 'http://localhost:3000';
  let keepLogs = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) {
      baseUrl = argv[i + 1];
      i++;
    } else if (argv[i] === '--keep-logs') {
      keepLogs = true;
    }
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), keepLogs };
}

async function api(baseUrl, method, endpoint, body) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${endpoint}`, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function bringAllNodesOnline(baseUrl) {
  for (const node of ['node1', 'node2', 'node3']) {
    try {
      await api(baseUrl, 'POST', `/api/nodes/${node}/online`);
    } catch {
      // Best-effort cleanup
    }
  }
}

async function cleanupOrderItems(baseUrl, orderId, productIds) {
  await Promise.all(
    productIds.map((pid) => api(baseUrl, 'DELETE', `/api/items/${orderId}/${pid}`).catch(() => {}))
  );
}

async function cleanupRecoveryLogs(baseUrl, entries) {
  if (!entries || entries.length === 0) return;
  await Promise.all(
    entries.map(({ node, logId }) =>
      api(baseUrl, 'DELETE', `/api/recovery-logs/${node}/${logId}`).catch(() => {})
    )
  );
}

async function runCase1And2Trial(baseUrl, trial, createdLogEntries, keepLogs) {
  const { trialNum, orderId, survivor } = trial;
  const productIds = [901, 902, 903];
  const quantities = [11, 12, 13];
  const start = Date.now();

  await cleanupOrderItems(baseUrl, orderId, productIds);

  // --- CASE 1: Node 1 Failure & Asynchronous Queueing on Survivor ---
  const offlineRes = await api(baseUrl, 'POST', '/api/nodes/node1/offline');
  assert.strictEqual(offlineRes.status, 200, 'Expected 200 setting node1 offline');
  assert.strictEqual(offlineRes.data.status, 'OFFLINE');

  const insertResponses = await Promise.all(
    productIds.map((pid, idx) =>
      api(baseUrl, 'POST', '/api/items', {
        orderId,
        productId: pid,
        quantity: quantities[idx],
      })
    )
  );

  const logIds = [];
  for (const r of insertResponses) {
    assert.strictEqual(r.status, 207, `Case 1 expected HTTP 207, got ${r.status}: ${JSON.stringify(r.data)}`);
    assert.strictEqual(r.data.status?.node1, 'PENDING locally queued');
    assert.strictEqual(r.data.status?.[survivor], 'COMMITTED');
    assert.ok(Number.isInteger(r.data.logId), 'Expected numeric logId');
    logIds.push(r.data.logId);
    createdLogEntries.push({ node: survivor, logId: r.data.logId });
  }

  for (let i = 0; i < productIds.length; i++) {
    const nodeCheck = await api(baseUrl, 'GET', `/api/nodes/${survivor}/items/${orderId}/${productIds[i]}`);
    assert.strictEqual(nodeCheck.status, 200);
    assert.strictEqual(nodeCheck.data.records?.length, 1, `Expected row on ${survivor}`);
    assert.strictEqual(nodeCheck.data.records[0].quantity, quantities[i]);
  }

  const pendingLogsRes = await api(baseUrl, 'GET', '/api/recovery-logs?limit=50');
  assert.strictEqual(pendingLogsRes.status, 200);
  for (const logId of logIds) {
    const entry = pendingLogsRes.data.logs.find(
      (l) => l.log_id === logId && l.loggedOn === survivor && l.target_node === 'node1'
    );
    assert.ok(entry, `Expected log_id ${logId} on ${survivor} targeting node1`);
    assert.strictEqual(entry.status, 'PENDING');
  }

  const case1Ms = Date.now() - start;

  // --- CASE 2: Node 1 Recovery & Replay ---
  const c2Start = Date.now();
  const onlineRes = await api(baseUrl, 'POST', '/api/nodes/node1/online');
  assert.strictEqual(onlineRes.status, 200);
  assert.strictEqual(onlineRes.data.status, 'ONLINE');
  assert.strictEqual(onlineRes.data.recovery?.status, 'Recovery COMPLETE');
  assert.ok(
    onlineRes.data.recovery?.replayedTotal >= productIds.length,
    `Expected >= ${productIds.length} replayed logs, got ${onlineRes.data.recovery?.replayedTotal}`
  );

  for (let i = 0; i < productIds.length; i++) {
    const n1Check = await api(baseUrl, 'GET', `/api/nodes/node1/items/${orderId}/${productIds[i]}`);
    assert.strictEqual(n1Check.status, 200);
    assert.strictEqual(n1Check.data.records?.length, 1, `Expected recovered row on node1 for product ${productIds[i]}`);
    assert.strictEqual(n1Check.data.records[0].quantity, quantities[i]);
  }

  const completedLogsRes = await api(baseUrl, 'GET', '/api/recovery-logs?limit=50');
  for (const logId of logIds) {
    const entry = completedLogsRes.data.logs.find(
      (l) => l.log_id === logId && l.loggedOn === survivor && l.target_node === 'node1'
    );
    assert.ok(entry, `Expected completed log_id ${logId} on ${survivor}`);
    assert.strictEqual(entry.status, 'COMPLETED');
  }

  const case2Ms = Date.now() - c2Start;
  await cleanupOrderItems(baseUrl, orderId, productIds);
  if (!keepLogs) {
    await cleanupRecoveryLogs(baseUrl, logIds.map((logId) => ({ node: survivor, logId })));
  }

  return {
    case1: {
      caseName: 'Case 1: Central Node Failure (Node 2/Node 3 to Node 1)',
      trialNum,
      passed: true,
      orderId,
      productIds,
      quantities,
      survivor,
      target: 'node1',
      logIds,
      durationMs: case1Ms,
      detail: `Committed 3 concurrent INSERTs on ${survivor}; queued log_ids [${logIds.join(', ')}] as PENDING targeting node1`,
    },
    case2: {
      caseName: 'Case 2: Central Node Recovery (Node 1)',
      trialNum,
      passed: true,
      orderId,
      productIds,
      quantities,
      survivor,
      target: 'node1',
      logIds,
      replayedTotal: onlineRes.data.recovery.replayedTotal,
      durationMs: case2Ms,
      detail: `Replayed ${onlineRes.data.recovery.replayedTotal} logs to node1; all 3 rows verified on node1; log_ids [${logIds.join(', ')}] marked COMPLETED`,
    },
  };
}

async function runCase3And4Trial(baseUrl, trial, createdLogEntries, keepLogs) {
  const { trialNum, orderId, fragment } = trial;
  const productIds = [901, 902, 903];
  const initialQty = 10;
  const updatedQuantities = [25, 35, 45];

  await cleanupOrderItems(baseUrl, orderId, productIds);

  // Seed initial rows while all nodes are online
  const seedResponses = await Promise.all(
    productIds.map((pid) =>
      api(baseUrl, 'POST', '/api/items', {
        orderId,
        productId: pid,
        quantity: initialQty,
      })
    )
  );
  for (const r of seedResponses) {
    assert.strictEqual(r.status, 201, `Seed expected HTTP 201, got ${r.status}: ${JSON.stringify(r.data)}`);
  }

  // --- CASE 3: Fragment Node Failure & Asynchronous Queueing on Node 1 ---
  const c3Start = Date.now();
  const offlineRes = await api(baseUrl, 'POST', `/api/nodes/${fragment}/offline`);
  assert.strictEqual(offlineRes.status, 200);
  assert.strictEqual(offlineRes.data.status, 'OFFLINE');

  const updateResponses = await Promise.all(
    productIds.map((pid, idx) =>
      api(baseUrl, 'PUT', `/api/items/${orderId}/${pid}`, {
        quantity: updatedQuantities[idx],
      })
    )
  );

  const logIds = [];
  for (const r of updateResponses) {
    assert.strictEqual(r.status, 207, `Case 3 expected HTTP 207, got ${r.status}: ${JSON.stringify(r.data)}`);
    assert.strictEqual(r.data.status?.node1, 'COMMITTED');
    assert.strictEqual(r.data.status?.[fragment], 'PENDING locally queued');
    assert.ok(Number.isInteger(r.data.logId), 'Expected numeric logId');
    logIds.push(r.data.logId);
    createdLogEntries.push({ node: 'node1', logId: r.data.logId });
  }

  for (let i = 0; i < productIds.length; i++) {
    const n1Check = await api(baseUrl, 'GET', `/api/nodes/node1/items/${orderId}/${productIds[i]}`);
    assert.strictEqual(n1Check.status, 200);
    assert.strictEqual(n1Check.data.records?.length, 1);
    assert.strictEqual(n1Check.data.records[0].quantity, updatedQuantities[i]);
  }

  const pendingLogsRes = await api(baseUrl, 'GET', '/api/recovery-logs?limit=50');
  for (const logId of logIds) {
    const entry = pendingLogsRes.data.logs.find(
      (l) => l.log_id === logId && l.loggedOn === 'node1' && l.target_node === fragment
    );
    assert.ok(entry, `Expected log_id ${logId} on node1 targeting ${fragment}`);
    assert.strictEqual(entry.status, 'PENDING');
  }

  const case3Ms = Date.now() - c3Start;

  // --- CASE 4: Fragment Node Recovery & Replay ---
  const c4Start = Date.now();
  const onlineRes = await api(baseUrl, 'POST', `/api/nodes/${fragment}/online`);
  assert.strictEqual(onlineRes.status, 200);
  assert.strictEqual(onlineRes.data.status, 'ONLINE');
  assert.strictEqual(onlineRes.data.recovery?.status, 'Recovery COMPLETE');
  assert.ok(
    onlineRes.data.recovery?.replayedTotal >= productIds.length,
    `Expected >= ${productIds.length} replayed logs, got ${onlineRes.data.recovery?.replayedTotal}`
  );

  for (let i = 0; i < productIds.length; i++) {
    const fragCheck = await api(baseUrl, 'GET', `/api/nodes/${fragment}/items/${orderId}/${productIds[i]}`);
    assert.strictEqual(fragCheck.status, 200);
    assert.strictEqual(fragCheck.data.records?.length, 1);
    assert.strictEqual(
      fragCheck.data.records[0].quantity,
      updatedQuantities[i],
      `Expected ${fragment} quantity ${updatedQuantities[i]} after recovery`
    );
  }

  const completedLogsRes = await api(baseUrl, 'GET', '/api/recovery-logs?limit=50');
  for (const logId of logIds) {
    const entry = completedLogsRes.data.logs.find(
      (l) => l.log_id === logId && l.loggedOn === 'node1' && l.target_node === fragment
    );
    assert.ok(entry, `Expected completed log_id ${logId} on node1`);
    assert.strictEqual(entry.status, 'COMPLETED');
  }

  const case4Ms = Date.now() - c4Start;
  await cleanupOrderItems(baseUrl, orderId, productIds);
  if (!keepLogs) {
    await cleanupRecoveryLogs(baseUrl, logIds.map((logId) => ({ node: 'node1', logId })));
  }

  return {
    case3: {
      caseName: 'Case 3: Fragment Node Failure (Node 1 to Node 2/Node 3)',
      trialNum,
      passed: true,
      orderId,
      productIds,
      initialQty,
      updatedQuantities,
      survivor: 'node1',
      target: fragment,
      logIds,
      durationMs: case3Ms,
      detail: `Committed 3 concurrent UPDATEs (qty -> [${updatedQuantities.join(', ')}]) on node1; queued log_ids [${logIds.join(', ')}] as PENDING targeting ${fragment}`,
    },
    case4: {
      caseName: 'Case 4: Fragment Node Recovery (Node 2/Node 3)',
      trialNum,
      passed: true,
      orderId,
      productIds,
      updatedQuantities,
      survivor: 'node1',
      target: fragment,
      logIds,
      replayedTotal: onlineRes.data.recovery.replayedTotal,
      durationMs: case4Ms,
      detail: `Replayed ${onlineRes.data.recovery.replayedTotal} logs to ${fragment}; quantities [${updatedQuantities.join(', ')}] matched node1; log_ids [${logIds.join(', ')}] marked COMPLETED`,
    },
  };
}

function buildMarkdownReport(baseUrl, results) {
  const now = new Date().toISOString();
  const c1 = results.filter((r) => r.caseId === 'case1');
  const c2 = results.filter((r) => r.caseId === 'case2');
  const c3 = results.filter((r) => r.caseId === 'case3');
  const c4 = results.filter((r) => r.caseId === 'case4');

  const formatData = (trials, mode) =>
    trials
      .map((t) =>
        mode === 'insert'
          ? `T${t.trialNum}: orderId=${t.orderId}, productIds=[${t.productIds.join(',')}], qty=[${t.quantities.join(',')}], survivor=${t.survivor}, log_ids=[${t.logIds.join(',')}]`
          : `T${t.trialNum}: orderId=${t.orderId}, productIds=[${t.productIds.join(',')}], qty: ${t.initialQty ?? 10} -> [${t.updatedQuantities.join(',')}], target=${t.target}, log_ids=[${t.logIds.join(',')}]`
      )
      .join('<br>');

  const formatResult = (trials, expectedStatus) => {
    const passed = trials.filter((t) => t.passed).length;
    const avgMs = Math.round(trials.reduce((acc, t) => acc + t.durationMs, 0) / trials.length);
    return `${passed}/${trials.length} PASS (${expectedStatus}; avg ${avgMs} ms). ${trials.map((t) => `T${t.trialNum}: ${t.detail}`).join(' ')}`;
  };

  const lines = [
    '# Global Failure and Recovery — Test Results',
    '',
    `- **Run Timestamp:** ${now}`,
    `- **Target Server:** ${baseUrl}`,
    `- **Total Passed:** ${results.filter((r) => r.passed).length}/${results.length} trials (4 cases x 3 trials)`,
    '',
    '## Methods and Results Table',
    '',
    '| Test Case | Setup | Recovery Mechanism | Simulation | Test Data | Test Result |',
    '| --- | --- | --- | --- | --- | --- |',
    `| Case 1: Central Node Failure: Node 2/Node 3 to Node 1 | Node 2 or Node 3 attempts concurrent INSERTs to Node 1 while Node 1 is offline. | Commits to Node 2 or Node 3 inside a transaction and records failed Node 1 commands in survivor's \`order_recovery_log\` with status \`PENDING\`. | Simulated Node 1 offline (\`POST /api/nodes/node1/offline\`) and sent 3 concurrent INSERTs. | ${formatData(c1, 'insert')} | ${formatResult(c1, 'HTTP 207, PENDING logged')} |`,
    `| Case 2: Central Node Recovery: Node 1 | Node 1 recovers and comes back online. | Runs \`runRecovery('node1')\`, replays \`PENDING\` INSERTs from Node 2/Node 3 in \`log_id\` order inside transactions, and updates log status to \`COMPLETED\`. | Simulated Node 1 recovery (\`POST /api/nodes/node1/online\`) and verified Node 1 rows + log statuses. | ${formatData(c2, 'insert')} | ${formatResult(c2, 'Recovery COMPLETE, rows match, logs COMPLETED')} |`,
    `| Case 3: Fragment Node Failure: Node 1 to Node 2/Node 3 | Node 1 attempts concurrent UPDATEs to Node 2 or Node 3 while the fragment node is offline. | Commits to Node 1 inside a transaction and records failed fragment commands in Node 1's \`order_recovery_log\` with status \`PENDING\`. | Simulated Node 2/Node 3 offline (\`POST /api/nodes/<node>/offline\`) and sent 3 concurrent UPDATEs. | ${formatData(c3, 'update')} | ${formatResult(c3, 'HTTP 207, PENDING logged')} |`,
    `| Case 4: Fragment Node Recovery: Node 2/Node 3 | Node 2 or Node 3 recovers and comes back online. | Runs \`runRecovery('<fragment>')\`, replays \`PENDING\` UPDATEs from Node 1 in \`log_id\` order inside transactions, and updates log status to \`COMPLETED\`. | Simulated Node 2/Node 3 recovery (\`POST /api/nodes/<node>/online\`) and verified fragment rows + log statuses. | ${formatData(c4, 'update')} | ${formatResult(c4, 'Recovery COMPLETE, quantities match, logs COMPLETED')} |`,
    '',
    '## Detailed Trial Log',
    '',
    '| Trial | Case | Order ID | Target Node | Survivor Node | Log IDs | Duration (ms) | Status | Notes |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...results.map(
      (r) =>
        `| ${r.trialNum} | ${r.caseName} | ${r.orderId} | ${r.target} | ${r.survivor} | ${r.logIds.join(', ')} | ${r.durationMs} | ${r.passed ? 'PASS' : 'FAIL'} | ${r.detail} |`
    ),
    '',
  ];

  return lines.join('\n');
}

async function main() {
  const { baseUrl, keepLogs } = parseArgs(process.argv.slice(2));
  console.log(`Running Global Failure & Recovery tests (3 trials per case, keepLogs=${keepLogs}) against ${baseUrl}\n`);

  const case12Trials = [
    { trialNum: 1, orderId: 499991, survivor: 'node2' },
    { trialNum: 2, orderId: 1000991, survivor: 'node3' },
    { trialNum: 3, orderId: 499992, survivor: 'node2' },
  ];

  const case34Trials = [
    { trialNum: 1, orderId: 499993, fragment: 'node2' },
    { trialNum: 2, orderId: 1000992, fragment: 'node3' },
    { trialNum: 3, orderId: 1000993, fragment: 'node3' },
  ];

  const allResults = [];
  const createdLogEntries = [];

  try {
    await bringAllNodesOnline(baseUrl);

    const statusCheck = await api(baseUrl, 'GET', '/api/status');
    assert.strictEqual(statusCheck.status, 200, 'Server /api/status unreachable');
    const offlineReal = (statusCheck.data.nodes || []).filter((n) => n.status !== 'ONLINE');
    assert.strictEqual(
      offlineReal.length,
      0,
      `All 3 DB nodes must be online before testing. Offline: ${offlineReal.map((n) => n.key).join(', ')}`
    );

    for (const t of case12Trials) {
      const { case1, case2 } = await runCase1And2Trial(baseUrl, t, createdLogEntries, keepLogs);
      allResults.push({ caseId: 'case1', ...case1 });
      allResults.push({ caseId: 'case2', ...case2 });
      console.log(`[PASS] Cases 1 & 2 Trial ${t.trialNum} (orderId=${t.orderId}, survivor=${t.survivor}, logIds=[${case1.logIds.join(', ')}])`);
    }

    for (const t of case34Trials) {
      const { case3, case4 } = await runCase3And4Trial(baseUrl, t, createdLogEntries, keepLogs);
      allResults.push({ caseId: 'case3', ...case3 });
      allResults.push({ caseId: 'case4', ...case4 });
      console.log(`[PASS] Cases 3 & 4 Trial ${t.trialNum} (orderId=${t.orderId}, fragment=${t.fragment}, logIds=[${case3.logIds.join(', ')}])`);
    }

    const reportPath = path.join(__dirname, 'test_recovery_results.md');
    fs.writeFileSync(reportPath, buildMarkdownReport(baseUrl, allResults), 'utf8');
    console.log(`\nAll ${allResults.length}/${allResults.length} case trials PASSED.`);
    console.log(`Report table written to: ${reportPath}`);
  } finally {
    await bringAllNodesOnline(baseUrl);
    if (!keepLogs) {
      await cleanupRecoveryLogs(baseUrl, createdLogEntries);
    }
  }
}

main().catch((err) => {
  console.error('\n[FAIL] Global Failure & Recovery test suite failed:', err);
  process.exit(1);
});
