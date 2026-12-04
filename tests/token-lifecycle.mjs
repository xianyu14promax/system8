import './test-bootstrap.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { loadPeople, sha256 } from '../src/auth.mjs';
import { getDb } from '../src/store.mjs';
import { initTokens, issueToken, revokeToken, verifyToken, recordAudit, listAudit } from '../src/tokens.mjs';

const people = loadPeople();
initTokens(people);

const issued = issueToken('alice', 'unit-test', ['knowledge:read'], 1);
assert.ok(issued.token.startsWith('cc_'));
assert.equal(verifyToken(issued.token)?.personId, 'alice');
assert.deepEqual(verifyToken(issued.token)?.scopes, ['knowledge:read']);

revokeToken(issued.id);
assert.equal(verifyToken(issued.token), null);

const expiredToken = `cc_${crypto.randomBytes(32).toString('hex')}`;
getDb().prepare(`
  INSERT INTO tokens(id, person_id, token_hash, label, scopes, created_at, expires_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(
  `tok_expired_${Date.now()}`,
  'alice',
  sha256(expiredToken),
  'expired',
  JSON.stringify(['knowledge:read']),
  new Date(Date.now() - 3600000).toISOString(),
  new Date(Date.now() - 1000).toISOString(),
);
assert.equal(verifyToken(expiredToken), null);

recordAudit('alice', issued.id, 'unit-test-tool', true, 'ok');
const audit = listAudit(5);
assert.ok(audit.some((row) => row.tool === 'unit-test-tool'));

console.log('token lifecycle: 4/4 checks passed');
