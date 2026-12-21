import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyError, safeErrorText } from '../core/errors';

test('secrets, credentials in URLs and long opaque strings never reach the text', () => {
  const sample = [
    'Authorization: Bearer abc.def.ghi',
    'password=hunter2',
    'token "my-secret-value" rejected',
    'fetch http://user:pw@127.0.0.1:4096/x failed',
    `key ${'A1b2'.repeat(12)}`,
    'Authorization: Basic dXNlcjpwdw==',
    '{"password":"hunter3","x":1}',
    'auth_token=tok123',
    'MY_SERVICE_API_KEY=abc99',
  ];
  for (const line of sample) {
    const text = safeErrorText(new Error(line));
    for (const leak of ['abc.def.ghi', 'hunter2', 'my-secret-value', 'user:pw', 'A1b2A1b2', 'dXNlcjpwdw', 'hunter3', 'tok123', 'abc99']) {
      assert.ok(!text.includes(leak), `${line} -> ${text}`);
    }
  }
});

test('only the first line is kept, so subprocess output is not dumped', () => {
  const text = safeErrorText(new Error('could not start\nstderr: C:\\Users\\someone\\AppData\\x\nmore'));
  assert.ok(!text.includes('stderr'));
  assert.equal(text, 'could not start');
});

test('home directories are shortened and long messages are cut', () => {
  assert.equal(safeErrorText(new Error('cannot open C:\\Users\\someone\\a.txt')), 'cannot open ~\\a.txt');
  assert.equal(safeErrorText(new Error('see /home/someone/a.txt')), 'see ~/a.txt');
  assert.equal(safeErrorText(new Error('cannot open C:\\Users\\Jane Doe\\a.txt')), 'cannot open ~\\a.txt');
  assert.ok(safeErrorText(new Error('x '.repeat(400))).length < 230);
});

test('errors are classified', () => {
  assert.equal(classifyError(new Error('request timed out')), 'timeout');
  assert.equal(classifyError({ message: 'connect ECONNREFUSED 127.0.0.1' }), 'unreachable');
  assert.equal(classifyError({ message: 'HTTP 401' }), 'unauthorized');
  // The shape the SDK really throws for a 401.
  assert.equal(classifyError({ name: 'UnauthorizedError', _tag: 'UnauthorizedError', message: 'Authentication required' }), 'unauthorized');
  assert.equal(classifyError(new Error('Transport: fetch failed')), 'unreachable');
  assert.equal(classifyError({ _tag: 'SessionNotFound' }), 'other');
  assert.equal(safeErrorText({ _tag: 'SessionNotFound' }), 'SessionNotFound');
});
