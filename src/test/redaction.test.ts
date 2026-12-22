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
  // A scheme Ignition has never heard of must not be hidden in place of the secret after it.
  ['Authorization: Api-Key fake-apikey-0001', 'fake-apikey'],
  ['Authorization: Bot FAKEbot.token.0002', 'FAKEbot'],
  ['Proxy-Authorization: NTLM FAKENTLM0003', 'FAKENTLM'],
  ['Authorization: Negotiate FAKEnego0004==', 'FAKEnego'],
  ['Authorization: SSWS FAKEssws0005', 'FAKEssws'],
  ['Authorization: Bearer "fake-quoted-0006"', 'fake-quoted'],
  ['Authorization: Signature keyId="k",signature="FAKEsig0007"', 'FAKEsig'],
  ['{"Authorization":"Client-ID FAKEclient0008"}', 'FAKEclient'],
  ['curl -X POST \\\n  -u admin:letmein https://host', 'letmein'],
  ['curl -X POST `\r\n  --user admin:letmein https://host', 'letmein'],
  ['docker login -u admin:letmein registry.example', 'letmein'],
  ['docker login -u admin -p letmein registry.example', 'letmein'],
  ['podman login registry.example -u admin -p "let me in"', 'let me in'],
  ['curl -su admin:letmein https://host', 'letmein'],
  ['curl -sSu admin:letmein https://host', 'letmein'],
  ['curl -U admin:letmein https://host', 'letmein'],
  ['curl --proxy-user admin:letmein https://host', 'letmein'],
  ["curl -u 'admin':'letmein' https://host", 'letmein'],
  ['curl -u "$USER":letmein https://host', 'letmein'],
  ['map[Authorization:[Bearer FAKEbracket0009]]', 'FAKEbracket'],
  ['Authorization: Token token="FAKErails0010"', 'FAKErails'],
  ['Authorization: HMAC-SHA256 Credential=x, Signature=FAKEhmac0011', 'FAKEhmac'],
  ['Authorization: Api.Key FAKEdotted0012', 'FAKEdotted'],
  ['Authorization: Snowflake Token="FAKEsnow0014"', 'FAKEsnow'],
  ['{"error":"Authorization: MediaBrowser Token=\\"FAKEmedia0015\\""}', 'FAKEmedia'],
  ['Authorization: Custom token = "FAKEspaced0016"', 'FAKEspaced'],
  ['Authorization: token="FAKEbare0017"', 'FAKEbare'],
  // A member of an object under the key is left for the rule that knows its name.
  ['{"authorization":{"token":"FAKEnested0018"}}', 'FAKEnested'],
  ['{"Authorization":{"apiKey":"FAKEnested0019"},"id":1}', 'FAKEnested'],
  ['{\\"authorization\\":{\\"token\\":\\"FAKEnested0020\\"}}', 'FAKEnested'],
  // Nothing on the line after the header is trusted, whatever the scheme looks like.
  ['Authorization: ["--token FAKElist0021"]', 'FAKElist'],
  ['Authorization: Custom abc FAKEtrail0022', 'FAKEtrail'],
  // A continued command is one line: what the header rule takes includes the lines joined to it.
  ['curl -H "Authorization: Bearer abc" \\\n  -u admin:letmein https://host', 'letmein'],
  ['curl -H Authorization:abc \\\n  -u admin:letmein https://host', 'letmein'],
  ['curl -u admin:letmein \\\n  -H "Authorization: Bearer abc" https://host', 'letmein'],
  ['docker login -H "Authorization: x" \\\n  -u admin -p letmein registry.example', 'letmein'],
  ['curl -H "Authorization: Bearer \\\n  FAKEcont0023" https://host', 'FAKEcont'],
  ['curl -H "Authorization: x" -u \\\n  admin:letmein https://host', 'letmein'],
  ['curl -H "Authorization: Bearer abc\\\nFAKEsplit0024" https://host', 'FAKEsplit'],
  ['Authorization: AWS4-HMAC-SHA256 Credential=a, \\\n Signature=FAKEsig0025', 'FAKEsig'],
  ['Authorization: Bearer\rFAKEcr0026', 'FAKEcr'],
  ['curl -H "Cookie: s=1" \\\n  -u admin:letmein https://host', 'letmein'],
  // A command rule must not take the header's name and leave its token.
  ['{"command":"curl https://h -u admin:pw","headers":{"Authorization":"Bearer FAKEjson0027"}}', 'FAKEjson'],
  ['{"cmd":"docker login -u a -p pw","Authorization":"Token FAKEjson0028"}', 'FAKEjson'],
  ['curl https://h -u admin:pw;Authorization="Token FAKEsemi0029"', 'FAKEsemi'],
  // A closing quote after base64 padding must not be taken for the start of a value.
  ['curl -H "Authorization: Basic dXNlcjpwdw==" -u "admin:letmein" https://host', 'letmein'],
  ['curl -H "Authorization: Basic dXNlcjpwd2Q=" -u "admin:letmein" https://host', 'letmein'],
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
  'docker run -p 8080:80 nginx failed',
  'curl failed\nthen: git log -u origin:main',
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

test('an authorization header hides the rest of its line and nothing after it', () => {
  assert.equal(
    redactSecrets('Authorization: Bearer abc, request id req_123\nstatus 401'),
    'Authorization: [redacted]\nstatus 401',
  );
});

test('a token wrapped onto the next line is hidden', () => {
  assert.ok(!redactSecrets('Authorization: Bearer\nFAKEwrap0013').includes('FAKEwrap'));
});

test('repeated commands with an unfinished quote are handled quickly', () => {
  const start = Date.now();
  redactSecrets(`${'curl '.repeat(800)}-u '${':'.repeat(4000)}`);
  redactSecrets(`${'curl '.repeat(800)}-${'u'.repeat(4000)}`);
  assert.ok(Date.now() - start < 1500, `${Date.now() - start} ms`);
});

test('a secret cut off by the length limit is still recognised', () => {
  const line = `${'x '.repeat(3992)}https://admin:letmeinplease@host/`;
  assert.ok(!redactSecrets(line).includes('letmein'));
});
