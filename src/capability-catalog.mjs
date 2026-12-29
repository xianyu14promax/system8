import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { CAPABILITIES_DIR } from './paths.mjs';
import { getDb } from './store.mjs';
import { canReadCapability } from './capabilities.mjs';

const CAPABILITY_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const VERSION_RE = /^[0-9]+(?:\.[0-9]+){0,3}(?:-[0-9a-z.-]+)?$/i;

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function assertCapabilityKey(name) {
  if (typeof name !== 'string' || !CAPABILITY_NAME_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
    throw new Error(`invalid capability key: ${String(name)}`);
  }
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs, base));
    else if (entry.isFile()) out.push(path.relative(base, abs).replaceAll('\\', '/'));
  }
  return out;
}

/**
 * 内容哈希覆盖"这一版会发给用户的所有文件"。
 * 根目录版本要跳过 versions/ 子树，否则发布新版本会改写旧版本哈希。
 */
export function contentHash(versionDir, { isRoot = false } = {}) {
  const files = walkFiles(versionDir).filter((rel) => !(isRoot && rel.startsWith('versions/')));
  const manifest = files.map((rel) => ({
    path: rel,
    sha256: sha256(fs.readFileSync(path.join(versionDir, rel))),
  }));
  return sha256(JSON.stringify(manifest));
}

function normalizeString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

export function normalizeManifest(raw, { capabilityKey, version, dir, isRoot }) {
  const skills = Array.isArray(raw.skills) ? raw.skills : [];
  const normalizedSkills = skills
    .filter((skill) => skill && typeof skill.name === 'string' && typeof skill.path === 'string')
    .map((skill) => ({
      name: skill.name,
      title: normalizeString(skill.title, skill.name),
      description: normalizeString(skill.description),
      path: skill.path,
    }));

  return {
    capability_key: capabilityKey,
    name: normalizeString(raw.name, capabilityKey),
    version,
    description: normalizeString(raw.description),
    category: normalizeString(raw.category, '未分类'),
    publisher: normalizeString(raw.publisher, normalizeString(raw.owner, 'company')),
    owner: raw.owner ? String(raw.owner) : null,
    visibility: normalizeString(raw.visibility, 'company'),
    team: raw.team ? String(raw.team) : null,
    status: normalizeString(raw.status, 'published'),
    published_at: raw.published_at ? String(raw.published_at) : null,
    release_notes: normalizeString(raw.release_notes),
    entry_skill: raw.entry_skill ? String(raw.entry_skill) : (normalizedSkills[0]?.name ?? ''),
    skills: normalizedSkills,
    checklist: normalizeString(raw.checklist),
    instructions: normalizeString(raw.instructions, 'instructions.md'),
    inputs: Array.isArray(raw.inputs) ? raw.inputs : [],
    outputs: Array.isArray(raw.outputs) ? raw.outputs : [],
    not_applicable: Array.isArray(raw.not_applicable) ? raw.not_applicable.map(String) : [],
    boundaries: Array.isArray(raw.boundaries) ? raw.boundaries.map(String) : [],
    dependencies: Array.isArray(raw.dependencies)
      ? raw.dependencies.map((dep) => ({
        capability: normalizeString(dep.capability),
        version_range: normalizeString(dep.version_range, '*'),
        required: dep.required !== false,
        reason: normalizeString(dep.reason),
      })).filter((dep) => dep.capability)
      : [],
    runtime_compatibility: Array.isArray(raw.runtime_compatibility)
      ? raw.runtime_compatibility.map((item) => ({
        runtime: normalizeString(item.runtime, 'generic'),
        version_range: normalizeString(item.version_range, '*'),
        os: Array.isArray(item.os) ? item.os.map(String) : [],
        required_components: Array.isArray(item.required_components) ? item.required_components.map(String) : [],
        install_method: normalizeString(item.install_method),
        verified: item.verified === true,
        known_limits: normalizeString(item.known_limits),
      }))
      : [],
    required_permissions: Array.isArray(raw.required_permissions)
      ? raw.required_permissions.map((item) => ({
        kind: normalizeString(item.kind, 'tool'),
        level: normalizeString(item.level, 'read'),
        target: normalizeString(item.target, ''),
        reason: normalizeString(item.reason),
        scope: item.scope ? String(item.scope) : null,
      }))
      : [],
    verification_requirements: Array.isArray(raw.verification_requirements)
      ? raw.verification_requirements.map((item) => ({
        key: normalizeString(item.key, ''),
        label: normalizeString(item.label, item.key ?? ''),
        type: normalizeString(item.type, 'manifest'),
        required: item.required !== false,
      })).filter((item) => item.key)
      : [],
    source_dir: path.relative(CAPABILITIES_DIR, dir).replaceAll('\\', '/'),
    is_root: isRoot,
  };
}

export function scanVersionDirs(capabilityKey) {
  assertCapabilityKey(capabilityKey);
  const packDir = path.join(CAPABILITIES_DIR, capabilityKey);
  if (!fs.existsSync(packDir)) return [];
  const rootManifest = path.join(packDir, 'manifest.json');
  if (!fs.existsSync(rootManifest)) return [];
  const versions = [];
  const root = readJson(rootManifest);
  const rootVersion = String(root.version ?? '0.0.0');
  versions.push({
    version: rootVersion,
    dir: packDir,
    isRoot: true,
    manifest: normalizeManifest(root, { capabilityKey, version: rootVersion, dir: packDir, isRoot: true }),
    hash: contentHash(packDir, { isRoot: true }),
  });

  const versionsDir = path.join(packDir, 'versions');
  if (fs.existsSync(versionsDir)) {
    for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !VERSION_RE.test(entry.name)) continue;
      const dir = path.join(versionsDir, entry.name);
      const file = path.join(dir, 'manifest.json');
      if (!fs.existsSync(file)) continue;
      const raw = readJson(file);
      const version = String(raw.version ?? entry.name);
      if (versions.some((item) => item.version === version)) continue;
      versions.push({
        version,
        dir,
        isRoot: false,
        manifest: normalizeManifest(raw, { capabilityKey, version, dir, isRoot: false }),
        hash: contentHash(dir, { isRoot: false }),
      });
    }
  }
  return versions;
}

export function listCapabilityKeys() {
  const keys = [];
  if (!fs.existsSync(CAPABILITIES_DIR)) return keys;
  for (const entry of fs.readdirSync(CAPABILITIES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue; // 发布暂存目录不是能力
    if (!fs.existsSync(path.join(CAPABILITIES_DIR, entry.name, 'manifest.json'))) continue;
    keys.push(entry.name);
  }
  return keys.sort();
}

/**
 * 发布登记：把磁盘上每个版本写入 capability_versions。
 * 同一版本哈希变化时**不覆盖**快照，只标记 content_conflict，由接口明确暴露。
 */
export function syncCapabilityRegistry() {
  const db = getDb();
  const upsert = db.prepare(`
    INSERT INTO capability_versions
      (capability_key, version, manifest_json, content_hash, status, category, publisher, visibility, team,
       published_at, release_notes, dependencies_json, runtime_json, permissions_json, verification_json,
       inputs_json, outputs_json, content_conflict, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(capability_key, version) DO NOTHING
  `);
  const conflict = db.prepare('UPDATE capability_versions SET content_conflict = 1 WHERE capability_key = ? AND version = ?');
  const markStatus = db.prepare('UPDATE capability_versions SET status = ? WHERE capability_key = ? AND version = ?');
  const getRow = db.prepare('SELECT content_hash, manifest_json, status FROM capability_versions WHERE capability_key = ? AND version = ?');

  let registered = 0;
  let conflicts = 0;
  for (const key of listCapabilityKeys()) {
    for (const item of scanVersionDirs(key)) {
      const existing = getRow.get(key, item.version);
      if (existing) {
        if (existing.content_hash !== item.hash) {
          conflicts += 1;
          conflict.run(key, item.version);
        }
        if (existing.status !== item.manifest.status) {
          // 已发布版本的 status 只允许按 manifest 显式声明降级为 deprecated。
          if (item.manifest.status === 'deprecated' && existing.status !== 'deprecated') {
            markStatus.run('deprecated', key, item.version);
          }
        }
        continue;
      }
      const m = item.manifest;
      upsert.run(
        key,
        item.version,
        JSON.stringify(m),
        item.hash,
        m.status,
        m.category,
        m.publisher,
        m.visibility,
        m.team,
        m.published_at,
        m.release_notes,
        JSON.stringify(m.dependencies),
        JSON.stringify(m.runtime_compatibility),
        JSON.stringify(m.required_permissions),
        JSON.stringify(m.verification_requirements),
        JSON.stringify(m.inputs),
        JSON.stringify(m.outputs),
        nowIso(),
      );
      registered += 1;
    }
  }
  return { registered, conflicts, capabilities: listCapabilityKeys().length };
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function compareVersions(a, b) {
  const strip = (v) => String(v).split('-')[0].split('.').map((part) => Number(part) || 0);
  const left = strip(a);
  const right = strip(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function satisfiesRange(version, range) {
  const raw = String(range ?? '*').trim();
  if (!raw || raw === '*') return true;
  return raw.split(/\s+/).every((token) => {
    const match = token.match(/^(>=|<=|>|<|=|~|\^)?\s*([0-9][0-9a-z.-]*)$/i);
    if (!match) return false;
    const op = match[1] ?? '=';
    const target = match[2];
    const cmp = compareVersions(version, target);
    if (op === '>=') return cmp >= 0;
    if (op === '<=') return cmp <= 0;
    if (op === '>') return cmp > 0;
    if (op === '<') return cmp < 0;
    if (op === '=') return cmp === 0;
    if (op === '^') {
      const [major] = target.split('.');
      const [vmajor] = String(version).split('.');
      return cmp >= 0 && vmajor === major;
    }
    if (op === '~') {
      const parts = target.split('.');
      const vparts = String(version).split('-')[0].split('.');
      return cmp >= 0 && vparts[0] === parts[0] && (parts.length < 2 || vparts[1] === parts[1]);
    }
    return false;
  });
}

function publicVersion(row) {
  const manifest = parseJson(row.manifest_json, {});
  return {
    ...manifest,
    version: row.version,
    content_hash: row.content_hash,
    content_conflict: Boolean(row.content_conflict),
    registry_status: row.status,
    published_by: row.published_by ?? null,
    registered_at: row.created_at,
  };
}

export function listRegisteredVersions(capabilityKey) {
  const rows = getDb().prepare(
    'SELECT * FROM capability_versions WHERE capability_key = ? ORDER BY created_at DESC',
  ).all(capabilityKey);
  return rows.map(publicVersion).sort((a, b) => compareVersions(b.version, a.version));
}

function presentVersions(capabilityKey) {
  const onDisk = new Map(scanVersionDirs(capabilityKey).map((item) => [item.version, item]));
  return listRegisteredVersions(capabilityKey).map((row) => {
    const disk = onDisk.get(row.version);
    return {
      ...row,
      available: Boolean(disk) && disk.hash === row.content_hash && !row.content_conflict,
      source_dir: disk?.manifest.source_dir ?? row.source_dir,
    };
  });
}

export function currentVersionOf(capabilityKey) {
  const versions = presentVersions(capabilityKey).filter((row) => row.available && row.registry_status !== 'deprecated');
  return versions[0] ?? null;
}

export function getVersionRecord(capabilityKey, version) {
  return presentVersions(capabilityKey).find((row) => row.version === version) ?? null;
}

export function versionSummaries(capabilityKey) {
  return presentVersions(capabilityKey).map((row, index, all) => ({
    version: row.version,
    status: row.registry_status,
    available: row.available,
    published_at: row.published_at,
    content_hash: row.content_hash,
    content_conflict: row.content_conflict,
    release_notes: row.release_notes,
    skills: (row.skills ?? []).map((skill) => skill.name),
    permission_count: (row.required_permissions ?? []).length,
    dependency_count: (row.dependencies ?? []).length,
    is_current: index === 0,
    previous_version: all[index + 1]?.version ?? null,
  }));
}

function permissionKey(permission) {
  return `${permission.kind}|${permission.level}|${permission.target}|${permission.scope ?? ''}`;
}

export function diffVersions(capabilityKey, fromVersion, toVersion) {
  const from = getVersionRecord(capabilityKey, fromVersion);
  const to = getVersionRecord(capabilityKey, toVersion);
  if (!from || !to) return null;
  const skillsFrom = new Set((from.skills ?? []).map((skill) => skill.name));
  const skillsTo = new Set((to.skills ?? []).map((skill) => skill.name));
  const permissionsFrom = new Set((from.required_permissions ?? []).map(permissionKey));
  const permissionsTo = new Set((to.required_permissions ?? []).map(permissionKey));
  const dependencyFrom = new Map((from.dependencies ?? []).map((dep) => [dep.capability, dep]));
  const dependencyTo = new Map((to.dependencies ?? []).map((dep) => [dep.capability, dep]));
  const runtimesFrom = new Set((from.runtime_compatibility ?? []).map((item) => item.runtime));
  const runtimesTo = new Set((to.runtime_compatibility ?? []).map((item) => item.runtime));

  return {
    capability: capabilityKey,
    from: fromVersion,
    to: toVersion,
    content_hash_from: from.content_hash,
    content_hash_to: to.content_hash,
    release_notes: to.release_notes,
    skills_added: (to.skills ?? []).filter((skill) => !skillsFrom.has(skill.name)),
    skills_removed: (from.skills ?? []).filter((skill) => !skillsTo.has(skill.name)),
    permissions_added: (to.required_permissions ?? []).filter((item) => !permissionsFrom.has(permissionKey(item))),
    permissions_removed: (from.required_permissions ?? []).filter((item) => !permissionsTo.has(permissionKey(item))),
    dependencies_added: (to.dependencies ?? []).filter((dep) => !dependencyFrom.has(dep.capability)),
    dependencies_removed: (from.dependencies ?? []).filter((dep) => !dependencyTo.has(dep.capability)),
    dependencies_changed: (to.dependencies ?? []).filter((dep) => {
      const before = dependencyFrom.get(dep.capability);
      return before && before.version_range !== dep.version_range;
    }).map((dep) => ({ capability: dep.capability, from: dependencyFrom.get(dep.capability).version_range, to: dep.version_range })),
    runtimes_added: (to.runtime_compatibility ?? []).filter((item) => !runtimesFrom.has(item.runtime)),
    runtimes_removed: (from.runtime_compatibility ?? []).filter((item) => !runtimesTo.has(item.runtime)),
    requires_reconfirmation: (to.required_permissions ?? []).some((item) => !permissionsFrom.has(permissionKey(item)))
      || (to.dependencies ?? []).some((dep) => !dependencyFrom.has(dep.capability)),
  };
}

export function checkDependencies(person, manifest) {
  const deps = manifest?.dependencies ?? [];
  return deps.map((dep) => {
    let current = null;
    try {
      current = currentVersionOf(String(dep.capability));
    } catch {
      current = null;
    }
    if (!current) {
      return { ...dep, satisfied: false, resolved_version: null, reason: '依赖能力不存在或没有可用版本' };
    }
    if (!canReadCapability(person, current)) {
      return { ...dep, satisfied: false, resolved_version: current.version, reason: '当前身份无权读取依赖能力' };
    }
    const matched = satisfiesRange(current.version, dep.version_range);
    return {
      ...dep,
      satisfied: matched,
      resolved_version: current.version,
      reason: matched ? `已满足：${dep.capability}@${current.version}` : `版本不匹配：需要 ${dep.version_range}，当前为 ${current.version}`,
    };
  });
}

export function permissionSummary(manifest) {
  const permissions = manifest?.required_permissions ?? [];
  return {
    count: permissions.length,
    filesystem: permissions.some((item) => item.kind === 'filesystem'),
    network: permissions.some((item) => item.kind === 'network'),
    scopes: permissions.filter((item) => item.kind === 'scope').map((item) => item.scope).filter(Boolean),
    tools: permissions.filter((item) => item.kind === 'tool').map((item) => item.target),
  };
}

export function checkRuntime(manifest, actual) {
  const declared = manifest?.runtime_compatibility ?? [];
  if (!declared.length) return { supported: false, matched: null, reason: '能力包没有声明 Runtime 兼容性' };
  const runtime = String(actual?.runtime ?? '').trim();
  if (!runtime) return { supported: false, matched: null, reason: '未提供 Runtime 类型' };
  const match = declared.find((item) => item.runtime.toLowerCase() === runtime.toLowerCase());
  if (!match) return { supported: false, matched: null, reason: `未声明支持 Runtime：${runtime}` };
  const os = String(actual?.os ?? '').trim();
  if (match.os.length && os && !match.os.map((item) => item.toLowerCase()).includes(os.toLowerCase())) {
    return { supported: false, matched: match, reason: `操作系统不在支持列表：${os}` };
  }
  if (actual?.runtime_version && !satisfiesRange(actual.runtime_version, match.version_range)) {
    return { supported: false, matched: match, reason: `Runtime 版本不满足 ${match.version_range}` };
  }
  return { supported: true, matched: match, reason: `匹配 ${match.runtime} ${match.version_range}` };
}

export function getCapabilityManifest(capabilityKey, version = null) {
  const record = version ? getVersionRecord(capabilityKey, version) : currentVersionOf(capabilityKey);
  return record;
}

export function capabilityExists(capabilityKey) {
  return fs.existsSync(path.join(CAPABILITIES_DIR, capabilityKey, 'manifest.json'));
}
