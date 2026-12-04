#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { resolveArtifactPath } from './safe-paths.mjs';
import { sha256 } from './auth.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    args[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return args;
}

function tokenFromArgs(args) {
  if (process.env.CAPCLOUD_TOKEN) return process.env.CAPCLOUD_TOKEN;
  if (args.token) return args.token;
  if (args.person) {
    const file = path.join('data', 'test-tokens.json');
    if (!fs.existsSync(file)) throw new Error('test token file not found; set CAPCLOUD_TOKEN');
    const tokens = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!tokens[args.person]) throw new Error(`unknown test person: ${args.person}`);
    return tokens[args.person];
  }
  throw new Error('set CAPCLOUD_TOKEN or pass --person <test-person>');
}

function textOf(result) {
  return (result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = textOf(result);
  if (result.isError) throw new Error(`${name}: ${text}`);
  try { return JSON.parse(text); } catch { return text; }
}

function inspectBusinessFields(bytes, runId, expectedAgent, expectedTaskId, expectedPathToken) {
  const text = bytes.toString('utf8');
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const fields = lines[0]?.split('｜') ?? [];
  const taskId = String(fields[1] ?? '').trim();
  const resultLocation = String(fields[7] ?? '').trim();
  return {
    line_count: lines.length,
    field_count: fields.length,
    single_line: lines.length === 1,
    nine_fields: fields.length === 9,
    first_field_is_dispatch: fields[0] === '待收',
    task_id_present: Boolean(taskId),
    task_id_matches: taskId === (expectedTaskId || runId),
    executor_present: expectedAgent ? String(fields[3] ?? '').includes(expectedAgent) : Boolean(fields[3]),
    result_location_present: Boolean(resultLocation),
    result_path_matches: resultLocation.includes(expectedPathToken || runId),
    completion_rule_present: /文件存在|sha256/i.test(String(fields[8] ?? '')),
    first_line: text.split(/\r?\n/)[0]?.slice(0, 300) ?? '',
  };
}

function inspectArtifact(result, artifact, runId, expectedAgent, expectedTaskId, expectedPathToken, allowResultPathMismatch) {
  const name = String(artifact.name ?? '');
  if (!name) return { name, status: 'FAIL', reason: 'artifact name missing' };
  const declaredPath = artifact.path ? String(artifact.path) : path.join(result.person_id, result.run_id, name);
  let absolute;
  try {
    absolute = resolveArtifactPath(result.person_id, result.run_id, declaredPath);
  } catch (error) {
    return { name, path: declaredPath, status: 'FAIL', reason: `artifact path rejected: ${error.message}` };
  }
  if (!fs.existsSync(absolute)) {
    return { name, path: declaredPath, status: 'FAIL', reason: 'artifact file missing' };
  }
  const bytes = fs.readFileSync(absolute);
  const actualSha = sha256(bytes);
  const actualSize = bytes.length;
  const problems = [];
  if (artifact.sha256 && String(artifact.sha256).toLowerCase() !== actualSha) problems.push('sha256 mismatch');
  if (Number.isInteger(artifact.size) && artifact.size !== actualSize) problems.push('size mismatch');
  if (!artifact.sha256) problems.push('declared sha256 missing');
  if (!Number.isInteger(artifact.size)) problems.push('declared size missing');
  const business = inspectBusinessFields(bytes, runId, expectedAgent, expectedTaskId, expectedPathToken);
  if (!business.single_line) problems.push('artifact is not single-line');
  if (!business.nine_fields) problems.push(`artifact has ${business.field_count} fields, expected 9`);
  if (!business.first_field_is_dispatch) problems.push('first field is not 待收');
  if (!business.task_id_present) problems.push('task identifier field is empty');
  if (!business.task_id_matches) problems.push('task identifier does not match expected task id');
  if (!business.executor_present) problems.push('executor field missing expected agent');
  if (!business.result_location_present) problems.push('result location field is empty');
  if (!business.result_path_matches && !allowResultPathMismatch) problems.push('result location does not reference expected run/path token');
  if (!business.completion_rule_present) problems.push('completion rule missing');
  return {
    name,
    path: declaredPath,
    status: problems.length ? 'FAIL' : 'PASS',
    reason: problems.join('; ') || 'hash, size, and business fields match',
    declared: { sha256: artifact.sha256 ?? null, size: artifact.size ?? null },
    actual: { sha256: actualSha, size: actualSize },
    business,
  };
}

const args = parseArgs(process.argv.slice(2));
if (!args['run-id'] || !args.executor) {
  console.error('usage: node src/verify-result.mjs --run-id <run_id> --executor <person_id> [--person bob] [--agent <agent name>] [--capability-pack <name>] [--task-id <task id>] [--result-path-token <text>] [--allow-result-path-mismatch] [--out file] [--criteria text]');
  process.exit(2);
}
const runId = String(args['run-id']);
const expectedExecutor = String(args.executor);
const expectedAgent = args.agent ? String(args.agent) : '';
const expectedTaskId = args['task-id'] ? String(args['task-id']) : '';
const expectedPathToken = args['result-path-token'] ? String(args['result-path-token']) : '';
const allowResultPathMismatch = Boolean(args['allow-result-path-mismatch']);
const expectedPack = String(args['capability-pack'] ?? 'solo-to-team@0.2.0');
const criteriaVersion = String(args.criteria ?? 'solo-to-team@0.2.0 / P2-Verifier-v1');
const outPath = args.out ? String(args.out) : '';
const token = tokenFromArgs(args);
const baseUrl = process.env.CAPCLOUD_URL ?? 'http://127.0.0.1:8787';
const client = new Client({ name: 'capcloud-verifier', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });

const record = {
  verifier: null,
  subject: { run_id: runId, expected_executor: expectedExecutor },
  criteria_version: criteriaVersion,
  evidence: {},
  checks: [],
  failures: [],
  verdict: 'FAIL',
  verified_at: new Date().toISOString(),
};

function check(name, ok, detail) {
  record.checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
  if (!ok) record.failures.push(name);
}

try {
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    authProvider: { token: async () => token },
  }));
  const who = await call(client, 'whoami');
  record.verifier = { id: who.id, name: who.name, team: who.team, scopes: who.scopes };

  const rows = await call(client, 'result_search', { query: runId, limit: 30 });
  const row = Array.isArray(rows)
    ? rows.find((item) => item.run_id === runId && item.person_id === expectedExecutor)
    : null;
  if (!row) {
    check('exact result lookup', false, `no exact run_id match for executor ${expectedExecutor}; visibility or missing result`);
    record.verdict = 'FAIL';
  } else {
    record.subject = {
      run_id: row.run_id,
      id: row.id,
      person_id: row.person_id,
      task: row.task,
      agent: row.agent,
      visibility: row.visibility,
      capability_pack: row.capability_pack,
      created_at: row.created_at,
    };
    check('exact result lookup', true, row.id);
    check('result belongs to expected executor', row.person_id === expectedExecutor, `result=${row.person_id}, expected=${expectedExecutor}`);
    check('verifier is not executor', who.id !== row.person_id, `verifier=${who.id}, executor=${row.person_id}`);
    check('agent label matches', !expectedAgent || row.agent === expectedAgent, `declared=${row.agent}, expected=${expectedAgent || 'not checked'}`);
    check('capability pack matches', row.capability_pack === expectedPack, `declared=${row.capability_pack}, expected=${expectedPack}`);
    record.evidence.acceptance_self_reported = row.acceptance ?? null;

    const artifacts = Array.isArray(row.artifacts) ? row.artifacts : [];
    check('artifact metadata present', artifacts.length > 0, `${artifacts.length} artifacts`);
    const inspected = artifacts.map((artifact) => inspectArtifact(row, artifact, runId, expectedAgent, expectedTaskId, expectedPathToken, allowResultPathMismatch));
    record.evidence.artifacts = inspected;
    for (const artifact of inspected) {
      check(`artifact ${artifact.name}`, artifact.status === 'PASS', artifact.reason);
    }
    record.evidence.result_search = row;
    record.evidence.artifact_count = inspected.length;
    record.evidence.total_bytes = inspected.reduce((n, a) => n + (a.actual?.size ?? 0), 0);
    record.verdict = record.failures.length === 0 ? 'PASS' : 'FAIL';
  }
} catch (error) {
  check('verifier connection and query', false, String(error).slice(0, 500));
  record.verdict = 'FAIL';
} finally {
  await client.close().catch(() => {});
}

const output = JSON.stringify(record, null, 2);
console.log(output);
if (outPath) fs.writeFileSync(outPath, `${output}\n`, 'utf8');
if (record.verdict !== 'PASS') process.exitCode = 1;
