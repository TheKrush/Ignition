// Starting OpenCode's service: only when nothing can be there, and never by stopping anything.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { safeToStart, startService, type Endpoint } from '../host/service';

const DAY = 24 * 60 * 60;

function registration(content: string | undefined, run: (file: string) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'ignition-service-'));
  const file = join(folder, 'service.json');
  if (content !== undefined) writeFileSync(file, content);
  return run(file).finally(() => rmSync(folder, { recursive: true, force: true }));
}

const dead = () => spawnSync(process.execPath, ['-e', '']).pid;

test('with no registration a service may be started', () =>
  registration(undefined, async (file) => assert.equal(await safeToStart(file, DAY), true)));

test('a registered process that is alive is never started over', () =>
  registration(JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:1' }), async (file) =>
    assert.equal(await safeToStart(file, DAY), false),
  ));

test('a registration left by a process that has ended does not stop a start', () =>
  registration(JSON.stringify({ pid: dead() }), async (file) => assert.equal(await safeToStart(file, DAY), true)));

test('a registration from before this boot is stale even if its process number is in use', () =>
  registration(JSON.stringify({ pid: process.pid }), async (file) => {
    const old = new Date(Date.now() - 2 * DAY * 1000);
    utimesSync(file, old, old);
    assert.equal(await safeToStart(file, DAY), true);
  }));

test('a registration that cannot be read is treated as a service that may be there', async () => {
  for (const content of ['{"pid": ', 'null', '{}', '{"pid":"12"}', '{"pid":0}', '{"pid":-1}']) {
    await registration(content, async (file) => assert.equal(await safeToStart(file, DAY), false, content));
  }
});

const found: Endpoint = { url: 'http://127.0.0.1:2', auth: undefined };

test('the service is waited for until it is registered', async () => {
  let looks = 0;
  const endpoint = await startService([process.execPath, '-e', ''], new AbortController().signal, {
    discover: async () => (++looks < 3 ? undefined : found),
    timeoutMs: 5000,
  });
  assert.equal(endpoint, found);
});

test('a service that stops while starting is reported', async () => {
  await assert.rejects(
    startService([process.execPath, '-e', 'process.exit(3)'], new AbortController().signal, {
      discover: async () => undefined,
      timeoutMs: 5000,
    }),
    /exit code 3/,
  );
});

test('a program that cannot be run is reported', async () => {
  await assert.rejects(
    startService([join(tmpdir(), 'ignition-no-such-program')], new AbortController().signal, {
      discover: async () => undefined,
      timeoutMs: 5000,
    }),
    /Could not start OpenCode/,
  );
});

test('a start that is still going is waited for, not repeated', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ignition-start-'));
  const marker = join(folder, 'starts');
  writeFileSync(marker, '');
  // Each start records itself, then stays alive a moment without ever registering.
  const script = "require('fs').appendFileSync(process.argv[1],'x');setTimeout(()=>{},1500)";
  const command = [process.execPath, '-e', script, marker];
  const options = { discover: async () => undefined, timeoutMs: 500 };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(startService(command, new AbortController().signal, options), /did not start in time/);
  }
  assert.equal(readFileSync(marker, 'utf8'), 'x');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  rmSync(folder, { recursive: true, force: true });
});
