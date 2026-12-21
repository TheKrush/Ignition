import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findOpenCode } from '../host/binary';

test('the Windows npm shim resolves to the real executable', () => {
  const root = mkdtempSync(join(tmpdir(), 'ignition-'));
  try {
    const bin = join(root, 'node_modules', '@opencode', 'cli', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(root, 'opencode.cmd'), '');
    writeFileSync(join(bin, 'opencode.exe'), '');
    assert.equal(findOpenCode('', { PATH: root }, 'win32', root), join(bin, 'opencode.exe'));
    assert.equal(findOpenCode(join(root, 'opencode.cmd'), {}, 'win32', root), join(bin, 'opencode.exe'));
    assert.throws(() => findOpenCode(join(root, 'missing.exe'), {}, 'win32', root), /opencodePath/);
    assert.throws(() => findOpenCode('', { PATH: '' }, 'win32', join(root, 'none')), /not found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
