import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { emitEvent } from './events.mjs';
import { loadPeople } from './auth.mjs';

/**
 * 企业业务核心：客户 / 供应商 / 合同。
 *
 * parties：客户与供应商合并成一张表（ERPNext Customer / Supplier 的最小交集），
 *          只保留 9 个业务字段；信用额度、价目表、银行账户、税率分类等一律不要。
 * contracts：ERPNext Contract 的最小交集，条款正文不落表，只存 terms_hash。
 * 这两张表是新的原生事实（蓝图第一层本来就缺），不是任何表的派生投影。
 *
 * 第 4 层 = 字段变更时间线：每次写都在同一事务里发 party.updated / contract.updated，
 * payload { field, from, to, actor }，前端直接渲染，不靠 updated_at 糊。
 */

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS parties (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      party_type TEXT NOT NULL,
      legal_type TEXT NOT NULL DEFAULT 'company',
      "group" TEXT NOT NULL DEFAULT '',
      territory TEXT NOT NULL DEFAULT '',
      tax_id TEXT NOT NULL DEFAULT '',
      owner_id TEXT NOT NULL DEFAULT '',
      disabled INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_parties_type ON parties(party_type, disabled);

    CREATE TABLE IF NOT EXISTS contracts (
      id TEXT PRIMARY KEY,
      party_id TEXT NOT NULL,
      party_type TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unsigned',
      fulfilment_status TEXT NOT NULL DEFAULT 'n/a',
      start_date TEXT NOT NULL DEFAULT '',
      end_date TEXT NOT NULL DEFAULT '',
      is_signed INTEGER NOT NULL DEFAULT 0,
      signee TEXT NOT NULL DEFAULT '',
      signed_on TEXT NOT NULL DEFAULT '',
      signed_ip TEXT NOT NULL DEFAULT '',
      terms_hash TEXT NOT NULL DEFAULT '',
      amended_from TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_contracts_party ON contracts(party_id, status);
  `);
}

const PARTY_TYPES = ['customer', 'supplier', 'both'];
const LEGAL_TYPES = ['company', 'individual', 'partnership'];
const CONTRACT_STATUS = ['unsigned', 'active', 'inactive', 'cancelled'];
const FULFILMENT = ['n/a', 'unfulfilled', 'partially', 'fulfilled', 'lapsed'];
const PARTY_FIELDS = ['name', 'party_type', 'legal_type', 'group', 'territory', 'tax_id', 'owner_id', 'disabled'];
const CONTRACT_FIELDS = ['title', 'status', 'fulfilment_status', 'start_date', 'end_date', 'is_signed', 'signee', 'signed_on', 'signed_ip', 'amended_from'];

function peopleNames() {
  try {
    return new Map(loadPeople().map((person) => [person.id, person.name]));
  } catch {
    return new Map();
  }
}

function rowToParty(row, names = peopleNames()) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    party_type: row.party_type,
    legal_type: row.legal_type,
    group: row.group,
    territory: row.territory,
    tax_id: row.tax_id,
    owner_id: row.owner_id,
    owner_name: names.get(row.owner_id) ?? '',
    disabled: Boolean(row.disabled),
    created_by: row.created_by,
    created_by_name: names.get(row.created_by) ?? '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToContract(row) {
  if (!row) return null;
  return {
    id: row.id,
    party_id: row.party_id,
    party_type: row.party_type,
    title: row.title,
    status: row.status,
    fulfilment_status: row.fulfilment_status,
    start_date: row.start_date,
    end_date: row.end_date,
    is_signed: Boolean(row.is_signed),
    signee: row.signee,
    signed_on: row.signed_on,
    signed_ip: row.signed_ip,
    terms_hash: row.terms_hash,
    amended_from: row.amended_from,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function fieldEvents(objectType, objectId, eventType) {
  return getDb().prepare(`
    SELECT seq, id, payload_json, created_at
    FROM workspace_events
    WHERE event_type = ? AND json_extract(payload_json, '$.${objectType}_id') = ?
    ORDER BY seq ASC
  `).all(eventType, objectId).map((row) => {
    let payload = {};
    try { payload = JSON.parse(row.payload_json); } catch { payload = {}; }
    return {
      event_id: row.id,
      seq: row.seq,
      field: payload.field ?? '',
      from: payload.from ?? '',
      to: payload.to ?? '',
      actor: payload.actor ?? '',
      actor_name: payload.actor_name ?? payload.actor ?? '',
      at: row.created_at,
    };
  });
}

const FIELD_LABEL = {
  name: '名称',
  party_type: '对象类型',
  legal_type: '主体类型',
  group: '分组',
  territory: '地区',
  tax_id: '税号',
  owner_id: '负责人',
  disabled: '停用',
  title: '标题',
  status: '状态',
  fulfilment_status: '履约状态',
  start_date: '开始日期',
  end_date: '结束日期',
  is_signed: '已签署',
  signee: '签署人',
  signed_on: '签署日期',
  signed_ip: '签署 IP',
  amended_from: '修订自',
};

function timelineOf(objectType, id, eventType) {
  const events = fieldEvents(objectType, id, eventType).map((event) => ({
    ...event,
    label: FIELD_LABEL[event.field] ?? event.field,
  }));
  return events;
}

export function listParties({ partyType } = {}) {
  const names = peopleNames();
  const rows = partyType && PARTY_TYPES.includes(partyType)
    ? getDb().prepare('SELECT * FROM parties WHERE disabled = 0 AND (party_type = ? OR party_type = \'both\') ORDER BY created_at ASC').all(partyType)
    : getDb().prepare('SELECT * FROM parties WHERE disabled = 0 ORDER BY created_at ASC').all();
  return {
    total: rows.length,
    customers: rows.filter((row) => row.party_type === 'customer' || row.party_type === 'both').length,
    suppliers: rows.filter((row) => row.party_type === 'supplier' || row.party_type === 'both').length,
    items: rows.map((row) => rowToParty(row, names)),
  };
}

export function getParty(id) {
  const names = peopleNames();
  const row = getDb().prepare('SELECT * FROM parties WHERE id = ?').get(id);
  if (!row) return null;
  const contracts = getDb().prepare('SELECT * FROM contracts WHERE party_id = ? ORDER BY created_at ASC').all(id);
  return {
    party: rowToParty(row, names),
    contracts: contracts.map(rowToContract),
    timeline: timelineOf('party', id, 'party.updated'),
    created: { by: row.created_by, by_name: names.get(row.created_by) ?? '', at: row.created_at },
  };
}

export function listContracts({ partyId, status } = {}) {
  let sql = 'SELECT * FROM contracts';
  const where = [];
  const params = [];
  if (partyId) { where.push('party_id = ?'); params.push(partyId); }
  if (status && CONTRACT_STATUS.includes(status)) { where.push('status = ?'); params.push(status); }
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  sql += ' ORDER BY created_at ASC';
  const rows = getDb().prepare(sql).all(...params);
  const partyNames = new Map(getDb().prepare('SELECT id, name FROM parties').all().map((row) => [row.id, row.name]));
  return {
    total: rows.length,
    items: rows.map((row) => ({ ...rowToContract(row), party_name: partyNames.get(row.party_id) ?? '' })),
  };
}

export function getContract(id) {
  const row = getDb().prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  if (!row) return null;
  const party = getDb().prepare('SELECT id, name, party_type, owner_id FROM parties WHERE id = ?').get(row.party_id);
  const names = peopleNames();
  return {
    contract: { ...rowToContract(row), party_name: party?.name ?? '', created_by_name: names.get(row.created_by) ?? row.created_by },
    party: party ? { id: party.id, name: party.name, party_type: party.party_type, owner_id: party.owner_id, owner_name: names.get(party.owner_id) ?? '' } : null,
    timeline: timelineOf('contract', id, 'contract.updated'),
  };
}

function pick(input, fields) {
  const out = {};
  for (const field of fields) {
    if (input[field] !== undefined) out[field] = input[field];
  }
  return out;
}

function normalize(value) {
  if (typeof value === 'boolean') return value ? '1' : '0';
  return String(value ?? '');
}

function emitFieldChanges(objectType, objectId, eventType, before, after, actor, fields) {
  const changes = [];
  for (const field of fields) {
    const from = normalize(before[field]);
    const to = normalize(after[field]);
    if (from === to) continue;
    changes.push({ field, from, to });
    emitEvent({
      eventType,
      workspaceId: '',
      recipient: { type: objectType, id: objectId },
      sender: { type: 'user', id: actor.id, name: actor.name },
      payload: {
        [`${objectType}_id`]: objectId,
        field,
        from,
        to,
        actor: actor.id,
        actor_name: actor.name,
      },
    });
  }
  return changes;
}

/** 客户/供应商写接口：同一事务里改行 + 发 party.updated（每字段一条）。 */
export function updateParty(id, patch, actor = { id: 'alice', name: 'Alice' }) {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM parties WHERE id = ?').get(id);
    if (!row) { db.exec('ROLLBACK'); return null; }
    const before = rowToParty(row);
    const merged = { ...before, ...pick(patch, PARTY_FIELDS) };
    const sets = [];
    const params = [];
    for (const field of PARTY_FIELDS) {
      const value = field === 'disabled' ? (merged[field] ? 1 : 0) : String(merged[field] ?? '');
      sets.push(`"${field}" = ?`);
      params.push(value);
    }
    const now = nowIso();
    db.prepare(`UPDATE parties SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, now, id);
    const after = rowToParty(db.prepare('SELECT * FROM parties WHERE id = ?').get(id));
    const changes = emitFieldChanges('party', id, 'party.updated', before, after, actor, PARTY_FIELDS);
    db.exec('COMMIT');
    return { party: after, changes };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** 合同写接口：同一事务里改行 + 发 contract.updated（每字段一条）。 */
export function updateContract(id, patch, actor = { id: 'alice', name: 'Alice' }) {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
    if (!row) { db.exec('ROLLBACK'); return null; }
    const before = rowToContract(row);
    const merged = { ...before, ...pick(patch, CONTRACT_FIELDS) };
    const sets = [];
    const params = [];
    for (const field of CONTRACT_FIELDS) {
      const value = field === 'is_signed' ? (merged[field] ? 1 : 0) : String(merged[field] ?? '');
      sets.push(`${field} = ?`);
      params.push(value);
    }
    db.prepare(`UPDATE contracts SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    const after = rowToContract(db.prepare('SELECT * FROM contracts WHERE id = ?').get(id));
    const changes = emitFieldChanges('contract', id, 'contract.updated', before, after, actor, CONTRACT_FIELDS);
    db.exec('COMMIT');
    return { contract: after, changes };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** 只在 seed 里用：建客户/供应商（不产生 updated 事件，创建信息走 created_by/created_at）。 */
export function createParty(input, actor = { id: 'alice', name: 'Alice' }) {
  const id = input.id ?? newId('party');
  const now = nowIso();
  getDb().prepare(`INSERT INTO parties(id,name,party_type,legal_type,"group",territory,tax_id,owner_id,disabled,created_by,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    String(input.name ?? ''),
    PARTY_TYPES.includes(input.party_type) ? input.party_type : 'customer',
    LEGAL_TYPES.includes(input.legal_type) ? input.legal_type : 'company',
    String(input.group ?? ''),
    String(input.territory ?? ''),
    String(input.tax_id ?? ''),
    String(input.owner_id ?? actor.id),
    input.disabled ? 1 : 0,
    actor.id,
    String(input.created_at ?? now),
    String(input.created_at ?? now),
  );
  return rowToParty(getDb().prepare('SELECT * FROM parties WHERE id = ?').get(id));
}

export function insertContract(input = {}) {
  const db = getDb();
  const id = input.id ?? newId('ctr');
  const terms = String(input.terms ?? '');
  const row = {
    id,
    party_id: String(input.party_id ?? ''),
    party_type: String(input.party_type ?? 'customer'),
    title: String(input.title ?? ''),
    status: CONTRACT_STATUS.includes(input.status) ? input.status : 'unsigned',
    fulfilment_status: FULFILMENT.includes(input.fulfilment_status) ? input.fulfilment_status : 'n/a',
    start_date: String(input.start_date ?? ''),
    end_date: String(input.end_date ?? ''),
    is_signed: input.is_signed ? 1 : 0,
    signee: String(input.signee ?? ''),
    signed_on: String(input.signed_on ?? ''),
    signed_ip: String(input.signed_ip ?? ''),
    terms_hash: terms ? sha256Hex(terms) : String(input.terms_hash ?? ''),
    amended_from: String(input.amended_from ?? ''),
    created_by: String(input.created_by ?? 'alice'),
    created_at: String(input.created_at ?? nowIso()),
  };
  db.prepare(`INSERT INTO contracts(id,party_id,party_type,title,status,fulfilment_status,start_date,end_date,is_signed,signee,signed_on,signed_ip,terms_hash,amended_from,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, row.party_id, row.party_type, row.title, row.status, row.fulfilment_status, row.start_date, row.end_date,
    row.is_signed, row.signee, row.signed_on, row.signed_ip, row.terms_hash, row.amended_from, row.created_by, row.created_at,
  );
  return getContract(id);
}

/** 只读 GET + 写 PATCH（写接口在同一事务里发字段变更事件）。 */
export function mountPartyRoutes(api, { requireScope, csrf, wrap, fail }) {
  const read = requireScope('result:read');
  const write = requireScope('result:sync');

  api.get('/parties', read, wrap((req, res) => {
    res.json({ data: listParties({ partyType: String(req.query.party_type ?? '') }) });
  }));

  api.get('/parties/:id', read, wrap((req, res) => {
    const data = getParty(String(req.params.id));
    if (!data) throw fail(404, 'PARTY_NOT_FOUND', '客户/供应商不存在');
    res.json({ data });
  }));

  api.post('/parties', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const name = String(body.name ?? '').trim();
    if (!name) throw fail(400, 'PARTY_NAME_REQUIRED', '请填写关系方名称');
    if ([...name].length > 80) throw fail(400, 'PARTY_NAME_TOO_LONG', '名称不能超过 80 字');
    const partyType = PARTY_TYPES.includes(body.party_type) ? body.party_type : 'customer';
    const created = createParty({
      name,
      party_type: partyType,
      legal_type: body.legal_type,
      group: body.group,
      territory: body.territory,
      tax_id: body.tax_id,
      owner_id: String(body.owner_id ?? '').trim() || req.person.id,
    }, { id: req.person.id, name: req.person.name || req.person.id });
    res.status(201).json({ data: created });
  }));

  api.patch('/parties/:id', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const id = String(req.params.id);
    const patch = {};
    if (body.name !== undefined) {
      const name = String(body.name ?? '').trim();
      if (!name) throw fail(400, 'PARTY_NAME_REQUIRED', '请填写关系方名称');
      if ([...name].length > 80) throw fail(400, 'PARTY_NAME_TOO_LONG', '名称不能超过 80 字');
      patch.name = name;
    }
    if (body.party_type !== undefined) {
      if (!PARTY_TYPES.includes(body.party_type)) throw fail(400, 'PARTY_TYPE_INVALID', '对象类型只能是客户 / 供应商 / 客户 + 供应商');
      patch.party_type = body.party_type;
    }
    if (body.legal_type !== undefined) {
      if (!LEGAL_TYPES.includes(body.legal_type)) throw fail(400, 'PARTY_LEGAL_TYPE_INVALID', '主体类型只能是公司 / 个人 / 合伙');
      patch.legal_type = body.legal_type;
    }
    for (const field of ['group', 'territory', 'tax_id']) {
      if (body[field] !== undefined) patch[field] = String(body[field] ?? '').trim();
    }
    if (body.owner_id !== undefined) {
      const owner = String(body.owner_id ?? '').trim();
      if (owner && !peopleNames().has(owner)) throw fail(400, 'PARTY_OWNER_INVALID', '负责人不存在');
      patch.owner_id = owner;
    }
    if (body.disabled !== undefined) patch.disabled = Boolean(body.disabled);
    const result = updateParty(id, patch, { id: req.person.id, name: req.person.name });
    if (!result) throw fail(404, 'PARTY_NOT_FOUND', '客户/供应商不存在');
    res.json({ data: { ...result, ...getParty(id) } });
  }));

  api.get('/contracts', read, wrap((req, res) => {
    res.json({ data: listContracts({ partyId: String(req.query.party_id ?? ''), status: String(req.query.status ?? '') }) });
  }));

  api.get('/contracts/:id', read, wrap((req, res) => {
    const data = getContract(String(req.params.id));
    if (!data) throw fail(404, 'CONTRACT_NOT_FOUND', '合同不存在');
    res.json({ data });
  }));

  api.post('/contracts', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const title = String(body.title ?? '').trim();
    if (!title) throw fail(400, 'CONTRACT_TITLE_REQUIRED', '请填写合同名称');
    if ([...title].length > 120) throw fail(400, 'CONTRACT_TITLE_TOO_LONG', '合同名称不能超过 120 字');
    const partyId = String(body.party_id ?? '').trim();
    if (!partyId) throw fail(400, 'CONTRACT_PARTY_REQUIRED', '请选择相对方（客户/供应商）');
    const party = getDb().prepare('SELECT id, party_type FROM parties WHERE id = ?').get(partyId);
    if (!party) throw fail(404, 'PARTY_NOT_FOUND', '关系方不存在，请先建一个关系方');
    const start = String(body.start_date ?? '').trim();
    const end = String(body.end_date ?? '').trim();
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if ((start && !datePattern.test(start)) || (end && !datePattern.test(end))) {
      throw fail(400, 'CONTRACT_DATE_INVALID', '日期格式应为 YYYY-MM-DD');
    }
    if (start && end && start > end) throw fail(400, 'CONTRACT_DATE_RANGE', '结束日期不能早于开始日期');
    const detail = insertContract({
      title,
      party_id: partyId,
      party_type: party.party_type,
      status: CONTRACT_STATUS.includes(body.status) ? body.status : 'unsigned',
      fulfilment_status: FULFILMENT.includes(body.fulfilment_status) ? body.fulfilment_status : 'n/a',
      start_date: start,
      end_date: end,
      is_signed: Boolean(body.is_signed),
      signee: body.signee,
      signed_on: body.signed_on,
      terms: body.terms,
      created_by: req.person.id,
    });
    res.status(201).json({ data: detail });
  }));

  api.patch('/contracts/:id', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const id = String(req.params.id);
    const row = getDb().prepare('SELECT start_date, end_date FROM contracts WHERE id = ?').get(id);
    if (!row) throw fail(404, 'CONTRACT_NOT_FOUND', '合同不存在');
    const patch = {};
    if (body.title !== undefined) {
      const title = String(body.title ?? '').trim();
      if (!title) throw fail(400, 'CONTRACT_TITLE_REQUIRED', '请填写合同名称');
      if ([...title].length > 120) throw fail(400, 'CONTRACT_TITLE_TOO_LONG', '合同名称不能超过 120 字');
      patch.title = title;
    }
    if (body.status !== undefined) {
      if (!CONTRACT_STATUS.includes(body.status)) throw fail(400, 'CONTRACT_STATUS_INVALID', '合同状态不正确');
      patch.status = body.status;
    }
    if (body.fulfilment_status !== undefined) {
      if (!FULFILMENT.includes(body.fulfilment_status)) throw fail(400, 'CONTRACT_FULFILMENT_INVALID', '履约状态不正确');
      patch.fulfilment_status = body.fulfilment_status;
    }
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    for (const field of ['start_date', 'end_date', 'signed_on']) {
      if (body[field] === undefined) continue;
      const value = String(body[field] ?? '').trim();
      if (value && !datePattern.test(value)) throw fail(400, 'CONTRACT_DATE_INVALID', '日期格式应为 YYYY-MM-DD');
      patch[field] = value;
    }
    const start = patch.start_date ?? row.start_date ?? '';
    const end = patch.end_date ?? row.end_date ?? '';
    if (start && end && start > end) throw fail(400, 'CONTRACT_DATE_RANGE', '结束日期不能早于开始日期');
    if (body.signee !== undefined) patch.signee = String(body.signee ?? '').trim();
    if (body.is_signed !== undefined) patch.is_signed = Boolean(body.is_signed);
    const result = updateContract(id, patch, { id: req.person.id, name: req.person.name });
    if (!result) throw fail(404, 'CONTRACT_NOT_FOUND', '合同不存在');
    res.json({ data: { ...result, ...getContract(id) } });
  }));
}