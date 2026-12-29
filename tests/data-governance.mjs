import './test-bootstrap.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demoToken } from './demo-people.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = process.env.CAPCLOUD_DATA_DIR;

{
  const seedDb = new DatabaseSync(path.join(tmp, 'capcloud.db'));
  seedDb.exec(`CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY, person_id TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft', visibility TEXT NOT NULL DEFAULT 'private',
    plan_json TEXT NOT NULL DEFAULT '[]', context_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_opened_at TEXT NOT NULL
  )`);
  seedDb.close();
}

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, CAPCLOUD_DATA_DIR: tmp, CAPCLOUD_PORT: String(PORT), NODE_OPTIONS: '--max-old-space-size=512' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (chunk) => { logs += chunk.toString(); });
server.stderr.on('data', (chunk) => { logs += chunk.toString(); });

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, pass: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function waitHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server did not become healthy\n${logs}`);
}

async function login(token) {
  const response = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) throw new Error(`login failed ${response.status}`);
  return response.headers.get('set-cookie')?.split(';')[0];
}

async function loginPassword(username, password) {
  const response = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-system8-request': '1' },
    body: JSON.stringify({ username, password }),
  });
  return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function call(cookie, method, url, body) {
  const headers = { 'x-system8-request': '1' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}

let failed = false;
try {
  await waitHealth();
  const alice = await login(demoToken('alice'));
  const bob = await login(demoToken('bob'));

  // 数据质量：规则列表与真实运行
  const quality = await call(alice, 'GET', '/api/v1/data/quality');
  const rules = quality.json?.data?.items ?? [];
  check('quality rules listed', quality.status === 200 && rules.length >= 8, `${rules.length} rules`);
  check('quality rule links to real metric', rules.some((rule) => rule.target_type === 'metric' && rule.target_type_label === '指标'));
  check('quality initially has no fake runs', rules.every((rule) => rule.last_run === null), JSON.stringify(rules.map((r) => r.last_run)));
  const runOne = await call(alice, 'POST', '/api/v1/data/quality/run', { id: 'qr_platform_pipeline_lag' });
  check('quality run records pass/fail', runOne.status === 200 && runOne.json?.data?.ran === 1 && ['pass', 'fail'].includes(runOne.json?.data?.results?.[0]?.status), JSON.stringify(runOne.json?.data?.results?.[0]));
  const runMetric = await call(alice, 'POST', '/api/v1/data/quality/run', { id: 'qr_metric_contracts_total_consistency' });
  check('quality run checks metric consistency', runMetric.status === 200 && ['pass', 'fail', 'skip'].includes(runMetric.json?.data?.results?.[0]?.status), JSON.stringify(runMetric.json?.data?.results?.[0]));
  const runAll = await call(alice, 'POST', '/api/v1/data/quality/run', { all: true });
  check('quality run all updates summary', runAll.status === 200 && runAll.json?.data?.ran === rules.length && runAll.json?.data?.summary?.last_run_at, JSON.stringify(runAll.json?.data?.summary));
  const missingRule = await call(alice, 'POST', '/api/v1/data/quality/run', { id: 'not-a-rule' });
  check('quality run unknown rule returns 404', missingRule.status === 404, String(missingRule.status));

  // 收藏：按人隔离，存指向，不存在资产拒绝
  const fav = await call(alice, 'POST', '/api/v1/data/assets/favorite', { asset_type: 'metric', asset_id: 'contracts_total', favorited: true });
  check('favorite saved', fav.status === 200 && fav.json?.data?.favorited === true && fav.json?.data?.favorite_count === 1, JSON.stringify(fav.json?.data));
  const aliceList = await call(alice, 'GET', '/api/v1/data/assets?type=metric');
  const aliceMetric = (aliceList.json?.data?.items ?? []).find((item) => item.id === 'contracts_total');
  check('asset list annotates favorite', aliceMetric?.favorited === true);
  const aliceFav = await call(alice, 'GET', '/api/v1/data/assets?type=metric&favorite=1');
  check('favorite filter only returns favorites', aliceFav.status === 200 && aliceFav.json?.data?.items?.length === 1 && aliceFav.json?.data?.items?.[0]?.id === 'contracts_total', JSON.stringify(aliceFav.json?.data?.items?.map((i) => i.id)));
  const bobFav = await call(bob, 'GET', '/api/v1/data/assets?type=metric&favorite=1');
  check('favorites are per person', bobFav.status === 200 && bobFav.json?.data?.items?.length === 0);
  const detail = await call(alice, 'GET', '/api/v1/metrics/contracts_total');
  check('metric detail exposes favorite and quality', detail.status === 200 && detail.json?.data?.favorite === true && (detail.json?.data?.quality?.rules ?? []).some((rule) => rule.kind === 'metric_consistency'), JSON.stringify(detail.json?.data?.quality));
  const badFav = await call(alice, 'POST', '/api/v1/data/assets/favorite', { asset_type: 'metric', asset_id: 'not-a-metric', favorited: true });
  check('favorite rejects missing asset', badFav.status === 404 && badFav.json?.error?.code === 'ASSET_NOT_FOUND', JSON.stringify(badFav.json));
  const badType = await call(alice, 'POST', '/api/v1/data/assets/favorite', { asset_type: 'unknown', asset_id: 'x', favorited: true });
  check('favorite rejects unknown type', badType.status === 400, String(badType.status));
  const unfav = await call(alice, 'POST', '/api/v1/data/assets/favorite', { asset_type: 'metric', asset_id: 'contracts_total', favorited: false });
  check('favorite can be removed', unfav.status === 200 && unfav.json?.data?.favorited === false && unfav.json?.data?.favorite_count === 0);

  // 知识库：召回计数、Top K / 最低相关度、文档状态
  const search1 = await call(alice, 'GET', `/api/v1/knowledge/search?q=${encodeURIComponent('内容团队 SOP')}&top_k=3&min_score=0`);
  const hits = search1.json?.data?.items ?? [];
  check('knowledge search accepts top_k and returns normalized score', search1.status === 200 && hits.length > 0 && hits.length <= 3 && hits[0].score > 0 && hits[0].score <= 1, JSON.stringify({ total: search1.json?.data?.total, top_k: search1.json?.data?.top_k, score: hits[0]?.score }));
  const hitDocId = hits[0]?.doc_id;
  const docAfter = await call(alice, 'GET', `/api/v1/knowledge/documents/${encodeURIComponent(hitDocId)}`);
  check('search increments chunk recall count', docAfter.status === 200 && (docAfter.json?.data?.chunks ?? []).some((chunk) => chunk.recall_count >= 1) && docAfter.json?.data?.recall_count >= 1, JSON.stringify({ recall: docAfter.json?.data?.recall_count }));
  const searchStrict = await call(alice, 'GET', `/api/v1/knowledge/search?q=${encodeURIComponent('内容团队 SOP')}&top_k=10&min_score=0.99`);
  const strictHits = searchStrict.json?.data?.items ?? [];
  check('min_score filters low relevance hits', searchStrict.status === 200 && strictHits.every((hit) => hit.score >= 0.99) && (searchStrict.json?.data?.total ?? 0) <= (search1.json?.data?.total ?? 0), JSON.stringify({ total: searchStrict.json?.data?.total, scores: strictHits.map((h) => h.score) }));
  const top1 = await call(alice, 'GET', `/api/v1/knowledge/search?q=${encodeURIComponent('内容团队 SOP')}&top_k=1`);
  check('top_k limits returned items', top1.status === 200 && (top1.json?.data?.items ?? []).length <= 1 && top1.json?.data?.top_k === 1, JSON.stringify({ len: top1.json?.data?.items?.length, top_k: top1.json?.data?.top_k }));

  const docs = await call(alice, 'GET', '/api/v1/knowledge/documents');
  const targetDoc = (docs.json?.data?.items ?? []).find((item) => item.doc_id === hitDocId);
  check('knowledge docs expose state and recall count', docs.status === 200 && targetDoc?.state === 'active' && typeof targetDoc?.recall_count === 'number', JSON.stringify({ state: targetDoc?.state, recall: targetDoc?.recall_count }));
  const invalidState = await call(alice, 'POST', `/api/v1/knowledge/documents/${encodeURIComponent(hitDocId)}/state`, { state: 'gone' });
  check('doc state rejects invalid value', invalidState.status === 400, String(invalidState.status));
  const disable = await call(alice, 'POST', `/api/v1/knowledge/documents/${encodeURIComponent(hitDocId)}/state`, { state: 'disabled' });
  check('doc can be disabled', disable.status === 200 && disable.json?.data?.state === 'disabled');
  const searchDisabled = await call(alice, 'GET', `/api/v1/knowledge/search?q=${encodeURIComponent('内容团队 SOP')}&top_k=10`);
  check('disabled doc hidden from search', searchDisabled.status === 200 && !(searchDisabled.json?.data?.items ?? []).some((hit) => hit.doc_id === hitDocId), JSON.stringify((searchDisabled.json?.data?.items ?? []).map((h) => h.doc_id)));
  const docsDisabled = await call(alice, 'GET', '/api/v1/knowledge/documents');
  check('disabled doc remains listed with state', (docsDisabled.json?.data?.items ?? []).find((d) => d.doc_id === hitDocId)?.state === 'disabled');
  const enable = await call(alice, 'POST', `/api/v1/knowledge/documents/${encodeURIComponent(hitDocId)}/state`, { state: 'active' });
  check('doc can be enabled again', enable.status === 200 && enable.json?.data?.state === 'active');
  const searchEnabled = await call(alice, 'GET', `/api/v1/knowledge/search?q=${encodeURIComponent('内容团队 SOP')}&top_k=10`);
  check('active doc searchable again', searchEnabled.status === 200 && (searchEnabled.json?.data?.items ?? []).some((hit) => hit.doc_id === hitDocId));

  // 团队协作：当前账号能看到其他成员账号，且不泄露凭据
  const directory = await call(bob, 'GET', '/api/v1/team/members');
  const members = directory.json?.data?.items ?? [];
  const self = members.find((member) => member.account === 'bob');
  check('team directory lists other accounts', directory.status === 200 && members.some((member) => member.account === 'alice') && members.some((member) => member.account === 'carol') && self?.is_self === true && directory.json?.data?.current?.account === 'bob', JSON.stringify(members.map((member) => member.account)));
  check('team directory groups teams', (directory.json?.data?.teams ?? []).some((team) => team.key === 'content' && team.member_count >= 2) && (directory.json?.data?.teams ?? []).some((team) => team.key === 'sales' && team.member_count >= 1), JSON.stringify(directory.json?.data?.teams));
  check('team directory exposes no credentials', members.every((member) => !('password_hash' in member) && !('token_sha256' in member) && !('demo_token' in member)), JSON.stringify(Object.keys(members[0] ?? {})));
  const teamWs = await call(alice, 'POST', '/api/v1/workspaces', { title: '团队协作验证', goal: '验证成员账号与共享工作', visibility: 'team' });
  const teamWsId = teamWs.json?.data?.id;
  const afterTeamWs = await call(bob, 'GET', '/api/v1/team/members');
  const aliceForBob = (afterTeamWs.json?.data?.items ?? []).find((member) => member.account === 'alice');
  check('teammate account lists team-shared work', teamWs.status === 201 && aliceForBob?.shared_works?.some((work) => work.id === teamWsId), JSON.stringify(aliceForBob?.shared_works));
  const carol = await login(demoToken('carol'));
  const carolDirectory = await call(carol, 'GET', '/api/v1/team/members');
  const aliceForCarol = (carolDirectory.json?.data?.items ?? []).find((member) => member.account === 'alice');
  check('other-team member does not see team-shared work', carolDirectory.status === 200 && !aliceForCarol?.shared_works?.some((work) => work.id === teamWsId), JSON.stringify(aliceForCarol?.shared_works));
  const privateWs = await call(alice, 'POST', '/api/v1/workspaces', { title: '个人草稿', goal: '不进入团队协作', visibility: 'private' });
  const selfDirectory = await call(alice, 'GET', '/api/v1/team/members');
  const aliceForSelf = (selfDirectory.json?.data?.items ?? []).find((member) => member.account === 'alice');
  check('solo private work is not listed as shared work', privateWs.status === 201 && !aliceForSelf?.shared_works?.some((work) => work.id === privateWs.json?.data?.id), JSON.stringify(aliceForSelf?.shared_works));

  // 添加成员账号：只有发布者可建；写回 people.json；新账号可立即登录并出现在别人的成员目录
  const forbiddenCreate = await call(bob, 'POST', '/api/v1/team/members', { name: 'David', account: 'david', team: 'content', password: 'david12345', scopes: ['result:read'] });
  check('non-publisher cannot create member', forbiddenCreate.status === 403, String(forbiddenCreate.status));
  const duplicateMember = await call(alice, 'POST', '/api/v1/team/members', { name: 'Alice 二号', account: 'alice', team: 'content', password: 'password123', scopes: ['result:read'] });
  check('duplicate account rejected', duplicateMember.status === 409 && duplicateMember.json?.error?.code === 'ACCOUNT_EXISTS', JSON.stringify(duplicateMember.json));
  const badTeam = await call(alice, 'POST', '/api/v1/team/members', { name: 'David', account: 'david', team: 'ghost', password: 'david12345', scopes: ['result:read'] });
  check('unknown team rejected', badTeam.status === 400 && badTeam.json?.error?.code === 'TEAM_INVALID', JSON.stringify(badTeam.json));
  const shortPass = await call(alice, 'POST', '/api/v1/team/members', { name: 'David', account: 'david', team: 'content', password: 'short', scopes: ['result:read'] });
  check('short password rejected', shortPass.status === 400 && shortPass.json?.error?.code === 'PASSWORD_TOO_SHORT', JSON.stringify(shortPass.json));
  const createdMember = await call(alice, 'POST', '/api/v1/team/members', { name: 'David', account: 'David', team: 'content', password: 'david12345', scopes: ['memory:read', 'knowledge:read', 'result:read'] });
  const createdPublic = createdMember.json?.data?.member;
  check('publisher creates member account', createdMember.status === 201 && createdPublic?.account === 'david' && createdPublic?.team === 'content' && Array.isArray(createdPublic?.scopes), JSON.stringify(createdMember.json));
  check('member creation response hides credentials', createdPublic && !('password_hash' in createdPublic) && !('demo_token' in createdPublic) && !('token_sha256' in createdPublic), JSON.stringify(Object.keys(createdPublic ?? {})));
  const peopleRaw = fs.readFileSync(path.join(tmp, 'people.json'), 'utf8');
  check('new member persisted hashed only', peopleRaw.includes('"id": "david"') && peopleRaw.includes('"password_hash": "scrypt$') && !peopleRaw.includes('david12345'), peopleRaw.includes('david12345') ? 'plaintext leaked' : 'hashed');
  const davidListing = await call(bob, 'GET', '/api/v1/team/members');
  const davidRow = (davidListing.json?.data?.items ?? []).find((member) => member.account === 'david');
  check('colleague sees new account in directory', davidListing.status === 200 && davidRow?.name === 'David' && davidRow?.team === 'content', JSON.stringify(davidRow));
  const davidLogin = await loginPassword('david', 'david12345');
  const davidSession = davidLogin.cookie ? await call(davidLogin.cookie, 'GET', '/api/v1/session') : { status: davidLogin.status, json: null };
  check('new member logs in immediately', davidLogin.status === 200 && davidSession.status === 200 && davidSession.json?.data?.identity?.id === 'david', JSON.stringify(davidSession.json?.error ?? davidSession.status));
} catch (error) {
  failed = true;
  console.error(error);
  console.error(logs);
} finally {
  server.kill();
}

if (failed || results.some((item) => !item.pass)) {
  console.error(`FAILED ${results.filter((item) => !item.pass).length}/${results.length}`);
  process.exitCode = 1;
} else {
  console.log(`ALL PASS ${results.length}/${results.length}`);
}