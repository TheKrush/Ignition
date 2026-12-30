import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalDiagnostics, encodeApprovalSnapshot, type ApprovalRecord } from '../host/approval-diagnostics';
import { ApprovalStore } from '../host/approval-store';

test('oversized local attempt identifiers are dropped before correlation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    assert.equal(diagnostics.attempt('s'.repeat(1025), 'request', 'once'), undefined);
    assert.equal(diagnostics.attempt('session', 'r'.repeat(1025), 'once'), undefined);
    assert.match(await diagnostics.summary(), /dropped: 2/);
    await diagnostics.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('disabled observation performs no file access and captures no data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  const path = join(root, 'not-created');
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(path));
    diagnostics.observe({ id: 'request', sessionID: 'session', resources: ['private'] }, 'event');
    diagnostics.reply('session', 'request', 'reject');
    await assert.rejects(stat(path), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('only structural allowlisted fields persist; event and local reply stay distinct', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    const input = { id: 'private-request-id', sessionID: 'private-session-id', action: 'shell',
      resources: ['Select-Object -First 12', 'private-command-value', 'private-command-value'],
      save: ['private-save-pattern'], metadata: { required: true, secret: 'private-metadata' },
      source: { type: 'tool', id: 'private-tool-id' } };
    diagnostics.observe(input, 'event');
    diagnostics.observe(input, 'list');
    const finish = diagnostics.attempt(input.sessionID, input.id, 'session');
    diagnostics.reply(input.sessionID, input.id, 'once');
    finish?.('acknowledged');
    await diagnostics.disable();
    const raw = await readFile(join(root, 'records.json'), 'utf8');
    for (const forbidden of ['private-', 'Select-Object', 'First 12']) assert.equal(raw.includes(forbidden), false);
    const data = JSON.parse(raw) as { records: { operations: string[]; resources: number; duplicates: number; attempt: string; reply: string }[] };
    assert.equal(data.records.length, 1);
    assert.deepEqual(data.records[0].operations, ['select-first', 'other']);
    assert.equal(data.records[0].resources, 3);
    assert.equal(data.records[0].duplicates, 1);
    assert.equal(data.records[0].attempt, 'acknowledged');
    assert.equal(data.records[0].reply, 'once');
    assert.match(await diagnostics.summary(), /correlated-session=1/);
    assert.match(await diagnostics.summary(), /reported required flag: 1/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('lease rejects a second writer; clear invalidates pending callbacks and allows later capture', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const first = new ApprovalDiagnostics(new ApprovalStore(root));
    const second = new ApprovalDiagnostics(new ApprovalStore(root));
    await first.enable();
    await assert.rejects(second.enable(), /locked/);
    first.observe({ id: 'one', sessionID: 's', resources: [] }, 'event');
    const finish = first.attempt('s', 'one', 'once');
    await first.clear();
    finish?.('acknowledged');
    first.observe({ id: 'two', sessionID: 's', resources: [] }, 'list');
    await first.disable();
    await second.enable();
    assert.match(await second.summary(), /Retained request observations: 1/);
    assert.match(await second.summary(), /list=1/);
    await second.disable();
    await second.clear();
    assert.equal(await second.summary(), 'No approval diagnostics have been retained.');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unmatched replies, failed attempts and interrupted observations remain qualified', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    diagnostics.observe({ id: 'one', sessionID: 's', resources: [] }, 'event');
    const finish = diagnostics.attempt('s', 'one', 'reject');
    finish?.('failed');
    diagnostics.reply('s', 'one', 'reject');
    diagnostics.reply('s', 'unknown', 'always');
    diagnostics.observe({ id: 'three', sessionID: 's', resources: [] }, 'event');
    diagnostics.disconnect();
    diagnostics.reply('s', 'three', 'once');
    const summary = await diagnostics.summary();
    assert.match(summary, /unknown-origin=3/);
    assert.match(summary, /failed=1/);
    assert.match(summary, /reply-only=1/);
    assert.match(summary, /Partial or interrupted requests: 2/);
    await diagnostics.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('retention is capped and a missing list observation is partial', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    for (let i = 0; i < 5001; i++) diagnostics.observe({ id: `r${i}`, sessionID: 's', resources: [] }, 'event');
    diagnostics.reconcile([], Date.now() + 1);
    assert.match(await diagnostics.summary(), /Retained request observations: 5000/);
    assert.match(await diagnostics.summary(), /absent from a later list after an incomplete observation: 5000/);
    assert.match(await diagnostics.summary(), /evicted: 1/);
    await diagnostics.disable();
    assert.ok((await stat(join(root, 'records.json'))).size <= 2 * 1024 * 1024);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('malformed records and storage write failures are reported without raw content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    await writeFile(join(root, 'records.json'), JSON.stringify({ version: 1, records: [{ id: 'private-hostile-value' }] }));
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    await mkdir(join(root, 'records.tmp'));
    diagnostics.observe({ id: 'x', sessionID: 'y', resources: [] }, 'event');
    await diagnostics.disable();
    const summary = await diagnostics.summary();
    assert.match(summary, /storage failures: 1/);
    assert.match(summary, /malformed on load: 1/);
    assert.doesNotMatch(summary, /private-hostile-value/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('worst-case snapshot trimming encodes once per record and retains the newest suffix', () => {
  let encodes = 0;
  const records = Array.from({ length: 5000 }, (_, index) => ({
    toJSON: () => { encodes++; return { n: index, padding: 'x'.repeat(500) }; },
  })) as unknown as ApprovalRecord[];
  const result = encodeApprovalSnapshot(records, 100_000);
  assert.equal(encodes, 5000);
  assert.ok(Buffer.byteLength(result.data) <= 100_000);
  const saved = JSON.parse(result.data) as { records: { n: number }[] };
  assert.ok(result.evicted > 0);
  assert.equal(saved.records[0].n, result.evicted);
  assert.equal(saved.records.at(-1)?.n, 4999);
});

test('list intake keeps a bounded projection and cancellation releases the queue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    const huge = 'private-raw-resource'.repeat(100_000);
    const list = Array.from({ length: 26 }, (_, i) => ({ id: `r${i}`, sessionID: 's', action: 'shell', resources: [huge] }));
    diagnostics.queueList(list, Date.now(), () => false);
    list[0].id = 'changed-after-intake';
    await new Promise((resolve) => setImmediate(resolve));
    let summary = await diagnostics.summary();
    assert.match(summary, /Retained request observations: 25/);
    assert.match(summary, /dropped: 1/);
    assert.match(summary, /truncated requests: 25/);
    assert.equal(diagnostics.has('s', 'r0'), true);
    assert.equal(diagnostics.has('s', 'changed-after-intake'), false);
    diagnostics.queueList([{ id: 'cancelled', sessionID: 's' }], Date.now(), () => false);
    await diagnostics.clear();
    diagnostics.queueList([{ id: 'after-clear', sessionID: 's' }], Date.now(), () => false);
    await new Promise((resolve) => setImmediate(resolve));
    summary = await diagnostics.summary();
    assert.match(summary, /Retained request observations: 1/);
    assert.equal(diagnostics.has('s', 'after-clear'), true);
    diagnostics.queueList([{ id: 'before-disable', sessionID: 's' }], Date.now(), () => false);
    await diagnostics.disable();
    await diagnostics.enable();
    diagnostics.queueList([{ id: 'after-enable', sessionID: 's' }], Date.now(), () => false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(diagnostics.has('s', 'after-enable'), true);
    await diagnostics.disable();
    assert.doesNotMatch(await readFile(join(root, 'records.json'), 'utf8'), /private-raw-resource/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('disabled summary qualifies concurrent capture and malformed records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    await writeFile(join(root, 'records.json'), JSON.stringify({ version: 1, records: [{ id: 'private-hostile-value' }] }));
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    const summary = await diagnostics.summary();
    assert.match(summary, /another window may be capturing/);
    assert.match(summary, /invalid records omitted from this snapshot: 1/);
    assert.doesNotMatch(summary, /private-hostile-value/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reply-only observations do not inflate request denominators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    diagnostics.reply('session', 'unknown-request', 'reject');
    let summary = await diagnostics.summary();
    assert.match(summary, /Retained request observations: 0; reply-only observations: 1/);
    assert.match(summary, /Request actions: none/);
    assert.match(summary, /Request operation categories: none/);
    assert.match(summary, /Associated resource count: 0/);
    assert.match(summary, /Observed replies \(origin may be unknown\): reject=1/);
    diagnostics.observe({ id: 'unknown-request', sessionID: 'session', action: 'edit', resources: ['private'] }, 'list', true);
    summary = await diagnostics.summary();
    assert.match(summary, /Retained request observations: 1; reply-only observations: 0/);
    assert.match(summary, /Worker attribution for request observations: subagent=1/);
    assert.match(summary, /Partial or interrupted requests: 1/);
    await diagnostics.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('acknowledged local choices stand alone; failed replies remain partial when absent from later lists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    diagnostics.observe({ id: 'manual', sessionID: 's', action: 'shell', resources: [] }, 'event', true);
    diagnostics.attempt('s', 'manual', 'session')?.('acknowledged');
    diagnostics.observe({ id: 'failed', sessionID: 's', action: 'edit', resources: [] }, 'event');
    const failed = diagnostics.attempt('s', 'failed', 'reject');
    diagnostics.reply('s', 'failed', 'reject');
    failed?.('failed');
    diagnostics.reconcile([{ id: 'manual', sessionID: 's' }], Date.now() + 1);
    const summary = await diagnostics.summary();
    assert.match(summary, /Acknowledged local decisions \(independent of observed reply\): session=1/);
    assert.match(summary, /Observed reply \/ correlated local decision: unresolved=1, unknown-origin=1/);
    assert.match(summary, /Worker attribution for request observations: subagent=1, unknown=1/);
    assert.match(summary, /Observed ask-to-reply event latency \(no observed gap or failed local attempt\): 0/);
    assert.match(summary, /Partial or interrupted requests: 2; absent from a later list after an incomplete observation: 1/);
    await diagnostics.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('visible permission projection can seed capture without runtime identifiers in storage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    diagnostics.queueList([{ id: 'private-request', sessionID: 'private-session', action: 'edit', resources: ['private-resource'], required: true, toolSource: true }], Date.now(), () => false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(await diagnostics.summary(), /Retained request observations: 1/);
    assert.match(await diagnostics.summary(), /reported required flag: 1/);
    await diagnostics.disable();
    const saved = await readFile(join(root, 'records.json'), 'utf8');
    assert.doesNotMatch(saved, /private-/);
    assert.match(saved, /"source":"tool"/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a reply immediately after enable is retained before the deferred seed, with unknown details until enriched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    await diagnostics.enable();
    diagnostics.queueList([{ id: 'raw-request-id', sessionID: 'raw-session-id', action: 'shell', resources: ['git status'], save: ['private'] }], Date.now(), () => false);
    const finish = diagnostics.attempt('raw-session-id', 'raw-request-id', 'session');
    diagnostics.reply('raw-session-id', 'raw-request-id', 'once');
    finish?.('acknowledged');
    let summary = await diagnostics.summary();
    assert.match(summary, /Retained request observations: 1/);
    assert.match(summary, /Request observations without structural details: 1/);
    assert.match(summary, /Request actions: none/);
    assert.match(summary, /Acknowledged local decisions \(independent of observed reply\): session=1/);
    await new Promise((resolve) => setImmediate(resolve));
    summary = await diagnostics.summary();
    assert.match(summary, /Request observations without structural details: 0/);
    assert.match(summary, /Request actions: shell=1/);
    assert.match(summary, /Partial or interrupted requests: 1/);
    await diagnostics.disable();
    assert.doesNotMatch(await readFile(join(root, 'records.json'), 'utf8'), /raw-request-id|raw-session-id|private|git status/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('active clear retains an immediate reply attempt during the storage barrier and before reseeding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const store = new ApprovalStore(root);
    const diagnostics = new ApprovalDiagnostics(store);
    await diagnostics.enable();
    diagnostics.observe({ id: 'old', sessionID: 's', resources: [] }, 'event');
    const actualClear = store.clear.bind(store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    store.clear = async () => { await gate; await actualClear(); };
    const clearing = diagnostics.clear();
    diagnostics.reply('s', 'new', 'once');
    const finish = diagnostics.attempt('s', 'new', 'once');
    finish?.('acknowledged');
    release();
    await clearing;
    diagnostics.queueList([{ id: 'new', sessionID: 's', action: 'edit', resources: ['private'] }], Date.now(), () => false);
    await new Promise((resolve) => setImmediate(resolve));
    const summary = await diagnostics.summary();
    assert.match(summary, /Retained request observations: 1; reply-only observations: 0/);
    assert.match(summary, /Acknowledged local decisions \(independent of observed reply\): once=1/);
    assert.match(summary, /Request actions: edit=1/);
    assert.match(summary, /Partial or interrupted requests: 1/);
    await diagnostics.disable();
    const saved = await readFile(join(root, 'records.json'), 'utf8');
    assert.doesNotMatch(saved, /private|"old"|"new"/);
    assert.match(saved, /"attempt":"acknowledged"/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
