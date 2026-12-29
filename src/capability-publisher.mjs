import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CAPABILITIES_DIR } from './paths.mjs';
import { getDb } from './store.mjs';
import {
  assertCapabilityKey,
  compareVersions,
  contentHash,
  currentVersionOf,
  normalizeManifest,
  satisfiesRange,
  listRegisteredVersions,
} from './capability-catalog.mjs';

const VERSION_RE = /^[0-9]+(?:\.[0-9]+){0,3}(?:-[0-9a-z.-]+)?$/i;
const VISIBILITIES = ['company', 'team', 'person'];
const PERMISSION_KINDS = ['filesystem', 'network', 'tool', 'scope', 'browser', 'model'];
const PERMISSION_LEVELS = ['read', 'write', 'call', 'execute'];
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function badInput(message, code = 'INPUT_INVALID', status = 400) {
  return Object.assign(new Error(message), { status, code });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertVersion(version) {
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw badInput(`版本号不合法：${String(version)}`, 'VERSION_INVALID');
  }
}

function safeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 240) return null;
  if (rel.includes('\0') || rel.includes('\\')) return null;
  if (path.isAbsolute(rel) || rel.startsWith('./') || rel.startsWith('../') || rel.includes('..')) return null;
  if (rel.startsWith('.')) return null;
  if (rel === 'manifest.json' || rel.startsWith('versions/')) return null;
  const parts = rel.split('/');
  if (parts.some((part) => !part || part.length > 120 || part.includes(':'))) return null;
  return rel;
}

export function initPublisherSchema() {
  const db = getDb();
  const ensure = (table, name, ddl) => {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
    if (!columns.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
  };
  ensure('capability_versions', 'published_by', 'TEXT');
  ensure('capability_feedback', 'status', "TEXT NOT NULL DEFAULT 'submitted'");
  ensure('capability_feedback', 'response_note', "TEXT NOT NULL DEFAULT ''");
  ensure('capability_feedback', 'responded_by', 'TEXT');
  ensure('capability_feedback', 'responded_at', 'TEXT');
  ensure('capability_feedback', 'updated_at', 'TEXT');

  // 首次部署时，旧反馈没有 status，补成 submitted（只补空值，不改已有决定）。
  db.prepare("UPDATE capability_feedback SET status = 'submitted' WHERE status IS NULL OR status = ''").run();
}

export function lifecycleOf(capabilityKey) {
  const row = getDb().prepare('SELECT * FROM capability_lifecycle WHERE capability_key = ?').get(capabilityKey);
  return {
    state: row?.state === 'unpublished' ? 'unpublished' : 'published',
    reason: row?.reason ?? '',
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

function isUnpublished(capabilityKey) {
  return lifecycleOf(capabilityKey).state === 'unpublished';
}

function assertPublisherCapabilityExists(capabilityKey) {
  assertCapabilityKey(capabilityKey);
  const hasRegistry = listRegisteredVersions(capabilityKey).length > 0;
  const hasDisk = fs.existsSync(path.join(CAPABILITIES_DIR, capabilityKey, 'manifest.json'));
  const hasDraft = getDb().prepare(
    "SELECT id FROM capability_drafts WHERE capability_key = ? AND status IN ('draft','published') LIMIT 1",
  ).get(capabilityKey);
  if (!hasRegistry && !hasDisk && !hasDraft) {
    throw badInput('能力不存在', 'CAPABILITY_NOT_FOUND', 404);
  }
}

function packDirOf(capabilityKey) {
  return path.join(CAPABILITIES_DIR, capabilityKey);
}

function diskVersionDir(capabilityKey, version) {
  const root = packDirOf(capabilityKey);
  const rootManifest = path.join(root, 'manifest.json');
  if (fs.existsSync(rootManifest)) {
    try {
      const raw = JSON.parse(fs.readFileSync(rootManifest, 'utf8'));
      if (String(raw.version ?? '0.0.0') === version) return root;
    } catch {
      // 损坏的根 manifest 交由校验报告，而不是在这里吞掉
    }
  }
  const candidate = path.join(root, 'versions', version);
  return fs.existsSync(path.join(candidate, 'manifest.json')) ? candidate : null;
}

function readPackFiles(versionDir, { isRoot }) {
  if (!versionDir) return [];
  const files = [];
  const walk = (dir, base) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(base, abs).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (isRoot && rel === 'versions') continue;
        walk(abs, base);
      } else if (entry.isFile()) {
        if (rel === 'manifest.json') continue; // manifest 由发布流程重新生成，不作为可编辑文件
        files.push({ path: rel, content: fs.readFileSync(abs, 'utf8') });
      }
    }
  };
  walk(versionDir, versionDir);
  return files;
}

function draftFiles(draftId) {
  return getDb().prepare('SELECT path, content FROM capability_draft_files WHERE draft_id = ? ORDER BY path').all(draftId)
    .map((row) => ({ path: row.path, content: row.content }));
}

function shapeDraft(row) {
  if (!row) return null;
  return {
    id: row.id,
    capability_key: row.capability_key,
    version: row.version,
    manifest: parseJson(row.manifest_json, {}),
    files_count: row.files_count,
    status: row.status,
    note: row.note,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    published_at: row.published_at,
  };
}

function writeDraftFiles(draftId, files) {
  const db = getDb();
  db.prepare('DELETE FROM capability_draft_files WHERE draft_id = ?').run(draftId);
  const insert = db.prepare('INSERT INTO capability_draft_files(draft_id, path, content) VALUES (?, ?, ?)');
  for (const file of files) insert.run(draftId, file.path, file.content);
}

function normalizeFiles(input) {
  if (input === undefined) return null;
  if (!Array.isArray(input)) throw badInput('files 必须是数组', 'FILES_INVALID');
  if (input.length > MAX_FILES) throw badInput(`文件数不能超过 ${MAX_FILES}`, 'FILES_INVALID');
  const seen = new Set();
  const files = [];
  let total = 0;
  for (const raw of input) {
    if (!isPlainObject(raw)) throw badInput('每个文件必须是 {path, content}', 'FILES_INVALID');
    const rel = safeRelPath(raw.path);
    if (!rel) throw badInput(`文件路径不合法：${String(raw.path)}`, 'FILE_PATH_INVALID');
    if (seen.has(rel)) throw badInput(`文件路径重复：${rel}`, 'FILE_PATH_DUPLICATE');
    if (typeof raw.content !== 'string') throw badInput(`文件内容必须是字符串：${rel}`, 'FILES_INVALID');
    total += Buffer.byteLength(raw.content, 'utf8');
    if (total > MAX_TOTAL_BYTES) throw badInput('草稿文件总大小超过 2MB', 'FILES_TOO_LARGE');
    seen.add(rel);
    files.push({ path: rel, content: raw.content });
  }
  return files;
}

function assertManifestObject(manifest) {
  if (!isPlainObject(manifest)) throw badInput('manifest 必须是 JSON 对象', 'MANIFEST_INVALID');
  if (Buffer.byteLength(JSON.stringify(manifest), 'utf8') > MAX_MANIFEST_BYTES) {
    throw badInput('manifest 超过 256KB', 'MANIFEST_TOO_LARGE');
  }
}

/**
 * 发布前校验：FAIL 一定不能发布；WARNING 需要发布者显式确认。
 * 每条检查都带 level/code/message，前端原样展示，不生成笼统的"通过"。
 */
export function validateManifest({ capabilityKey, version, manifest, files = [] }) {
  const checks = [];
  const pass = (code, message) => checks.push({ level: 'PASS', code, message });
  const warn = (code, message) => checks.push({ level: 'WARNING', code, message });
  const fail = (code, message) => checks.push({ level: 'FAIL', code, message });
  const filePaths = new Set(files.map((file) => file.path));

  try {
    assertCapabilityKey(capabilityKey);
    pass('capability_key', `能力标识合法：${capabilityKey}`);
  } catch {
    fail('capability_key', '能力标识只能是小写字母/数字/点/下划线/中划线，且不能包含 ..');
  }

  if (VERSION_RE.test(version)) pass('version_format', `版本号格式合法：${version}`);
  else fail('version_format', '版本号需形如 1.2.3 或 1.2.3-beta.1');

  if (typeof manifest.description === 'string' && manifest.description.trim()) pass('description', '用途说明已填写');
  else fail('description', 'manifest.description 必填：用户需要知道这个能力解决什么问题');

  if (typeof manifest.category === 'string' && manifest.category.trim()) pass('category', `类别：${manifest.category}`);
  else warn('category', '未填写 category，会归入"未分类"');

  if (typeof manifest.publisher === 'string' && manifest.publisher.trim()) pass('publisher', `发布者：${manifest.publisher}`);
  else warn('publisher', '未填写 publisher，用户无法判断来源');

  const visibility = manifest.visibility ?? 'company';
  if (VISIBILITIES.includes(visibility)) {
    pass('visibility', `可见范围：${visibility}`);
    if (visibility === 'team' && !String(manifest.team ?? '').trim()) fail('team', 'visibility=team 时必须填写 team');
    if (visibility === 'person' && !String(manifest.owner ?? '').trim()) fail('owner', 'visibility=person 时必须填写 owner');
  } else {
    fail('visibility', `visibility 只能是 ${VISIBILITIES.join(' / ')}`);
  }

  const skills = Array.isArray(manifest.skills) ? manifest.skills : [];
  if (!skills.length) fail('skills', '至少需要一个技能（skills 数组不能为空）');
  else pass('skills', `技能数量：${skills.length}`);
  const skillNames = new Set();
  for (const [index, skill] of skills.entries()) {
    if (!isPlainObject(skill)) {
      fail(`skills[${index}]`, '技能必须是对象');
      continue;
    }
    const name = String(skill.name ?? '').trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(name)) {
      fail(`skills[${index}].name`, `技能名不合法：${name || '(空)'}`);
    } else if (skillNames.has(name)) {
      fail(`skills[${index}].name`, `技能名重复：${name}`);
    } else {
      skillNames.add(name);
    }
    const rel = safeRelPath(skill.path);
    if (!rel) {
      fail(`skills[${index}].path`, `技能文件路径不合法：${String(skill.path ?? '')}`);
    } else if (!filePaths.has(rel)) {
      fail(`skills[${index}].path`, `技能文件在草稿中缺失：${rel}`);
    } else {
      pass(`skills[${index}].path`, `技能文件存在：${rel}`);
    }
  }

  const entry = String(manifest.entry_skill ?? '').trim();
  if (entry) {
    if (skillNames.has(entry)) pass('entry_skill', `入口技能：${entry}`);
    else fail('entry_skill', `entry_skill 不在 skills 列表中：${entry}`);
  } else {
    warn('entry_skill', '未声明 entry_skill，将默认使用第一个技能');
  }

  const instructions = String(manifest.instructions ?? 'instructions.md');
  const instructionsRel = safeRelPath(instructions);
  if (instructionsRel && filePaths.has(instructionsRel)) pass('instructions', `使用说明存在：${instructionsRel}`);
  else fail('instructions', `使用说明文件缺失或路径不合法：${instructions}`);

  if (manifest.checklist) {
    const rel = safeRelPath(String(manifest.checklist));
    if (rel && filePaths.has(rel)) pass('checklist', `验收清单存在：${rel}`);
    else fail('checklist', `验收清单文件缺失或路径不合法：${manifest.checklist}`);
  } else {
    warn('checklist', '未声明 checklist；用户拿不到可勾选的验收标准');
  }

  const permissions = Array.isArray(manifest.required_permissions) ? manifest.required_permissions : [];
  if (permissions.length) pass('permissions', `需确认权限 ${permissions.length} 项`);
  else warn('permissions', '未声明 required_permissions：获取时不会出现权限确认');
  for (const [index, item] of permissions.entries()) {
    if (!isPlainObject(item)) {
      fail(`required_permissions[${index}]`, '权限必须是对象');
      continue;
    }
    if (!PERMISSION_KINDS.includes(item.kind)) fail(`required_permissions[${index}].kind`, `权限类型不合法：${item.kind}`);
    if (!PERMISSION_LEVELS.includes(item.level)) fail(`required_permissions[${index}].level`, `权限级别不合法：${item.level}`);
    if (!String(item.target ?? '').trim()) fail(`required_permissions[${index}].target`, '权限必须写明作用对象 target');
    if (item.kind === 'scope' && !String(item.scope ?? '').trim()) fail(`required_permissions[${index}].scope`, 'kind=scope 时必须填写 scope');
  }

  const runtimes = Array.isArray(manifest.runtime_compatibility) ? manifest.runtime_compatibility : [];
  if (runtimes.length) pass('runtime', `声明 Runtime ${runtimes.length} 个`);
  else warn('runtime', '未声明 Runtime 兼容性；用户无法判断能否在本机安装');
  for (const [index, item] of runtimes.entries()) {
    if (!isPlainObject(item)) {
      fail(`runtime_compatibility[${index}]`, 'Runtime 兼容项必须是对象');
      continue;
    }
    if (!String(item.runtime ?? '').trim()) fail(`runtime_compatibility[${index}].runtime`, '缺少 runtime');
    if (!satisfiesRange('1.0.0', String(item.version_range ?? '*'))) {
      fail(`runtime_compatibility[${index}].version_range`, `版本范围无法解析：${item.version_range}`);
    }
    if (item.os !== undefined && !Array.isArray(item.os)) fail(`runtime_compatibility[${index}].os`, 'os 必须是数组');
  }

  const dependencies = Array.isArray(manifest.dependencies) ? manifest.dependencies : [];
  for (const [index, dep] of dependencies.entries()) {
    if (!isPlainObject(dep)) {
      fail(`dependencies[${index}]`, '依赖必须是对象');
      continue;
    }
    const name = String(dep.capability ?? '').trim();
    if (!name || name === capabilityKey) fail(`dependencies[${index}].capability`, `依赖能力名不合法：${name || '(空)'}`);
    if (!satisfiesRange('1.0.0', String(dep.version_range ?? '*'))) {
      fail(`dependencies[${index}].version_range`, `依赖版本范围无法解析：${dep.version_range}`);
    }
    try {
      const resolved = currentVersionOf(name);
      if (!resolved) warn(`dependencies[${index}]`, `依赖 ${name} 当前没有可用版本`);
    } catch {
      warn(`dependencies[${index}]`, `依赖 ${name} 尚不存在`);
    }
  }

  const requirements = Array.isArray(manifest.verification_requirements) ? manifest.verification_requirements : [];
  if (requirements.length) pass('verification_requirements', `验收要求 ${requirements.length} 项`);
  else warn('verification_requirements', '未声明验收要求');
  const realRun = requirements.some((item) => String(item?.type ?? '') === 'real_run' && item?.required !== false);
  if (realRun) pass('real_run', '包含真实运行验收要求');
  else warn('real_run', '没有 required 的 real_run 验收项：无法证明能力真的被用过');

  const current = currentVersionOf(capabilityKey);
  if (current) {
    if (compareVersions(version, current.version) > 0) pass('version_order', `高于当前版本 ${current.version}`);
    else fail('version_order', `新版本必须高于当前版本 ${current.version}（已发布版本不可覆盖）`);
  } else {
    pass('version_order', '首次发布：没有已发布版本可比');
  }

  const existing = listRegisteredVersions(capabilityKey).find((row) => row.version === version);
  if (existing) fail('version_exists', `版本 ${version} 已在注册表中，已发布版本不可静默覆盖`);
  else pass('version_new', `版本 ${version} 尚未发布`);

  if (fs.existsSync(diskVersionDir(capabilityKey, version))) fail('version_dir_exists', `磁盘上已存在版本目录 ${version}`);
  else pass('version_dir', '磁盘版本目录尚未占用');

  const result = checks.some((check) => check.level === 'FAIL')
    ? 'FAIL'
    : checks.some((check) => check.level === 'WARNING')
      ? 'WARNING'
      : 'PASS';
  return {
    result,
    checks,
    summary: {
      pass: checks.filter((check) => check.level === 'PASS').length,
      warning: checks.filter((check) => check.level === 'WARNING').length,
      fail: checks.filter((check) => check.level === 'FAIL').length,
    },
  };
}

function validateDraftRow(draft) {
  return validateManifest({
    capabilityKey: draft.capability_key,
    version: draft.version,
    manifest: parseJson(draft.manifest_json, {}),
    files: draftFiles(draft.id),
  });
}

function event(capabilityKey, version, action, actorId, detail = {}) {
  getDb().prepare(`
    INSERT INTO capability_events(id, capability_key, version, action, actor_id, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(newId('cev'), capabilityKey, version ?? null, action, actorId, JSON.stringify(detail), nowIso());
}

export function listCapabilityEvents(capabilityKey, limit = 50) {
  return getDb().prepare(
    'SELECT * FROM capability_events WHERE capability_key = ? ORDER BY created_at DESC LIMIT ?',
  ).all(capabilityKey, Math.min(Math.max(Number(limit) || 50, 1), 200)).map((row) => ({
    id: row.id,
    capability_key: row.capability_key,
    version: row.version,
    action: row.action,
    actor_id: row.actor_id,
    detail: parseJson(row.detail_json, {}),
    created_at: row.created_at,
  }));
}

export function listPublisherCapabilities() {
  const keys = new Set();
  for (const key of fs.existsSync(CAPABILITIES_DIR)
    ? fs.readdirSync(CAPABILITIES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(CAPABILITIES_DIR, entry.name, 'manifest.json')))
      .map((entry) => entry.name)
    : []) keys.add(key);
  for (const row of getDb().prepare('SELECT DISTINCT capability_key FROM capability_versions').all()) keys.add(row.capability_key);
  for (const row of getDb().prepare("SELECT DISTINCT capability_key FROM capability_drafts WHERE status = 'draft'").all()) keys.add(row.capability_key);
  const items = [];
  for (const key of keys) {
    const lifecycle = lifecycleOf(key);
    const versions = listRegisteredVersions(key);
    const current = currentVersionOf(key);
    const drafts = getDb().prepare(
      'SELECT id, version, status, updated_at FROM capability_drafts WHERE capability_key = ? ORDER BY updated_at DESC',
    ).all(key);
    items.push({
      capability_key: key,
      name: current?.name ?? key,
      description: current?.description ?? '',
      category: current?.category ?? '',
      publisher: current?.publisher ?? '',
      visibility: current?.visibility ?? '',
      current_version: current?.version ?? null,
      lifecycle: lifecycle.state,
      lifecycle_reason: lifecycle.reason,
      versions_count: versions.length,
      drafts_count: drafts.filter((row) => row.status === 'draft').length,
      drafts,
      last_published_at: versions[0]?.published_at ?? null,
    });
  }
  return { total: items.length, items: items.sort((a, b) => a.capability_key.localeCompare(b.capability_key)) };
}

export function publisherCapabilityDetail(capabilityKey) {
  assertPublisherCapabilityExists(capabilityKey);
  const lifecycle = lifecycleOf(capabilityKey);
  const versions = listRegisteredVersions(capabilityKey);
  const drafts = getDb().prepare(
    'SELECT * FROM capability_drafts WHERE capability_key = ? AND status IN (\'draft\',\'published\',\'discarded\') ORDER BY updated_at DESC',
  ).all(capabilityKey).map(shapeDraft);
  return {
    capability_key: capabilityKey,
    lifecycle,
    current_version: currentVersionOf(capabilityKey)?.version ?? null,
    versions: versions.map((row) => ({
      version: row.version,
      status: row.registry_status,
      content_hash: row.content_hash,
      content_conflict: row.content_conflict,
      published_at: row.published_at,
      published_by: row.published_by ?? null,
      release_notes: row.release_notes,
      skills: (row.skills ?? []).map((skill) => skill.name),
    })),
    drafts,
    events: listCapabilityEvents(capabilityKey),
  };
}

export function createDraft(person, input) {
  const capabilityKey = String(input.capability_key ?? '').trim();
  const version = String(input.version ?? '').trim();
  assertCapabilityKey(capabilityKey);
  assertVersion(version);
  const manifest = input.manifest ?? {};
  assertManifestObject(manifest);
  const files = normalizeFiles(input.files) ?? [];

  if (listRegisteredVersions(capabilityKey).some((row) => row.version === version)) {
    throw badInput(`版本 ${version} 已发布，已发布版本不可编辑或覆盖`, 'VERSION_ALREADY_PUBLISHED', 409);
  }
  if (fs.existsSync(diskVersionDir(capabilityKey, version))) {
    throw badInput(`版本 ${version} 已存在于磁盘`, 'VERSION_ALREADY_PUBLISHED', 409);
  }
  const existingDraft = getDb().prepare(
    "SELECT id FROM capability_drafts WHERE capability_key = ? AND version = ? AND status = 'draft'",
  ).get(capabilityKey, version);
  if (existingDraft) throw badInput(`版本 ${version} 已有草稿：${existingDraft.id}`, 'DRAFT_EXISTS', 409);

  const id = newId('drf');
  const at = nowIso();
  getDb().prepare(`
    INSERT INTO capability_drafts
      (id, capability_key, version, manifest_json, files_count, status, note, created_by, created_at, updated_at, published_at)
    VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, NULL)
  `).run(id, capabilityKey, version, JSON.stringify(manifest), files.length, String(input.note ?? '').slice(0, 1000), person.id, at, at);
  writeDraftFiles(id, files);
  event(capabilityKey, version, 'draft.created', person.id, { draft_id: id, files: files.length });
  return getDraft(id);
}

export function getDraft(draftId) {
  return shapeDraft(getDb().prepare('SELECT * FROM capability_drafts WHERE id = ?').get(draftId));
}

function assertDraftOwner(draft, person) {
  if (!draft) throw badInput('草稿不存在', 'DRAFT_NOT_FOUND', 404);
  if (draft.created_by !== person.id) throw badInput('只能编辑自己创建的草稿', 'DRAFT_FORBIDDEN', 403);
  if (draft.status !== 'draft') throw badInput(`草稿状态为 ${draft.status}，不能再编辑`, 'DRAFT_NOT_EDITABLE', 409);
}

export function updateDraft(person, draftId, input) {
  const draft = getDraft(draftId);
  assertDraftOwner(draft, person);
  const version = input.version === undefined ? draft.version : String(input.version).trim();
  assertVersion(version);
  // getDraft 返回的是塑形对象，不含原始 manifest_json 列；子集更新必须读原始行。
  const rawRow = getDb().prepare('SELECT manifest_json FROM capability_drafts WHERE id = ?').get(draftId);
  const manifest = input.manifest === undefined ? parseJson(rawRow.manifest_json, {}) : input.manifest;
  assertManifestObject(manifest);
  const files = normalizeFiles(input.files);
  if (version !== draft.version) {
    if (listRegisteredVersions(draft.capability_key).some((row) => row.version === version)) {
      throw badInput(`版本 ${version} 已发布，不能改成这个版本`, 'VERSION_ALREADY_PUBLISHED', 409);
    }
    const other = getDb().prepare(
      "SELECT id FROM capability_drafts WHERE capability_key = ? AND version = ? AND status = 'draft' AND id <> ?",
    ).get(draft.capability_key, version, draftId);
    if (other) throw badInput(`版本 ${version} 已有草稿：${other.id}`, 'DRAFT_EXISTS', 409);
  }
  getDb().prepare(
    'UPDATE capability_drafts SET version = ?, manifest_json = ?, files_count = ?, note = ?, updated_at = ? WHERE id = ?',
  ).run(
    version,
    JSON.stringify(manifest),
    files ? files.length : draft.files_count,
    input.note === undefined ? draft.note : String(input.note).slice(0, 1000),
    nowIso(),
    draftId,
  );
  if (files) writeDraftFiles(draftId, files);
  event(draft.capability_key, version, 'draft.updated', person.id, { draft_id: draftId });
  return getDraft(draftId);
}

export function getDraftDetail(person, draftId) {
  const draft = getDraft(draftId);
  if (!draft) throw badInput('草稿不存在', 'DRAFT_NOT_FOUND', 404);
  if (draft.created_by !== person.id) throw badInput('只能查看自己创建的草稿', 'DRAFT_FORBIDDEN', 403);
  const validation = validateDraftRow(getDb().prepare('SELECT * FROM capability_drafts WHERE id = ?').get(draftId));
  return { ...draft, files: draftFiles(draftId), validation };
}

export function validateDraft(person, draftId) {
  const draft = getDraft(draftId);
  if (!draft) throw badInput('草稿不存在', 'DRAFT_NOT_FOUND', 404);
  if (draft.created_by !== person.id) throw badInput('只能校验自己创建的草稿', 'DRAFT_FORBIDDEN', 403);
  const validation = validateDraftRow(getDb().prepare('SELECT * FROM capability_drafts WHERE id = ?').get(draftId));
  event(draft.capability_key, draft.version, 'draft.validated', person.id, { result: validation.result, summary: validation.summary });
  return validation;
}

export function discardDraft(person, draftId) {
  const draft = getDraft(draftId);
  assertDraftOwner(draft, person);
  getDb().prepare("UPDATE capability_drafts SET status = 'discarded', updated_at = ? WHERE id = ?").run(nowIso(), draftId);
  event(draft.capability_key, draft.version, 'draft.discarded', person.id, { draft_id: draftId });
  return getDraft(draftId);
}

function composeManifest(capabilityKey, draft, publishAt) {
  const raw = isPlainObject(draft.manifest) ? draft.manifest : parseJson(draft.manifest_json, {});
  return {
    ...raw,
    name: String(raw.name ?? capabilityKey),
    version: draft.version,
    status: 'published',
    published_at: publishAt,
  };
}

function writeStaging(capabilityKey, draft, manifest) {
  const at = nowIso();
  const staging = path.join(CAPABILITIES_DIR, `.publish-tmp-${crypto.randomBytes(8).toString('hex')}`);
  fs.mkdirSync(staging, { recursive: false });
  try {
    fs.writeFileSync(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    for (const file of draftFiles(draft.id)) {
      const abs = path.join(staging, file.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, file.content, 'utf8');
    }
    const root = packDirOf(capabilityKey);
    const isFirst = !fs.existsSync(path.join(root, 'manifest.json'));
    const target = isFirst ? root : path.join(root, 'versions', draft.version);
    const hash = contentHash(staging, { isRoot: isFirst });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(staging, target);
    return { target, isRoot: isFirst, hash };
  } catch (error) {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw error;
  }
}

export function publishDraft(person, draftId, { acceptWarnings = false } = {}) {
  const draft = getDraft(draftId);
  assertDraftOwner(draft, person);
  const validation = validateDraftRow(getDb().prepare('SELECT * FROM capability_drafts WHERE id = ?').get(draftId));
  if (validation.result === 'FAIL') {
    throw Object.assign(badInput('Manifest 校验未通过，不能发布', 'MANIFEST_INVALID', 422), { detail: validation.checks });
  }
  if (validation.result === 'WARNING' && !acceptWarnings) {
    throw Object.assign(badInput('校验存在警告，需要发布者显式确认后才能发布', 'WARNINGS_NOT_ACKNOWLEDGED', 409), { detail: validation.checks });
  }

  const publishedAt = nowIso();
  const manifest = composeManifest(draft.capability_key, draft, publishedAt);
  const normalized = normalizeManifest(manifest, {
    capabilityKey: draft.capability_key,
    version: draft.version,
    dir: packDirOf(draft.capability_key),
    isRoot: !fs.existsSync(path.join(packDirOf(draft.capability_key), 'manifest.json')),
  });

  const written = writeStaging(draft.capability_key, draft, manifest);
  const db = getDb();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`
      INSERT INTO capability_versions
        (capability_key, version, manifest_json, content_hash, status, category, publisher, visibility, team,
         published_at, release_notes, dependencies_json, runtime_json, permissions_json, verification_json,
         inputs_json, outputs_json, content_conflict, published_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      draft.capability_key,
      draft.version,
      JSON.stringify(normalized),
      written.hash,
      'published',
      normalized.category,
      normalized.publisher,
      normalized.visibility,
      normalized.team,
      publishedAt,
      normalized.release_notes,
      JSON.stringify(normalized.dependencies),
      JSON.stringify(normalized.runtime_compatibility),
      JSON.stringify(normalized.required_permissions),
      JSON.stringify(normalized.verification_requirements),
      JSON.stringify(normalized.inputs),
      JSON.stringify(normalized.outputs),
      person.id,
      publishedAt,
    );
    db.prepare(`
      INSERT INTO capability_lifecycle(capability_key, state, reason, updated_by, updated_at)
      VALUES (?, 'published', '', ?, ?)
      ON CONFLICT(capability_key) DO NOTHING
    `).run(draft.capability_key, person.id, publishedAt);
    db.prepare("UPDATE capability_drafts SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?")
      .run(publishedAt, publishedAt, draftId);
    db.prepare(`
      INSERT INTO capability_events(id, capability_key, version, action, actor_id, detail_json, created_at)
      VALUES (?, ?, ?, 'version.published', ?, ?, ?)
    `).run(
      newId('cev'),
      draft.capability_key,
      draft.version,
      person.id,
      JSON.stringify({ content_hash: written.hash, target: path.relative(CAPABILITIES_DIR, written.target).replaceAll('\\', '/'), warnings: validation.summary.warning }),
      publishedAt,
    );
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 已有错误优先 */ }
    try { fs.rmSync(written.target, { recursive: true, force: true }); } catch { /* 保留磁盘残迹供排查 */ }
    throw error;
  }

  return {
    capability_key: draft.capability_key,
    version: draft.version,
    content_hash: written.hash,
    target: path.relative(CAPABILITIES_DIR, written.target).replaceAll('\\', '/'),
    validation,
    published_at: publishedAt,
    published_by: person.id,
  };
}

export function setLifecycle(person, capabilityKey, state, reason = '') {
  assertCapabilityKey(capabilityKey);
  assertPublisherCapabilityExists(capabilityKey);
  if (!['published', 'unpublished'].includes(state)) throw badInput('state 只能是 published / unpublished', 'STATE_INVALID');
  const current = lifecycleOf(capabilityKey);
  if (current.state === state) throw badInput(`能力已经是 ${state} 状态`, 'LIFECYCLE_UNCHANGED', 409);
  const at = nowIso();
  getDb().prepare(`
    INSERT INTO capability_lifecycle(capability_key, state, reason, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(capability_key) DO UPDATE SET state = excluded.state, reason = excluded.reason, updated_by = excluded.updated_by, updated_at = excluded.updated_at
  `).run(capabilityKey, state, String(reason ?? '').slice(0, 1000), person.id, at);
  event(capabilityKey, null, state === 'unpublished' ? 'capability.unpublished' : 'capability.republished', person.id, { reason });
  return lifecycleOf(capabilityKey);
}

export function sourceForClone(person, capabilityKey, version = null) {
  assertCapabilityKey(capabilityKey);
  const record = version ? listRegisteredVersions(capabilityKey).find((row) => row.version === version) : currentVersionOf(capabilityKey);
  if (!record) throw badInput('没有可复制的已发布版本', 'CAPABILITY_VERSION_NOT_FOUND', 404);
  const dir = diskVersionDir(capabilityKey, record.version);
  if (!dir) throw badInput('版本文件在磁盘缺失', 'CAPABILITY_UNAVAILABLE', 409);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  return {
    capability_key: capabilityKey,
    version: record.version,
    manifest,
    files: readPackFiles(dir, { isRoot: dir === packDirOf(capabilityKey) }),
  };
}

export function listFeedbackForCapability(capabilityKey) {
  return getDb().prepare(
    'SELECT * FROM capability_feedback WHERE capability_key = ? ORDER BY created_at DESC',
  ).all(capabilityKey).map((row) => ({
    id: row.id,
    capability_key: row.capability_key,
    version: row.version,
    kind: row.kind,
    rating: row.rating ?? null,
    message: row.message,
    status: row.status ?? 'submitted',
    response_note: row.response_note ?? '',
    responded_by: row.responded_by ?? null,
    responded_at: row.responded_at ?? null,
    updated_at: row.updated_at ?? row.created_at,
    created_at: row.created_at,
  }));
}
