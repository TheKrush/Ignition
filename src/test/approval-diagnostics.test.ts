import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalDiagnostics, encodeApprovalSnapshot, type ApprovalRecord } from '../host/approval-diagnostics';
import { ApprovalStore } from '../host/approval-store';
import { scope, readScope } from '../host/approval-scope';

test('synthetic audit matrix preserves operation and scope without private arguments', () => {
  const matrix = [
    ['shell', 'git rev-parse HEAD', 'git rev-parse <arg>'],
    ['shell', 'git ls-files', 'git ls-files'],
    ['shell', 'git -C repo status', 'git -C <arg> status'],
    ['shell', 'git -C D:\\work\\repo status', 'git -C <drive>:\\<name>\\<name> status'],
    ['shell', "Get-Content -LiteralPath 'src/file.ts' *", "Get-Content -LiteralPath 'src/<name>.ts' *"],
    ['shell', 'git -C "D:\\private folder" status *', 'git -C "<drive>:\\<name>" status *'],
    ['shell', 'git log "unfinished', '[withheld]'],
    ['shell', 'git log "a"b *', '[withheld]'],
    ['shell', 'git log "password=synthetic" *', '[withheld]'],
    ['shell', 'git rev-parse *', 'git rev-parse *'],
    ['shell', 'git log main *', 'git log <arg> *'],
    ['shell', 'git log status *', 'git log <arg> *'],
    ['shell', 'npm --prefix status install', 'npm <option> <arg> <arg>'],
    ['shell', 'git --unknown status log *', 'git <option> <arg> <arg> *'],
    ['shell', 'git -C status log -- diff', 'git -C <arg> log -- <arg>'],
    ['shell', 'Get-Content -Path status', 'Get-Content -Path <arg>'],
    ['shell', 'git --no-pager diff --stat', 'git --no-pager diff --stat'],
    ['shell', 'Select-Object -First 80', 'Select-Object -First <number>'],
    ['read', 'src/private.ts', 'src/<name>.ts'],
    ['edit', 'src/**/*.ts', 'src/**/*.ts'],
    ['external_directory', '/private/work/*', '/<name>/<name>/*'],
    ['shell', 'git log --token=synthetic', '[withheld]'],
    ['shell', 'git log ' + 'a '.repeat(200), '[truncated]'],
    ['shell', 'git log ' + 'a '.repeat(124) + 'password=synthetic', '[withheld]'],
  ];
  for (const [action, input, expected] of matrix) {
    const actual = scope(input, action);
    assert.equal(actual, expected);
    assert.equal(readScope(actual, action), actual);
  }
  for (const hostile of ['git log\nFake row', 'git log\r', 'git log\u202e', 'git log private', 'git log | git status', 'git log status', 'npm <option> status install']) {
    assert.equal(readScope(hostile), undefined);
  }
});
import { showApprovalDiagnostics } from '../host/approval-display';

test('pending diagnostic prompt and document display do not await or own serialized actions', async () => {
  let select!: (value: 'summary') => void;
  let close!: () => void;
  const choosing = new Promise<'summary'>((resolve) => { select = resolve; });
  const showing = new Promise<void>((resolve) => { close = resolve; });
  let readCount = 0;
  const display = showApprovalDiagnostics({
    chooseView: () => choosing, chooseSort: async () => undefined, choosePage: async () => undefined,
    summary: async () => { readCount++; return 'summary'; }, frequencies: async () => '', details: async () => '', show: async () => showing,
  });
  let actions = 0;
  await Promise.resolve().then(() => { actions++; });
  assert.equal(actions, 1); assert.equal(readCount, 0);
  select('summary');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readCount, 1);
  await Promise.resolve().then(() => { actions++; });
  assert.equal(actions, 2);
  close(); await display;
});

test('bounded display snapshot remains stable while capture changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root)); await d.enable();
    d.observe({ id: 'r', sessionID: 's', action: 'shell', resources: ['git status'] }, 'event');
    const snapshot = await d.snapshot();
    d.attempt('s', 'r', 'once')?.('acknowledged');
    assert.match(await d.summary(snapshot), /Acknowledged local decisions \(independent of observed reply\): none/);
    assert.match(await d.summary(), /Acknowledged local decisions \(independent of observed reply\): once=1/);
    await d.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('mixed actions cannot classify file resources as shell commands or merge groups', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root)); await d.enable();
    d.observe({ id: 'shell', sessionID: 's', action: 'shell', resources: ['git status'], save: ['git status'] }, 'event');
    d.observe({ id: 'file', sessionID: 's', action: 'read', resources: ['git status'], save: ['git status'] }, 'event');
    const summary = await d.summary();
    assert.match(summary, /shell: git status: occurrences=1, requests=1/);
    assert.match(summary, /read: <name>: occurrences=1, requests=1/);
    assert.doesNotMatch(summary, /read: git status/);
    await d.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('long resources are withheld or explicitly truncated without retaining a prefix', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root)); await d.enable();
    d.observe({ id: 'r', sessionID: 's', action: 'shell', resources: ['git status --short ' + 'SECRET'.repeat(100), 'git status --' + 's '.repeat(150)] }, 'event');
    const detail = await d.details(1);
    await d.disable();
    assert.match(detail, /\[withheld\]/);
    assert.match(detail, /\[truncated\]/);
    assert.match(detail, /truncated=true/);
    assert.doesNotMatch(detail, /SECRET/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('frequency groups are pageable and sortable without an unbounded view', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root)); await d.enable();
    const flags = ['--short', '--stat', '--name-only', '--name-status', '--cached', '--staged', '--all'];
    for (let i = 0; i < 120; i++) {
      const command = 'git status ' + flags.filter((_, bit) => i & (1 << bit)).join(' ');
      d.observe({ id: `r${i}`, sessionID: 's', action: 'shell', resources: [command] }, 'event');
      if (i === 119) { d.attempt('s', `r${i}`, 'reject')?.('acknowledged'); d.reply('s', `r${i}`, 'reject'); }
    }
    const first = await d.frequencies('resources', 1, 'rejected');
    const second = await d.frequencies('resources', 2, 'rejected');
    const third = await d.frequencies('resources', 3, 'rejected');
    assert.match(first, /showing 50 of 120 groups/);
    assert.match(first, /observed reject=1/);
    assert.match(second, /showing 50 of 120 groups/);
    assert.match(third, /showing 20 of 120 groups/);
    await d.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('eviction totals survive restart and reset on clear', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const first = new ApprovalDiagnostics(new ApprovalStore(root)); await first.enable();
    for (let i = 0; i < 5001; i++) first.observe({ id: `r${i}`, sessionID: 's', action: 'shell', resources: [] }, 'event');
    await first.disable();
    const count = JSON.parse(await readFile(join(root, 'records.json'), 'utf8')).evicted;
    assert.ok(count >= 1);
    const second = new ApprovalDiagnostics(new ApprovalStore(root));
    assert.ok((await second.summary()).includes(`Recorded evictions: ${count}`));
    await second.enable(); assert.ok((await second.summary()).includes(`Recorded evictions: ${count}`));
    await second.clear();
    assert.match(await second.summary(), /Recorded evictions: 0/);
    await second.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('pattern frequency separates occurrences, requests, decisions and proposed persistence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root));
    await d.enable();
    d.observe({ id: 'r1', sessionID: 's', action: 'shell', resources: ['git status --short', 'git status --short', 'Remove-Item -Force private-path'], save: ['git status *', 'git status *'] }, 'event');
    d.attempt('s', 'r1', 'automatic')?.('acknowledged'); d.reply('s', 'r1', 'once');
    d.observe({ id: 'r2', sessionID: 's', action: 'shell', resources: ['git status --short', 'Select-Object -First 5'], save: ['git status *'] }, 'event', true);
    d.attempt('s', 'r2', 'session')?.('acknowledged'); d.reply('s', 'r2', 'once');
    const summary = await d.summary();
    assert.match(summary, /shell: git status --short: occurrences=3, requests=2, acknowledged automatic=1, acknowledged operator=1, acknowledged session choice=1, acknowledged project choice=0/);
    assert.match(summary, /shell: git status \*: occurrences=3, requests=2, acknowledged automatic=1, acknowledged operator=1, acknowledged session choice=1, acknowledged project choice=0/);
    assert.match(summary, /Remove-Item -Force <arg>: occurrences=1, requests=1/);
    assert.match(summary, /Select-Object -First <number>: occurrences=1, requests=1/);
    assert.match(summary, /multi-resource=2/);
    const detail = await d.details(1);
    assert.match(detail, /Observation 1:/);
    assert.match(detail, /local choice=session/i);
    assert.match(detail, /Proposed persistence patterns/);
    assert.doesNotMatch(detail, /private-path/);
    await d.disable();
    assert.doesNotMatch(await readFile(join(root, 'records.json'), 'utf8'), /private-path/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('scope groups preserve wildcard placement, decision counts and legacy boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root));
    await d.enable();
    const exact = 'git log main';
    const broad = 'git log main *';
    d.observe({ id: 'one', sessionID: 's', action: 'shell', resources: [exact, exact], save: [broad] }, 'event');
    d.attempt('s', 'one', 'automatic')?.('acknowledged');
    d.observe({ id: 'two', sessionID: 's', action: 'shell', resources: [broad], save: [exact, 'git log * main'] }, 'event');
    d.attempt('s', 'two', 'session')?.('acknowledged');
    await d.disable();
    const report = await d.summary();
    assert.match(report, /git log <arg>: occurrences=2, requests=1, acknowledged automatic=1, acknowledged operator=0/);
    assert.match(report, /git log <arg> \*: occurrences=1, requests=1, acknowledged automatic=0, acknowledged operator=1/);
    assert.match(report, /git log \* <arg>: occurrences=1, requests=1/);
    const file = join(root, 'records.json');
    const snapshot = JSON.parse(await readFile(file, 'utf8'));
    snapshot.version = 2;
    snapshot.records[0].resourcePatterns = [{ name: 'git other', flags: [], wildcard: false, omitted: true }];
    snapshot.records[0].savePatterns = [];
    snapshot.records[1].resourcePatterns = ['git log\nforged row'];
    await writeFile(file, JSON.stringify(snapshot));
    const detail = await d.details(1);
    assert.match(detail, /\[legacy, scope incomplete\] git other/);
    assert.match(detail, /not captured/);
    assert.doesNotMatch(detail, /forged row/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('only fixed operation and unambiguous flag labels survive hostile inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root));
    await d.enable();
    d.observe({ id: 'private-id', sessionID: 'private-session', action: 'shell', resources: [
      'git status --token=TOPSECRET --force', 'Select-Object -First --force', 'Invoke-WebRequest https://private.invalid/?token=TOPSECRET',
      'npm run private-script', 'node private-file', 'ssh private-host', 'unknown-program TOPSECRET',
    ], save: ['git status --token=TOPSECRET *', 'private-save-pattern'] }, 'event');
    const detail = await d.details(1);
    assert.match(detail, /\[withheld\]/);
    assert.match(detail, /Select-Object -First <arg>/);
    assert.match(detail, /npm run <arg>/);
    assert.doesNotMatch(detail, /TOPSECRET|private-|https:/);
    await d.disable();
    const stored = await readFile(join(root, 'records.json'), 'utf8');
    assert.doesNotMatch(stored, /TOPSECRET|private-|https:/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('historical version-one records retain their observations without invented details', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const record: ApprovalRecord = { id: '11111111-1111-4111-8111-111111111111', session: '22222222-2222-4222-8222-222222222222', seen: 1, discovery: 'event', gap: false, missing: false, action: 'shell', operations: ['other'], resources: 1, duplicates: 0, truncated: false, save: false, required: false, source: 'unknown', worker: 'unknown', attempt: 'none' };
    await writeFile(join(root, 'records.json'), JSON.stringify({ version: 1, records: [record] }));
    const d = new ApprovalDiagnostics(new ApprovalStore(root)); await d.enable();
    assert.match(await d.summary(), /historical observations without pattern details: 1/);
    assert.match(await d.details(1), /not captured \(older or incomplete observation\)/);
    d.observe({ id: 'r', sessionID: 's', action: 'shell', resources: ['git diff'] }, 'event');
    await d.disable();
    const saved = JSON.parse(await readFile(join(root, 'records.json'), 'utf8'));
    assert.equal(saved.version, 3);
    assert.equal(saved.evictionHistoryComplete, false);
    assert.equal(saved.records.length, 2);
    assert.equal(saved.records[0].resourcePatterns, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('mixed-version capture imports v1, writes v3, and a v1-only reader rejects without writing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const record: ApprovalRecord = { id: '11111111-1111-4111-8111-111111111111', session: '22222222-2222-4222-8222-222222222222', seen: 1, discovery: 'event', gap: false, missing: false, action: 'shell', operations: ['other'], resources: 1, duplicates: 0, truncated: false, save: false, required: false, source: 'unknown', worker: 'unknown', attempt: 'none' };
    const file = join(root, 'records.json');
    await writeFile(file, JSON.stringify({ version: 1, records: [record] }));
    const updated = new ApprovalDiagnostics(new ApprovalStore(root));
    assert.match(await updated.summary(), /historical observations without pattern details: 1/);
    await updated.enable();
    updated.observe({ id: 'r', sessionID: 's', action: 'shell', resources: ['git status'] }, 'event');
    await updated.disable();
    const before = await readFile(file, 'utf8');
    const saved = JSON.parse(before);
    assert.equal(saved.version, 3);
    assert.equal(saved.records.length, 2);
    assert.equal(saved.evictionHistoryComplete, false);
    // The version gate and finally-release match the older v1-only enable path.
    const old = new ApprovalStore(root);
    await old.acquire();
    try {
      await assert.rejects(async () => {
        const raw = await old.read();
        const parsed: unknown = JSON.parse(raw!);
        if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1 || !Array.isArray((parsed as { records?: unknown }).records)) throw new Error('Approval diagnostic storage is invalid.');
      }, /invalid/);
    } finally { await old.release(); }
    assert.equal(await readFile(file, 'utf8'), before);
    const newer = new ApprovalDiagnostics(new ApprovalStore(root));
    assert.match(await newer.summary(), /Retained request observations: 2/);
    assert.match(await newer.summary(), /earlier eviction history unavailable/);
    await newer.enable();
    assert.match(await newer.summary(), /Retained request observations: 2/);
    await newer.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('individual observations are bounded and pageable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root)); await d.enable();
    for (let i = 0; i < 21; i++) d.observe({ id: `r${i}`, sessionID: 's', action: 'shell', resources: ['git status'] }, 'list');
    assert.match(await d.details(1), /showing 20 of 21/);
    assert.match(await d.details(1), /request page 2/);
    assert.match(await d.details(2), /showing 1 of 21/);
    await assert.rejects(d.details(0));
    await d.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('malformed stored detail cannot inject text and does not discard its valid observation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const record = { id: '11111111-1111-4111-8111-111111111111', session: '22222222-2222-4222-8222-222222222222', seen: 1, discovery: 'event', gap: false, missing: false, action: 'shell', operations: ['other'], resources: 1, duplicates: 0, truncated: false, save: false, required: false, source: 'unknown', worker: 'unknown', attempt: 'none', resourcePatterns: [{ name: 'git status', flags: ['private-token'], wildcard: false, omitted: false }], savePatterns: [], saveTruncated: false };
    await writeFile(join(root, 'records.json'), JSON.stringify({ version: 1, records: [record] }));
    const d = new ApprovalDiagnostics(new ApprovalStore(root));
    await d.enable();
    assert.match(await d.summary(), /Retained request observations: 1/);
    assert.match(await d.details(1), /not captured/);
    assert.doesNotMatch(await d.details(1), /private-token/);
    await d.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('richer snapshots retain the byte ceiling and disclose eviction', () => {
  const base: ApprovalRecord = { id: '11111111-1111-4111-8111-111111111111', session: '22222222-2222-4222-8222-222222222222', seen: 1, discovery: 'event', gap: false, missing: false, action: 'shell', operations: ['other'], resources: 16, duplicates: 0, truncated: false, save: true, required: false, source: 'unknown', worker: 'unknown', attempt: 'none' };
  const detail = { name: 'git status' as const, flags: ['--short' as const], wildcard: false, omitted: true };
  const data = encodeApprovalSnapshot(Array.from({ length: 5000 }, (_, i) => ({ ...base, seen: i, resourcePatterns: Array(16).fill(detail), savePatterns: Array(16).fill(detail), saveTruncated: false })));
  assert.ok(data.evicted > 0);
  assert.ok(Buffer.byteLength(data.data, 'utf8') <= 2 * 1024 * 1024);
  assert.equal(JSON.parse(data.data).records.at(-1).seen, 4999);
});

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
    for (const forbidden of ['private-', 'First 12']) assert.equal(raw.includes(forbidden), false);
    assert.match(raw, /Select-Object -First <number>/);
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
    assert.match(await diagnostics.summary(), /Recorded evictions: 1/);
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
    assert.match(summary, /Shell request operation categories: none/);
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
    assert.doesNotMatch(await readFile(join(root, 'records.json'), 'utf8'), /raw-request-id|raw-session-id|private/);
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

test('decision reasons are bounded, retained through deferred capture and shown in reports', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root));
    await d.enable();
    const reason = ['operator-required', 'no-saveable-pattern', 'message-present', 'auto-reply-failed', 'ancestry-unresolved', 'no-matching-allowance', 'resource-uncovered', 'automatic-attempted'] as const;
    const entries = reason.map((_, index) => ({ id: `r${index}`, sessionID: 's', action: 'shell', resources: ['git status'], save: ['git *'] }));
    d.queueList(entries, Date.now(), () => false, (item) => reason[Number(item.id.slice(1))]);
    await new Promise((resolve) => setImmediate(resolve));
    const summary = await d.summary();
    for (const value of reason) assert.match(summary, new RegExp(`${value}=1`));
    assert.match(await d.details(1), /Ignition allowance decision=ancestry-unresolved/);
    assert.match(summary, /not OpenCode unmatched rules/);
    await d.disable();
    const saved = await readFile(join(root, 'records.json'), 'utf8');
    assert.doesNotMatch(saved, /"r0"|"sessionID"/);
    assert.match(saved, /"reason":"ancestry-unresolved"/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('late automatic failure survives deferred list and later manual attempt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const d = new ApprovalDiagnostics(new ApprovalStore(root));
    await d.enable();
    d.queueList([{ id: 'r', sessionID: 's', action: 'shell', resources: ['git status'], save: ['git *'] }], Date.now(), () => false, () => 'automatic-attempted');
    const automatic = d.attempt('s', 'r', 'automatic');
    d.attempt('s', 'r', 'once');
    automatic?.('failed');
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(await d.summary(), /auto-reply-failed=1/);
    assert.match(await d.details(1), /Ignition allowance decision=auto-reply-failed/);
    await d.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('invalid reason cannot be encoded or loaded, and older records remain compatible', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const base: ApprovalRecord = { id: '11111111-1111-4111-8111-111111111111', session: '22222222-2222-4222-8222-222222222222', seen: 1, discovery: 'event', gap: false, missing: false, action: 'shell', operations: ['other'], resources: 1, duplicates: 0, truncated: false, save: false, required: false, source: 'unknown', worker: 'unknown', attempt: 'none' };
    const invalid = { ...base, reason: 'private-injected\nrow' } as unknown as ApprovalRecord;
    assert.throws(() => encodeApprovalSnapshot([invalid]), /Invalid approval reason/);
    await writeFile(join(root, 'records.json'), JSON.stringify({ version: 3, records: [base, invalid] }));
    const d = new ApprovalDiagnostics(new ApprovalStore(root));
    await d.enable();
    const summary = await d.summary();
    assert.match(summary, /unknown\/incomplete=1/);
    assert.match(summary, /malformed on load: 1/);
    assert.doesNotMatch(summary, /private-injected/);
    await d.disable();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Hub records decision-time reasons through the real diagnostics store', async () => {
  const { readyHub, until } = await import('./fakes');
  const variants = [
    ['operator-required', { metadata: { required: true }, save: [], message: 'review' }, 'root'],
    ['no-saveable-pattern', { save: [], message: 'review' }, 'root'],
    ['message-present', { message: 'review' }, 'root'],
    ['ancestry-unresolved', {}, 'missing'],
    ['no-matching-allowance', {}, 'root'],
    ['resource-uncovered', { resources: ['echo one', 'remove'] }, 'rule'],
    ['automatic-attempted', {}, 'rule'],
    ['auto-reply-failed', {}, 'failure'],
  ] as const;
  for (const [expected, extra, mode] of variants) {
    const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
    const { hub, client } = await readyHub();
    const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
    try {
      await diagnostics.enable();
      hub.approvalDiagnostics = diagnostics;
      if (mode === 'missing') { hub.parents.clear(); client.session.get = async () => { throw new Error('offline'); }; }
      else hub.parents.set('ses_1', undefined);
      if (mode === 'rule' || mode === 'failure') hub.allowForSession('ses_1', 'shell', ['echo *']);
      if (mode === 'failure') client.permission.reply = async () => { throw new Error('failed'); };
      client.permission.request.list = async () => ({ data: [{ id: 'p1', sessionID: 'ses_1', action: 'shell', resources: ['echo one'], save: ['echo *'], ...extra }] });
      await hub.refreshRequests();
      if (mode === 'failure') await until(() => hub.permissions.some((entry) => entry.id === 'p1'));
      await new Promise((resolve) => setImmediate(resolve));
      assert.match(await diagnostics.summary(), new RegExp(`${expected}=1`), expected);
    } finally {
      hub.dispose();
      await diagnostics.disable();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('a queued manual reason cannot overwrite a later automatic acknowledgement', async () => {
  const { readyHub } = await import('./fakes');
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  const { hub, client } = await readyHub();
  const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
  try {
    await diagnostics.enable();
    hub.approvalDiagnostics = diagnostics;
    hub.parents.set('ses_1', undefined);
    client.permission.request.list = async () => ({ data: [
      { id: 'p1', sessionID: 'ses_1', action: 'shell', resources: ['echo one'], save: ['echo *'] },
    ] });
    await hub.refreshRequests();
    hub.allowForSession('ses_1', 'shell', ['echo *']);
    await hub.refreshRequests();
    await new Promise((resolve) => setImmediate(resolve));
    const summary = await diagnostics.summary();
    assert.match(summary, /automatic-attempted=1/);
    assert.doesNotMatch(summary, /no-matching-allowance=1/);
    assert.match(summary, /acknowledged=1/);
  } finally {
    hub.dispose();
    await diagnostics.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('enabling real diagnostics does not change approval replies', async () => {
  const { readyHub } = await import('./fakes');
  const root = await mkdtemp(join(tmpdir(), 'ignition-approvals-'));
  try {
    const outcomes = [];
    for (const enabled of [false, true]) {
      const { hub, client, calls } = await readyHub();
      const diagnostics = new ApprovalDiagnostics(new ApprovalStore(root));
      if (enabled) { await diagnostics.enable(); hub.approvalDiagnostics = diagnostics; }
      hub.parents.set('ses_1', undefined);
      hub.allowForSession('ses_1', 'shell', ['echo *']);
      client.permission.request.list = async () => ({ data: [
        { id: 'p1', sessionID: 'ses_1', action: 'shell', resources: ['echo one'], save: ['echo *'] },
        { id: 'p2', sessionID: 'ses_1', action: 'shell', resources: ['other'], save: ['echo *'] },
      ] });
      await hub.refreshRequests();
      outcomes.push({ calls: calls.filter((entry) => entry.method === 'permission.reply').map((entry) => entry.input), pending: hub.permissions.map((entry) => entry.id) });
      hub.dispose();
      if (enabled) await diagnostics.disable();
    }
    assert.deepEqual(outcomes[0], outcomes[1]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
