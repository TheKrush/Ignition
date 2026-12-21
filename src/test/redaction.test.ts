// The bar for error redaction: what must be hidden and what must stay readable. Patterns cannot
// promise both for every possible text, so a change to them is judged against these two lists.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactSecrets, safeErrorText } from '../core/errors';

/** A line and the part of it that must not survive. */
const HIDE: [string, string][] = [
  ["redis://admin:pa'ssword@db:6379", 'ssword'],
  ['https://user:pa"ssword@host/', 'ssword'],
  ["spawn failed: args [ '--password', 'hunter22' ]", 'hunter22'],
  ['{"password":"ab\\"cdsecret","x":1}', 'cdsecret'],
  ['Authorization: Digest username="a", response="deadbeef99"', 'deadbeef99'],
  ['Authorization: ApiKey key="abc", sig=zzz999', 'zzz999'],
  ['curl -uadmin:letmein https://host', 'letmein'],
  ['curl --user=admin:letmein https://host', 'letmein'],
  ['GET https://host/cb?code=abc123def failed', 'abc123def'],
  ['Incorrect API key provided: abcdEFGH', 'abcdEFGH'],
  ['token was eyJhbGciOiJIUzI1.eyJzdWIiOiIx.c2lnbmF0dXJl', 'eyJzdWIiOiIx'],
  ['AIzaSyA1234567890abcdefghijklmnopqrstu rejected', 'AIzaSy'],
];

/** Lines a user needs to read as written. */
const KEEP = [
  'Unrecognized key "experimental_policies"',
  "Unknown key 'compaction.auto_threshold'",
  'duplicate key value violates unique constraint "users_email_address_unique"',
  'violates foreign key "orders_2024_fkey"',
  'Unrecognized key "modle"',
  'max_tokens: 4096.',
  'invalid request (max_tokens=4096)',
  'The token expired',
  'docker run -u 1000:1000 alpine failed',
  'git log -u origin:main',
  '{"url":"//host:80","email":"a@b.com"}',
  'https://host?email=a@b.com returned 404',
  'unknown options --no-color --verbose',
];

test('secrets are hidden', () => {
  for (const [line, secret] of HIDE) {
    for (const text of [redactSecrets(line), safeErrorText(new Error(line))]) {
      assert.ok(!text.includes(secret), `${line} -> ${text}`);
    }
  }
});

test('ordinary errors are left as written', () => {
  for (const line of KEEP) assert.equal(redactSecrets(line), line);
});

test('what follows an authorization value is kept', () => {
  assert.equal(
    redactSecrets('Authorization: Bearer abc, request id req_123, status 401'),
    'Authorization: [redacted], request id req_123, status 401',
  );
});

test('a secret cut off by the length limit is still recognised', () => {
  const line = `${'x '.repeat(3992)}https://admin:letmeinplease@host/`;
  assert.ok(!redactSecrets(line).includes('letmein'));
});
