import { redactSecrets } from '../src/redact.mjs';

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

const token = 'cc_' + 'a'.repeat(64);
const fakeSecretValue = 'test-only-placeholder';
const bearer = redactSecrets(`Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789 ${token}`);
check('bearer token redacted', !bearer.includes('abcdefghijklmnopqrstuvwxyz0123456789'), bearer);
check('cc token redacted', !bearer.includes(token), bearer);
check('redacted marker retained', bearer.includes('[REDACTED]'), bearer);

const json = redactSecrets(JSON.stringify({ token, password: fakeSecretValue, authorization: `Bearer ${token}` }));
check('json token value redacted', !json.includes(token), json);
check('json password value redacted', !json.includes(fakeSecretValue), json);
check('json authorization value redacted', !json.includes('Bearer ' + token), json);

const url = redactSecrets('/api?token=' + token + '&x=1');
check('query token redacted', !url.includes(token) && url.includes('x=1'), url);
check('plain text unchanged', redactSecrets('正常日志：上传完成 3 个文件') === '正常日志：上传完成 3 个文件');

const failures = checks.filter((item) => !item.ok);
console.log(JSON.stringify({ passed: checks.length - failures.length, total: checks.length, failed: failures.map((item) => item.name) }, null, 2));
if (failures.length) process.exit(1);
