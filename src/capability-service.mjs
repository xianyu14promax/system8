import fs from 'node:fs';
import path from 'node:path';

import { CAPABILITIES_DIR } from './paths.mjs';
import { canReadCapability } from './capabilities.mjs';
import { resolveWithin } from './safe-paths.mjs';
import { getDb } from './store.mjs';
import {
  checkDependencies,
  checkRuntime,
  compareVersions,
  currentVersionOf,
  diffVersions,
  listCapabilityKeys,
  listRegisteredVersions,
  permissionSummary,
  versionSummaries,
} from './capability-catalog.mjs';
import {
  activeAcquisition,
  listInstallations,
  listVerifications,
  verificationSummary,
} from './capability-records.mjs';
import { lifecycleOf } from './capability-publisher.mjs';

function jsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function visibleCapabilityVersion(person, capabilityKey, version = null) {
  const candidates = listRegisteredVersions(capabilityKey);
  const chosen = version
    ? candidates.find((row) => row.version === version)
    : currentVersionOf(capabilityKey);
  if (!chosen) return null;
  const probe = { visibility: chosen.visibility, team: chosen.team, owner: chosen.owner };
  if (!canReadCapability(person, probe)) return null;
  return chosen;
}

function findDiskVersionDir(capabilityKey, version) {
  const root = path.join(CAPABILITIES_DIR, capabilityKey);
  const rootManifest = path.join(root, 'manifest.json');
  if (fs.existsSync(rootManifest)) {
    try {
      const raw = JSON.parse(fs.readFileSync(rootManifest, 'utf8'));
      if (String(raw.version ?? '0.0.0') === version) return root;
    } catch {
      // 忽略损坏 manifest，交由注册表判断
    }
  }
  const candidate = path.join(root, 'versions', version);
  return fs.existsSync(path.join(candidate, 'manifest.json')) ? candidate : null;
}

function readOptional(dir, rel) {
  if (!dir || !rel) return '';
  try {
    const abs = resolveWithin(dir, rel, '能力包内部路径');
    return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
  } catch {
    return '';
  }
}

function installState(personId, capabilityKey, version) {
  const items = listInstallations(personId, capabilityKey).filter((row) => row.version === version);
  return {
    count: items.filter((row) => row.installation_status === 'installed').length,
    items,
  };
}

export function shapeAcquisition(row) {
  if (!row) return null;
  return {
    pack_name: row.pack_name,
    capability_key: row.pack_name,
    version: row.version,
    acquired_at: row.acquired_at,
    note: row.note ?? '',
    status: row.status ?? 'active',
    source: row.source ?? 'web',
    granted_permissions: jsonParse(row.granted_permissions, []),
    revoked_at: row.revoked_at ?? null,
  };
}

export function dependenciesFor(person, manifest) {
  return checkDependencies(person, manifest).map((dep) => ({
    ...dep,
    acquired: Boolean(activeAcquisition(person.id, dep.capability)),
  }));
}

export function updateInfoFor(person, acquisition, capabilityKey) {
  if (!acquisition) return null;
  const latest = currentVersionOf(capabilityKey);
  if (!latest) return null;
  if (compareVersions(latest.version, acquisition.version) <= 0) return null;
  const diff = diffVersions(capabilityKey, acquisition.version, latest.version);
  return {
    capability_key: capabilityKey,
    from_version: acquisition.version,
    to_version: latest.version,
    available: true,
    diff,
    requires_reconfirmation: Boolean(diff?.requires_reconfirmation),
  };
}

export function catalogFor(person, filters = {}) {
  const q = String(filters.q ?? '').trim().toLowerCase();
  const acquiredOnly = filters.acquired === '1' || filters.acquired === 'true';
  const notAcquired = filters.acquired === '0';
  const items = [];
  for (const capabilityKey of listCapabilityKeys()) {
    const current = currentVersionOf(capabilityKey);
    if (!current) continue;
    const lifecycle = lifecycleOf(capabilityKey);
    if (lifecycle.state === 'unpublished') continue; // 下架后不再出现在发现页
    const probe = { visibility: current.visibility, team: current.team, owner: current.owner };
    if (!canReadCapability(person, probe)) continue;

    const acquisition = activeAcquisition(person.id, capabilityKey);
    const installs = installState(person.id, capabilityKey, acquisition?.version ?? current.version);
    const verify = acquisition
      ? verificationSummary(person.id, capabilityKey, acquisition.version)
      : { records: 0, verified: false, types: [], last_at: '', last_status: 'not_run', failure_reason: '' };
    const update = updateInfoFor(person, acquisition, capabilityKey);

    if (filters.category && current.category !== filters.category) continue;
    if (filters.status && current.registry_status !== filters.status) continue;
    if (filters.version && !versionSummaries(capabilityKey).some((row) => row.version === filters.version)) continue;
    if (filters.runtime) {
      const runtimes = current.runtime_compatibility ?? [];
      if (!runtimes.some((row) => row.runtime.toLowerCase() === String(filters.runtime).toLowerCase())) continue;
    }
    if (acquiredOnly && !acquisition) continue;
    if (notAcquired && acquisition) continue;
    if (q) {
      const haystack = `${current.name} ${current.description} ${current.category} ${(current.skills ?? []).map((skill) => `${skill.name} ${skill.title}`).join(' ')}`.toLowerCase();
      if (!haystack.includes(q)) continue;
    }

    items.push({
      capability_key: capabilityKey,
      name: current.name,
      description: current.description,
      category: current.category,
      publisher: current.publisher,
      visibility: current.visibility,
      status: current.registry_status,
      current_version: current.version,
      versions_count: listRegisteredVersions(capabilityKey).length,
      content_hash: current.content_hash,
      entry_skill: current.entry_skill,
      skills: current.skills,
      skill_count: (current.skills ?? []).length,
      runtimes: (current.runtime_compatibility ?? []).map((row) => ({
        runtime: row.runtime,
        version_range: row.version_range,
        os: row.os,
        verified: row.verified,
      })),
      permission_summary: permissionSummary(current),
      dependencies: dependenciesFor(person, current),
      acquired: acquisition ? { version: acquisition.version, acquired_at: acquisition.acquired_at, status: acquisition.status } : null,
      update_available: update ? { from: update.from_version, to: update.to_version, permission_change: Boolean(update.requires_reconfirmation) } : null,
      installed: { count: installs.count, states: [...new Set(installs.items.map((row) => row.installation_status))] },
      verified: { verified: verify.verified, records: verify.records, last_at: verify.last_at },
    });
  }
  return { total: items.length, items };
}

export function capabilityDetail(person, capabilityKey, { version = null, runtime = null, runtimeVersion = null, os = null } = {}) {
  const record = visibleCapabilityVersion(person, capabilityKey, version);
  if (!record) return null;
  const current = currentVersionOf(capabilityKey);
  const dir = findDiskVersionDir(capabilityKey, record.version);
  const acquisitionRow = activeAcquisition(person.id, capabilityKey);
  const acquisition = shapeAcquisition(acquisitionRow);
  const installs = installState(person.id, capabilityKey, record.version);
  const verify = verificationSummary(person.id, capabilityKey, record.version);
  const dependencies = dependenciesFor(person, record);
  const compatibility = runtime
    ? checkRuntime(record, { runtime, runtime_version: runtimeVersion, os })
    : null;
  const update = updateInfoFor(person, acquisition, capabilityKey);
  const versionList = versionSummaries(capabilityKey);
  const previous = versionList.find((row) => row.version === record.version)?.previous_version ?? null;
  const diff = previous ? diffVersions(capabilityKey, previous, record.version) : null;
  const skills = (record.skills ?? []).map((skill) => ({
    ...skill,
    exists_on_disk: Boolean(dir) && fs.existsSync(path.join(dir, skill.path)),
  }));

  return {
    capability_key: capabilityKey,
    name: record.name,
    description: record.description,
    category: record.category,
    publisher: record.publisher,
    visibility: record.visibility,
    team: record.team,
    version: record.version,
    current_version: current?.version ?? record.version,
    is_current: record.version === (current?.version ?? record.version),
    registry_status: record.registry_status,
    lifecycle: lifecycleOf(capabilityKey),
    published_at: record.published_at,
    release_notes: record.release_notes,
    content_hash: record.content_hash,
    source_dir: record.source_dir,
    instructions: readOptional(dir, record.instructions || 'instructions.md'),
    checklist: readOptional(dir, record.checklist),
    skills,
    available_skills: skills,
    contract: {
      inputs: record.inputs ?? [],
      outputs: record.outputs ?? [],
      not_applicable: record.not_applicable ?? [],
      boundaries: record.boundaries ?? [],
      entry_skill: record.entry_skill,
      dependencies,
      runtime_compatibility: record.runtime_compatibility ?? [],
      required_permissions: record.required_permissions ?? [],
      verification_requirements: record.verification_requirements ?? [],
    },
    permission_summary: permissionSummary(record),
    compatibility,
    versions: versionList,
    version_history: versionList.map((row) => ({
      version: row.version,
      source: `capabilities/${capabilityKey}${row.version === current?.version ? '' : `/versions/${row.version}`}/manifest.json`,
      published_at: row.published_at,
      note: row.release_notes || '无更新说明',
      content_hash: row.content_hash,
    })),
    diff_from_previous: diff,
    acquisition,
    update,
    status: {
      published: true,
      acquired: acquisition,
      installed: installs.count > 0 ? { count: installs.count, items: installs.items } : null,
      verified: verify.verified ? verify : null,
      verification: verify,
      installations: installs.items,
      note: '四个状态分开：云端发布、账户获取、本地安装回报、指定 Runtime 验证。安装与验证只有本地 Agent 主动回报才有记录。',
    },
  };
}

export function myCapabilities(person) {
  const items = [];
  const rows = getDb().prepare(
    `SELECT pack_name, version, acquired_at, note, status, source, granted_permissions, revoked_at
     FROM acquisitions WHERE person_id = ? AND status = 'active' ORDER BY acquired_at DESC`,
  ).all(person.id);
  for (const acquisition of rows) {
    const record = visibleCapabilityVersion(person, acquisition.pack_name, acquisition.version);
    if (!record) {
      items.push({
        capability_key: acquisition.pack_name,
        version: acquisition.version,
        acquired_at: acquisition.acquired_at,
        unavailable: true,
        reason: '已获取版本不再可读或已下线',
      });
      continue;
    }
    const installs = installState(person.id, acquisition.pack_name, acquisition.version);
    const verify = verificationSummary(person.id, acquisition.pack_name, acquisition.version);
    const update = updateInfoFor(person, acquisition, acquisition.pack_name);
    items.push({
      capability_key: acquisition.pack_name,
      name: record.name,
      version: acquisition.version,
      acquired_at: acquisition.acquired_at,
      granted_permissions: jsonParse(acquisition.granted_permissions, []),
      content_hash: record.content_hash,
      dependencies: dependenciesFor(person, record),
      runtimes: (record.runtime_compatibility ?? []).map((item) => ({
        runtime: item.runtime,
        version_range: item.version_range,
        os: item.os,
        verified: item.verified,
      })),
      installations: installs.items,
      installed: installs.count > 0,
      verification: verify,
      verified: verify.verified,
      latest_version: currentVersionOf(acquisition.pack_name)?.version ?? acquisition.version,
      update,
    });
  }
  return { total: items.length, items };
}

export function verificationRecords(person, filters = {}) {
  const capabilityKey = filters.capability ?? null;
  const version = filters.version ?? null;
  const rows = listVerifications(person.id, capabilityKey);
  const filtered = rows.filter((row) => (version ? row.version === version : true));
  return {
    total: filtered.length,
    items: filtered.map((row) => ({
      ...row,
      capability_key: row.capability_key,
      verified_claim: row.verification_type === 'real_run' || row.verification_type === 'business'
        ? row.status === 'pass'
        : null,
    })),
  };
}

/** MCP 用：只返回用户已获取版本的正文，避免把未授权能力整包发给 Agent。 */
export function grantedCapability(person, capabilityKey, version = null) {
  const acquisition = activeAcquisition(person.id, capabilityKey);
  if (!acquisition) {
    const error = new Error('尚未获取该能力：请先在能力中心由本人点击获取');
    error.code = 'CAPABILITY_NOT_ACQUIRED';
    throw error;
  }
  const requested = version ?? acquisition.version;
  if (requested !== acquisition.version) {
    const error = new Error(`请求版本 ${requested} 与已获取版本 ${acquisition.version} 不一致`);
    error.code = 'VERSION_NOT_ACQUIRED';
    throw error;
  }
  const record = visibleCapabilityVersion(person, capabilityKey, requested);
  if (!record) {
    const error = new Error('已获取版本不可读或已下线');
    error.code = 'CAPABILITY_UNAVAILABLE';
    throw error;
  }
  const dir = findDiskVersionDir(capabilityKey, requested);
  if (!dir) {
    const error = new Error('已获取版本在云端目录中缺失');
    error.code = 'CAPABILITY_UNAVAILABLE';
    throw error;
  }
  const skills = (record.skills ?? []).map((skill) => ({
    name: skill.name,
    title: skill.title,
    description: skill.description,
    path: skill.path,
    content: readOptional(dir, skill.path),
  }));
  return {
    capability_key: capabilityKey,
    name: record.name,
    version: record.version,
    content_hash: record.content_hash,
    visibility: record.visibility,
    acquisition: {
      acquired_at: acquisition.acquired_at,
      granted_permissions: jsonParse(acquisition.granted_permissions, []),
    },
    description: record.description,
    instructions: readOptional(dir, record.instructions || 'instructions.md'),
    checklist: readOptional(dir, record.checklist),
    inputs: record.inputs ?? [],
    outputs: record.outputs ?? [],
    boundaries: record.boundaries ?? [],
    not_applicable: record.not_applicable ?? [],
    dependencies: dependenciesFor(person, record),
    runtime_compatibility: record.runtime_compatibility ?? [],
    required_permissions: record.required_permissions ?? [],
    verification_requirements: record.verification_requirements ?? [],
    skills,
  };
}

export function updateCheckFor(person, capabilityKey, fromVersion = null) {
  const acquisition = activeAcquisition(person.id, capabilityKey);
  const from = fromVersion || acquisition?.version || null;
  const current = currentVersionOf(capabilityKey);
  if (!current) return null;
  if (!from) {
    return {
      capability_key: capabilityKey,
      from_version: null,
      to_version: current.version,
      available: false,
      reason: '尚未获取该能力；先获取后才能检查更新',
      diff: null,
      requires_reconfirmation: false,
    };
  }
  const diff = diffVersions(capabilityKey, from, current.version);
  if (!diff) return null;
  return {
    capability_key: capabilityKey,
    from_version: from,
    to_version: current.version,
    available: compareVersions(current.version, from) > 0,
    diff,
    requires_reconfirmation: Boolean(diff.requires_reconfirmation),
    acquisition_version: acquisition?.version ?? null,
  };
}

export function readSkillContent(person, capabilityKey, skillName) {
  const acquisition = activeAcquisition(person.id, capabilityKey);
  const record = visibleCapabilityVersion(person, capabilityKey, acquisition?.version ?? null);
  if (!record) return null;
  const skill = (record.skills ?? []).find((item) => item.name === skillName);
  if (!skill) return null;
  const dir = findDiskVersionDir(capabilityKey, record.version);
  const content = readOptional(dir, skill.path);
  if (!content) return null;
  return { name: skill.name, title: skill.title, path: skill.path, content, version: record.version };
}

export function catalogFacets(person) {
  const items = catalogFor(person).items;
  return {
    categories: [...new Set(items.map((item) => item.category))].sort(),
    runtimes: [...new Set(items.flatMap((item) => item.runtimes.map((row) => row.runtime)))].sort(),
    versions: [...new Set(items.flatMap((item) => versionSummaries(item.capability_key).map((row) => row.version)))]
      .sort((a, b) => compareVersions(b, a)),
    statuses: [...new Set(items.map((item) => item.status))],
  };
}
