import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './store.mjs';
import { hashPassword, loadPeople } from './auth.mjs';
import { emitEvent } from './events.mjs';
import { DATA_DIR } from './paths.mjs';

/**
 * 队内协作域：成员 / 分工 / 交接。
 *
 * 这里解决的是「一个工作里几个人分头干」：
 * - workspace_members：谁在这个工作里，什么角色（owner / contributor / reviewer / observer）；
 * - assignments：谁负责交什么（要求、截止、状态）；
 * - handoffs：一次真实的产物转手（谁把哪个产物版本交给谁，对方收还是打回）。
 *
 * 交接单是一等对象而不是状态字段：一次交接要能回答「哪一版、从谁到谁、凭什么收/打回、谁拍的板」，
 * 这四件事都必须能独立引用，改状态就只剩一句文字，追溯时无从查起。
 */

const MEMBER_ROLE = new Set(['owner', 'contributor', 'reviewer', 'observer']);
const ASSIGNMENT_STATUS = new Set(['open', 'working', 'submitted', 'accepted', 'rejected']);
const HANDOFF_STATUS = new Set(['pending', 'accepted', 'rejected']);

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function fail(status, code, message, detail) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  if (detail !== undefined) error.body.error.detail = detail;
  return error;
}

function text(value, max, label, { required = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    if (required) throw fail(400, `${label.toUpperCase()}_REQUIRED`, `${label}不能为空`);
    return '';
  }
  if ([...raw].length > max) throw fail(400, `${label.toUpperCase()}_TOO_LONG`, `${label}不能超过 ${max} 字`);
  return raw;
}

function optionalText(value, max, label) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if ([...raw].length > max) throw fail(400, `${label.toUpperCase()}_TOO_LONG`, `${label}不能超过 ${max} 字`);
  return raw;
}

function enumValue(value, allowed, fallback, label) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;
  if (!allowed.has(raw)) throw fail(400, `${label.toUpperCase()}_INVALID`, `${label}不合法：${raw}`);
  return raw;
}

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS workspace_members (
      workspace_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'contributor',
      added_by TEXT NOT NULL DEFAULT '',
      added_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, person_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_members_person ON workspace_members(person_id);

    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      title TEXT NOT NULL,
      assignee_id TEXT NOT NULL,
      requirement TEXT NOT NULL DEFAULT '',
      due_at TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assignments_ws ON assignments(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_assignments_assignee ON assignments(assignee_id, status);

    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL DEFAULT '',
      from_person TEXT NOT NULL,
      to_person TEXT NOT NULL,
      artifact_version_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by TEXT NOT NULL DEFAULT '',
      decided_at TEXT NOT NULL DEFAULT '',
      reject_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_handoffs_to ON handoffs(to_person, status);
    CREATE INDEX IF NOT EXISTS idx_handoffs_from ON handoffs(from_person, status);
    CREATE INDEX IF NOT EXISTS idx_handoffs_ws ON handoffs(workspace_id, created_at);
  `);

  // owner 也是成员：旧库里的工作没有成员行，这里按 workspaces.person_id 补一次，幂等。
  // 全新库的模块加载顺序里 workspaces 表可能还没建，等它建好后再补，不能让服务启动直接失败。
  const hasWorkspaces = getDb().prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'",
  ).get();
  if (hasWorkspaces) {
    getDb().prepare(`
      INSERT OR IGNORE INTO workspace_members(workspace_id, person_id, role, added_by, added_at)
      SELECT id, person_id, 'owner', person_id, created_at FROM workspaces
    `).run();
  }
}

function personName(id) {
  const person = loadPeople().find((row) => row.id === id);
  return person?.name ?? id;
}

function personExists(id) {
  return loadPeople().some((row) => row.id === id);
}

function workspaceRow(workspaceId) {
  return getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId) ?? null;
}

function memberRow(workspaceId, personId) {
  return getDb().prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND person_id = ?').get(workspaceId, personId) ?? null;
}

/** 读权限：owner、工作成员，以及公开（团队 / 公司）工作的同团队同事。 */
function requireMember(personId, workspaceId) {
  const workspace = workspaceRow(workspaceId);
  if (!workspace) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在');
  if (!workspaceRole(personId, workspaceId)) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在，或不属于当前身份');
  return workspace;
}

function shapeMember(row) {
  return {
    workspace_id: row.workspace_id,
    person_id: row.person_id,
    name: personName(row.person_id),
    role: row.role,
    added_by: row.added_by,
    added_by_name: row.added_by ? personName(row.added_by) : '',
    added_at: row.added_at,
  };
}

/** 给其他模块用的只读判断：owner / contributor / reviewer 都算可写（observer 只看）。
 *  公开（team / company）的工作，同团队的人也可以直接点开、接着干，视同 contributor。 */
export function workspaceRole(personId, workspaceId) {
  const workspace = workspaceRow(workspaceId);
  if (!workspace) return null;
  if (workspace.person_id === personId) return 'owner';
  const member = memberRow(workspaceId, personId);
  if (member) return member.role;
  if (workspace.visibility === 'company') return 'contributor';
  if (workspace.visibility === 'team') {
    const people = loadPeople();
    const team = people.find((row) => row.id === personId)?.team;
    const ownerTeam = people.find((row) => row.id === workspace.person_id)?.team;
    if (team && ownerTeam && team === ownerTeam) return 'contributor';
  }
  return null;
}

/** 创建一个真实的团队账号并写回 people.json。
 *  只接受已有团队与已有权限项；密码用 scrypt 存哈希，绝不存明文。 */
export function createTeamMember(input = {}) {
  const file = path.join(DATA_DIR, 'people.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  const account = String(input.account ?? input.id ?? '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{2,23}$/.test(account)) {
    throw fail(400, 'ACCOUNT_INVALID', '账号需为 3-24 位小写字母、数字、下划线或连字符，且以字母开头');
  }
  if (rows.some((row) => String(row.id ?? '').toLowerCase() === account)) {
    throw fail(409, 'ACCOUNT_EXISTS', '这个账号已经存在');
  }
  const name = String(input.name ?? '').trim();
  if (!name) throw fail(400, 'NAME_REQUIRED', '姓名不能为空');
  if ([...name].length > 40) throw fail(400, 'NAME_TOO_LONG', '姓名不能超过 40 字');
  const team = String(input.team ?? '').trim();
  const teams = new Set(rows.map((row) => row.team).filter(Boolean));
  if (!team || !teams.has(team)) throw fail(400, 'TEAM_INVALID', '请选择已有团队');
  const password = String(input.password ?? '');
  if (password.length < 8) throw fail(400, 'PASSWORD_TOO_SHORT', '初始密码至少 8 位');
  const knownScopes = new Set(rows.flatMap((row) => (Array.isArray(row.scopes) ? row.scopes : [])));
  const requested = Array.isArray(input.scopes)
    ? input.scopes.map((scope) => String(scope))
    : ['memory:read', 'memory:write', 'knowledge:read', 'skill:read', 'result:sync', 'result:read'];
  const scopes = [...new Set(requested)];
  const unknown = scopes.filter((scope) => !knownScopes.has(scope));
  if (unknown.length > 0) throw fail(400, 'SCOPE_INVALID', '包含未知权限', { unknown });
  if (scopes.length === 0) throw fail(400, 'SCOPE_REQUIRED', '至少选择一项权限');
  if (!scopes.includes('result:read')) throw fail(400, 'SCOPE_RESULT_READ_REQUIRED', '成员必须保留查看交付权限（result:read）');

  const person = {
    id: account,
    name,
    team,
    scopes,
    password_hash: hashPassword(password),
    created_at: nowIso(),
  };
  rows.push(person);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(rows, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return person;
}

/** 团队名册：给团队协作页返回其他成员的账号与共享工作。
 *  只读 people.json 的公开身份字段，绝不返回密码、Token 或哈希。 */
export function teamDirectory(personId) {
  const people = loadPeople();
  const viewer = people.find((row) => row.id === personId) ?? null;
  const db = getDb();

  const teamOf = new Map(people.map((person) => [person.id, person.team ?? '']));
  const workspaceRows = db.prepare(
    'SELECT id, person_id, title, status, visibility, updated_at FROM workspaces ORDER BY updated_at DESC, created_at DESC',
  ).all();
  const memberRows = db.prepare('SELECT workspace_id, person_id, role FROM workspace_members').all();
  const memberships = new Map();
  for (const row of memberRows) {
    if (!memberships.has(row.workspace_id)) memberships.set(row.workspace_id, new Map());
    memberships.get(row.workspace_id).set(row.person_id, row.role);
  }

  const visibleTo = (ws, pid) => {
    if (ws.person_id === pid) return true;
    if (memberships.get(ws.id)?.has(pid)) return true;
    if (ws.visibility === 'company') return true;
    if (ws.visibility === 'team') {
      const viewerTeam = teamOf.get(pid) ?? '';
      const ownerTeam = teamOf.get(ws.person_id) ?? '';
      return Boolean(viewerTeam && ownerTeam && viewerTeam === ownerTeam);
    }
    return false;
  };

  const visibleWorkspaces = workspaceRows.filter((ws) => visibleTo(ws, personId));

  // 每位成员的共享工作要按「这个人自己能不能看到」来算：团队共享只对同团队的人生效，
  // 不能拿当前查看者的可见列表去给别的团队成员计数（否则销售团队的 Carol 会被算成 1 件）。
  const sharedWorksFor = (pid) => workspaceRows.filter((ws) => {
    if (ws.visibility !== 'private') return visibleTo(ws, pid);
    // 私密工作只有明确把别人加进来，才算协作里的共享工作；只有自己和 owner 行不混进来。
    const memberMap = memberships.get(ws.id);
    const involved = ws.person_id === pid || memberMap?.has(pid);
    if (!involved) return false;
    return memberMap ? [...memberMap.keys()].some((id) => id !== ws.person_id) : false;
  });

  const lastSeen = new Map();
  try {
    for (const row of db.prepare('SELECT person_id, MAX(last_seen_at) AS at FROM web_sessions GROUP BY person_id').all()) {
      if (row.person_id && row.at) lastSeen.set(row.person_id, row.at);
    }
  } catch {
    /* 测试或极简库里还没有会话表时按无活跃记录处理 */
  }

  const items = people.map((person) => {
    const sharedWorks = sharedWorksFor(person.id);
    return {
      id: person.id,
      account: person.id,
      name: person.name ?? person.id,
      team: person.team ?? '',
      scopes: Array.isArray(person.scopes) ? person.scopes : [],
      is_self: person.id === personId,
      shared_work_count: sharedWorks.length,
      shared_works: sharedWorks.map((ws) => ({
        id: ws.id,
        title: ws.title,
        status: ws.status,
        visibility: ws.visibility,
        owner_id: ws.person_id,
        owner_name: personName(ws.person_id),
        updated_at: ws.updated_at,
      })),
      last_active_at: lastSeen.get(person.id) ?? null,
    };
  });

  const teams = [];
  for (const person of people) {
    const key = person.team ?? '';
    let team = teams.find((row) => row.key === key);
    if (!team) {
      team = { key, member_count: 0 };
      teams.push(team);
    }
    team.member_count += 1;
  }

  return {
    current: viewer ? {
      id: viewer.id,
      account: viewer.id,
      name: viewer.name ?? viewer.id,
      team: viewer.team ?? '',
    } : null,
    teams,
    items,
  };
}

export function listMembers(personId, workspaceId) {
  requireMember(personId, workspaceId);
  const rows = getDb().prepare(
    `SELECT * FROM workspace_members WHERE workspace_id = ?
     ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'contributor' THEN 1 WHEN 'reviewer' THEN 2 ELSE 3 END, added_at ASC`,
  ).all(workspaceId);
  return { items: rows.map(shapeMember) };
}

export function addMember(person, workspaceId, input) {
  const workspace = requireMember(person.id, workspaceId);
  const actorRole = workspace.person_id === person.id
    ? 'owner'
    : (memberRow(workspaceId, person.id)?.role ?? 'observer');
  if (actorRole !== 'owner') throw fail(403, 'MEMBER_FORBIDDEN', '只有 owner 能加成员');
  const targetId = text(input.person_id, 80, '成员', { required: true });
  if (!personExists(targetId)) throw fail(404, 'PERSON_NOT_FOUND', `没有这个账号：${targetId}`);
  const role = enumValue(input.role, MEMBER_ROLE, 'contributor', '角色');
  if (role === 'owner') throw fail(400, 'ROLE_INVALID', 'owner 只能是工作创建人，不能手动指定');
  const existing = memberRow(workspaceId, targetId);
  if (existing) {
    if (existing.role === role) return { ...shapeMember(existing), duplicate: true };
    getDb().prepare('UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND person_id = ?')
      .run(role, workspaceId, targetId);
    const updated = memberRow(workspaceId, targetId);
    emitEvent({
      eventType: 'member.added',
      workspaceId,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      recipient: { type: 'member', id: targetId },
      correlationId: targetId,
      payload: { person_id: targetId, role, before: existing.role, after: role, actor: person.id, actor_name: person.name ?? person.id },
    });
    return shapeMember(updated);
  }
  const now = nowIso();
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO workspace_members(workspace_id, person_id, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, targetId, role, person.id, now);
    emitEvent({
      eventType: 'member.added',
      workspaceId,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      recipient: { type: 'member', id: targetId },
      correlationId: targetId,
      payload: { person_id: targetId, role, before: null, after: role, actor: person.id, actor_name: person.name ?? person.id },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return shapeMember(memberRow(workspaceId, targetId));
}

/** 移除工作参与人：只有 owner 能做；工作负责人不能被移除；还有未完成分工时先拦下。 */
export function removeMember(person, workspaceId, targetId) {
  const workspace = requireMember(person.id, workspaceId);
  const actorRole = workspace.person_id === person.id
    ? 'owner'
    : (memberRow(workspaceId, person.id)?.role ?? 'observer');
  if (actorRole !== 'owner') throw fail(403, 'MEMBER_FORBIDDEN', '只有 owner 能移除成员');
  const target = String(targetId ?? '').trim();
  if (!target) throw fail(400, 'MEMBER_REQUIRED', '缺少要移除的成员');
  if (target === workspace.person_id) throw fail(400, 'OWNER_CANNOT_REMOVE', '工作负责人不能被移除');
  const existing = memberRow(workspaceId, target);
  if (!existing) throw fail(404, 'MEMBER_NOT_FOUND', '这个成员不在工作里');
  const open = getDb().prepare(`
    SELECT COUNT(*) AS n FROM assignments
    WHERE workspace_id = ? AND assignee_id = ? AND status IN ('open', 'working', 'submitted')
  `).get(workspaceId, target);
  if (Number(open?.n ?? 0) > 0) {
    throw fail(409, 'MEMBER_HAS_ASSIGNMENTS', `${personName(target)} 还有 ${open.n} 项未完成分工，先完成或改派再移除`);
  }
  getDb().prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND person_id = ?').run(workspaceId, target);
  emitEvent({
    eventType: 'member.removed',
    workspaceId,
    sender: { type: 'user', id: person.id, name: person.name ?? person.id },
    recipient: { type: 'member', id: target },
    correlationId: target,
    payload: {
      person_id: target,
      role: existing.role,
      actor: person.id,
      actor_name: person.name ?? person.id,
    },
  });
  return { workspace_id: workspaceId, person_id: target, removed: true };
}

function artifactVersionRow(versionId) {
  return getDb().prepare(`
    SELECT v.*, a.name AS artifact_name, a.kind AS artifact_kind
    FROM workspace_artifact_versions v
    LEFT JOIN workspace_artifacts a ON a.id = v.artifact_id
    WHERE v.id = ?
  `).get(versionId) ?? null;
}

function assignmentRow(id) {
  return getDb().prepare('SELECT * FROM assignments WHERE id = ?').get(id) ?? null;
}

function shapeAssignment(row) {
  const handoff = getDb().prepare(
    'SELECT id, status, created_at FROM handoffs WHERE assignment_id = ? ORDER BY created_at DESC LIMIT 1',
  ).get(row.id) ?? null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    title: row.title,
    assignee_id: row.assignee_id,
    assignee_name: personName(row.assignee_id),
    requirement: row.requirement,
    due_at: row.due_at,
    status: row.status,
    created_by: row.created_by,
    created_by_name: row.created_by ? personName(row.created_by) : '',
    created_at: row.created_at,
    updated_at: row.updated_at,
    latest_handoff: handoff ? { id: handoff.id, status: handoff.status, created_at: handoff.created_at } : null,
  };
}

export function listAssignments(personId, workspaceId) {
  requireMember(personId, workspaceId);
  const rows = getDb().prepare('SELECT * FROM assignments WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId);
  return { items: rows.map(shapeAssignment) };
}

/** 分派给我、还没收的（open / working / submitted），供「我的工作」用。 */
export function assignmentsForAssignee(personId, { statuses = ['open', 'working', 'submitted'], limit = 50 } = {}) {
  const list = statuses.filter((status) => ASSIGNMENT_STATUS.has(status));
  if (list.length === 0) return { items: [] };
  const placeholders = list.map(() => '?').join(', ');
  const rows = getDb().prepare(
    `SELECT * FROM assignments WHERE assignee_id = ? AND status IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`,
  ).all(personId, ...list, Math.min(Math.max(Number(limit) || 50, 1), 200));
  const items = rows.map((row) => {
    const shaped = shapeAssignment(row);
    const workspace = workspaceRow(row.workspace_id);
    return { ...shaped, workspace_title: workspace?.title ?? row.workspace_id };
  });
  return { items };
}

export function createAssignment(person, workspaceId, input) {
  requireMember(person.id, workspaceId);
  const title = text(input.title, 200, '分工标题', { required: true });
  const assigneeId = text(input.assignee_id, 80, '负责人', { required: true });
  const workspace = workspaceRow(workspaceId);
  if (!personExists(assigneeId)) throw fail(404, 'PERSON_NOT_FOUND', `没有这个账号：${assigneeId}`);
  if (workspace.person_id !== assigneeId && !memberRow(workspaceId, assigneeId)) {
    throw fail(400, 'ASSIGNEE_NOT_MEMBER', `${assigneeId} 还不是这个工作的成员；先把人加进来再分派`);
  }
  const requirement = optionalText(input.requirement, 2000, '要交什么');
  const dueAt = optionalText(input.due_at, 40, '截止时间');
  const now = nowIso();
  const row = {
    id: newId('asg'),
    workspace_id: workspaceId,
    title,
    assignee_id: assigneeId,
    requirement,
    due_at: dueAt,
    status: 'open',
    created_by: person.id,
    created_at: now,
    updated_at: now,
  };
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO assignments(id, workspace_id, title, assignee_id, requirement, due_at, status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.workspace_id, row.title, row.assignee_id, row.requirement, row.due_at, row.status, row.created_by, row.created_at, row.updated_at);
    emitEvent({
      eventType: 'assignment.created',
      workspaceId,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      recipient: { type: 'member', id: assigneeId },
      correlationId: row.id,
      payload: {
        assignment_id: row.id,
        title,
        assignee_id: assigneeId,
        requirement,
        due_at: dueAt,
        actor: person.id,
        actor_name: person.name ?? person.id,
        before: null,
        after: { status: 'open', assignee_id: assigneeId },
      },
    });
    emitEvent({
      eventType: 'assignment.assigned',
      workspaceId,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      recipient: { type: 'member', id: assigneeId },
      correlationId: row.id,
      payload: { assignment_id: row.id, assignee_id: assigneeId, actor: person.id, actor_name: person.name ?? person.id },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return shapeAssignment(assignmentRow(row.id));
}

export function updateAssignment(person, workspaceId, assignmentId, input) {
  requireMember(person.id, workspaceId);
  const before = assignmentRow(assignmentId);
  if (!before || before.workspace_id !== workspaceId) throw fail(404, 'ASSIGNMENT_NOT_FOUND', '分工项不存在');
  const workspace = workspaceRow(workspaceId);
  const canEdit = workspace.person_id === person.id || before.created_by === person.id || before.assignee_id === person.id;
  if (!canEdit) throw fail(403, 'ASSIGNMENT_FORBIDDEN', '只有 owner、创建人或负责人能改这个分工项');

  const patch = {};
  if (input.title !== undefined) patch.title = text(input.title, 200, '分工标题', { required: true });
  if (input.requirement !== undefined) patch.requirement = optionalText(input.requirement, 2000, '要交什么');
  if (input.due_at !== undefined) patch.due_at = optionalText(input.due_at, 40, '截止时间');
  if (input.assignee_id !== undefined) {
    const assigneeId = text(input.assignee_id, 80, '负责人', { required: true });
    if (!personExists(assigneeId)) throw fail(404, 'PERSON_NOT_FOUND', `没有这个账号：${assigneeId}`);
    if (workspace.person_id !== assigneeId && !memberRow(workspaceId, assigneeId)) {
      throw fail(400, 'ASSIGNEE_NOT_MEMBER', `${assigneeId} 还不是这个工作的成员`);
    }
    patch.assignee_id = assigneeId;
  }
  // 状态只允许人工推进到 open / working；submitted 由交接产生，accepted / rejected 由接收方拍板。
  if (input.status !== undefined) {
    const status = String(input.status);
    if (!['open', 'working'].includes(status)) {
      throw fail(400, 'ASSIGNMENT_STATUS_INVALID', '人工只能把分工项改成 open / working；submitted 由交接产生，accepted / rejected 由接收方决定');
    }
    patch.status = status;
  }
  if (Object.keys(patch).length === 0) return shapeAssignment(before);

  const now = nowIso();
  const next = { ...before, ...patch, updated_at: now };
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE assignments SET title = ?, assignee_id = ?, requirement = ?, due_at = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(next.title, next.assignee_id, next.requirement, next.due_at, next.status, now, assignmentId);
    emitEvent({
      eventType: patch.assignee_id && patch.assignee_id !== before.assignee_id ? 'assignment.assigned' : 'assignment.updated',
      workspaceId,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      recipient: { type: 'member', id: next.assignee_id },
      correlationId: assignmentId,
      payload: {
        assignment_id: assignmentId,
        assignee_id: next.assignee_id,
        actor: person.id,
        actor_name: person.name ?? person.id,
        before: { title: before.title, assignee_id: before.assignee_id, status: before.status },
        after: { title: next.title, assignee_id: next.assignee_id, status: next.status },
      },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return shapeAssignment(assignmentRow(assignmentId));
}

function shapeHandoff(row, { includeContent = false } = {}) {
  const workspace = workspaceRow(row.workspace_id);
  const version = artifactVersionRow(row.artifact_version_id);
  const assignment = row.assignment_id ? assignmentRow(row.assignment_id) : null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    workspace_title: workspace?.title ?? row.workspace_id,
    assignment_id: row.assignment_id,
    assignment_title: assignment?.title ?? '',
    from_person: row.from_person,
    from_name: personName(row.from_person),
    to_person: row.to_person,
    to_name: personName(row.to_person),
    artifact_version_id: row.artifact_version_id,
    artifact_id: version?.artifact_id ?? '',
    artifact_name: version?.artifact_name ?? '',
    artifact_version: version?.version ?? 0,
    artifact_sha256: version?.sha256 ?? '',
    artifact_size: version?.size ?? 0,
    artifact_created_at: version?.created_at ?? '',
    note: row.note,
    status: row.status,
    decided_by: row.decided_by,
    decided_by_name: row.decided_by ? personName(row.decided_by) : '',
    decided_at: row.decided_at,
    reject_reason: row.reject_reason,
    created_at: row.created_at,
    ...(includeContent ? { artifact_content: version?.content ?? '' } : {}),
  };
}

export function listHandoffs(personId, { box = 'inbox', status = '', limit = 50, workspaceId = '' } = {}) {
  const params = [];
  let sql = 'SELECT * FROM handoffs WHERE 1 = 1';
  if (workspaceId) {
    requireMember(personId, workspaceId);
    sql += ' AND workspace_id = ?';
    params.push(workspaceId);
  } else {
    const column = box === 'outbox' ? 'from_person' : 'to_person';
    sql += ` AND ${column} = ?`;
    params.push(personId);
  }
  if (status && HANDOFF_STATUS.has(String(status))) {
    sql += ' AND status = ?';
    params.push(String(status));
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Math.min(Math.max(Number(limit) || 50, 1), 200));
  const rows = getDb().prepare(sql).all(...params);
  return { items: rows.map((row) => shapeHandoff(row)), box: workspaceId ? 'workspace' : box };
}

export function getHandoff(personId, handoffId, { includeContent = true } = {}) {
  const row = getDb().prepare('SELECT * FROM handoffs WHERE id = ?').get(handoffId);
  if (!row) throw fail(404, 'HANDOFF_NOT_FOUND', '交接单不存在');
  const workspace = workspaceRow(row.workspace_id);
  const isParticipant = row.from_person === personId || row.to_person === personId || row.decided_by === personId;
  const isOwner = workspace?.person_id === personId;
  if (!isParticipant && !isOwner) throw fail(404, 'HANDOFF_NOT_FOUND', '交接单不存在，或不属于当前身份');

  const events = getDb().prepare(
    `SELECT * FROM workspace_events
     WHERE correlation_id = ? AND event_type LIKE 'handoff.%'
     ORDER BY seq ASC LIMIT 50`,
  ).all(row.id).map((event) => ({
    seq: event.seq,
    event_type: event.event_type,
    actor: event.sender_id,
    actor_name: event.sender_name,
    payload: (() => { try { return JSON.parse(event.payload_json); } catch { return {}; } })(),
    created_at: event.created_at,
  }));

  const assignment = row.assignment_id ? assignmentRow(row.assignment_id) : null;
  return {
    handoff: shapeHandoff(row, { includeContent }),
    assignment: assignment ? shapeAssignment(assignment) : null,
    events,
  };
}

export function createHandoff(person, workspaceId, input) {
  const workspace = requireMember(person.id, workspaceId);
  const toPerson = text(input.to_person, 80, '接收人', { required: true });
  if (!personExists(toPerson)) throw fail(404, 'PERSON_NOT_FOUND', `没有这个账号：${toPerson}`);
  if (toPerson === person.id) throw fail(400, 'HANDOFF_SELF', '不能把产物交给自己');
  if (workspace.person_id !== toPerson && !memberRow(workspaceId, toPerson)) {
    throw fail(400, 'RECEIVER_NOT_MEMBER', `${toPerson} 还不是这个工作的成员；先把人加进来再交接`);
  }
  const versionId = text(input.artifact_version_id, 80, '产物版本', { required: true });
  const version = artifactVersionRow(versionId);
  if (!version || version.workspace_id !== workspaceId) throw fail(404, 'ARTIFACT_VERSION_NOT_FOUND', '产物版本不存在于这个工作');
  const assignmentId = optionalText(input.assignment_id, 80, '分工项');
  let assignment = null;
  if (assignmentId) {
    assignment = assignmentRow(assignmentId);
    if (!assignment || assignment.workspace_id !== workspaceId) throw fail(404, 'ASSIGNMENT_NOT_FOUND', '分工项不存在于这个工作');
    if (assignment.assignee_id !== person.id) {
      throw fail(400, 'ASSIGNMENT_NOT_MINE', `这条分工项派给了 ${personName(assignment.assignee_id)}，不是你交`);
    }
  }
  const note = optionalText(input.note, 2000, '交接说明');
  const now = nowIso();
  const row = {
    id: newId('hof'),
    workspace_id: workspaceId,
    assignment_id: assignmentId,
    from_person: person.id,
    to_person: toPerson,
    artifact_version_id: versionId,
    note,
    status: 'pending',
    decided_by: '',
    decided_at: '',
    reject_reason: '',
    created_at: now,
  };
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO handoffs(id, workspace_id, assignment_id, from_person, to_person, artifact_version_id, note, status, decided_by, decided_at, reject_reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', '', ?)
    `).run(row.id, row.workspace_id, row.assignment_id, row.from_person, row.to_person, row.artifact_version_id, row.note, row.status, row.created_at);
    if (assignmentId) {
      db.prepare('UPDATE assignments SET status = ?, updated_at = ? WHERE id = ?').run('submitted', now, assignmentId);
    }
    emitEvent({
      eventType: 'handoff.created',
      workspaceId,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      recipient: { type: 'member', id: toPerson },
      correlationId: row.id,
      payload: {
        handoff_id: row.id,
        assignment_id: assignmentId,
        from: person.id,
        to: toPerson,
        artifact_version_id: versionId,
        artifact_name: version.artifact_name,
        artifact_version: version.version,
        artifact_sha256: version.sha256,
        note,
        actor: person.id,
        actor_name: person.name ?? person.id,
        before: null,
        after: { status: 'pending' },
      },
    });
    if (assignmentId) {
      emitEvent({
        eventType: 'assignment.submitted',
        workspaceId,
        sender: { type: 'user', id: person.id, name: person.name ?? person.id },
        recipient: { type: 'member', id: toPerson },
        correlationId: assignmentId,
        causationId: row.id,
        payload: { assignment_id: assignmentId, handoff_id: row.id, actor: person.id, actor_name: person.name ?? person.id, before: { status: assignment?.status ?? 'working' }, after: { status: 'submitted' } },
      });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return shapeHandoff(getDb().prepare('SELECT * FROM handoffs WHERE id = ?').get(row.id));
}

export function decideHandoff(person, handoffId, input) {
  const row = getDb().prepare('SELECT * FROM handoffs WHERE id = ?').get(handoffId);
  if (!row) throw fail(404, 'HANDOFF_NOT_FOUND', '交接单不存在');
  if (row.to_person !== person.id) throw fail(403, 'HANDOFF_FORBIDDEN', '只有接收人能收或打回');
  if (row.status !== 'pending') throw fail(409, 'HANDOFF_DECIDED', `这张交接单已经 ${row.status}，不能重复处理`);
  const decision = enumValue(input.decision, new Set(['accept', 'reject']), '', '处理方式');
  const reason = decision === 'reject'
    ? text(input.reject_reason, 2000, '打回理由', { required: true })
    : '';
  const now = nowIso();
  const nextStatus = decision === 'accept' ? 'accepted' : 'rejected';
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE handoffs SET status = ?, decided_by = ?, decided_at = ?, reject_reason = ? WHERE id = ?')
      .run(nextStatus, person.id, now, reason, handoffId);
    if (row.assignment_id) {
      db.prepare('UPDATE assignments SET status = ?, updated_at = ? WHERE id = ?')
        .run(nextStatus === 'accepted' ? 'accepted' : 'rejected', now, row.assignment_id);
    }
    emitEvent({
      eventType: nextStatus === 'accepted' ? 'handoff.accepted' : 'handoff.rejected',
      workspaceId: row.workspace_id,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      recipient: { type: 'member', id: row.from_person },
      correlationId: row.id,
      payload: {
        handoff_id: row.id,
        assignment_id: row.assignment_id,
        from: row.from_person,
        to: row.to_person,
        decision,
        reject_reason: reason,
        actor: person.id,
        actor_name: person.name ?? person.id,
        before: { status: 'pending' },
        after: { status: nextStatus },
      },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return shapeHandoff(getDb().prepare('SELECT * FROM handoffs WHERE id = ?').get(handoffId));
}