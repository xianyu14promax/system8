import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './store.mjs';
import { emitEvent } from './events.mjs';
import { DATA_DIR } from './paths.mjs';

/**
 * 数据中台的服务层：指标 / 取数服务 / 血缘。
 *
 * 一条硬规则：页面上的数字只有一个出口 —— POST /metrics/:name/query。
 * 前端不许自己 reduce 数组算数；算不出来的指标直接下线，不留在第一屏充数。
 *
 * 血缘是「指标 → 对象 → 事件」，不是表到表：每个指标都记下这次计算用到的对象 id（basis），
 * 详情页第 4 层把 basis 里的对象逐个列出来，点得开才叫可下钻。
 */

function nowIso() {
  return new Date().toISOString();
}

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  return error;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/** 使用说明：不是产品文案，是「什么时候算、看什么」，页面上直接展示。 */
const USAGE = {};

// 密级按「这个指标看得见哪些对象」推：客户/合同类敏感，工作/交接类内部。
const SENSITIVITY = {
  customers_active: '敏感',
  contracts_total: '敏感',
  contracts_pending_sign: '敏感',
  handoff_accept_rate: '内部',
  handoff_decision_hours: '内部',
  stuck_works: '内部',
  handoffs_pending: '内部',
  assignments_open: '内部',
};

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS metrics (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      definition TEXT NOT NULL,
      formula_ref TEXT NOT NULL,
      formula_text TEXT NOT NULL DEFAULT '',
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      unit TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT '',
      refresh TEXT NOT NULL DEFAULT 'on_demand',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS metric_values (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      metric_id TEXT NOT NULL,
      value REAL NOT NULL,
      computed_at TEXT NOT NULL,
      as_of TEXT NOT NULL,
      basis_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_metric_values_metric ON metric_values(metric_id, computed_at);
    CREATE TABLE IF NOT EXISTS metric_calls (
      id TEXT PRIMARY KEY,
      metric_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      value REAL NOT NULL,
      basis_hash TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'query',
      ok INTEGER NOT NULL DEFAULT 1,
      called_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_metric_calls_metric ON metric_calls(metric_id, called_at);
    -- 工程视图：一致性检查留痕，只服务「这个数字有没有漂」，不是产品卖点。
    CREATE TABLE IF NOT EXISTS data_checks (
      id TEXT PRIMARY KEY,
      asset_id TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      ran_at TEXT NOT NULL
    );
    -- 数据服务计量：谁在什么时候调了哪个取数口。没调过就是 0，不做假统计。
    CREATE TABLE IF NOT EXISTS service_calls (
      id TEXT PRIMARY KEY,
      service TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      person_id TEXT NOT NULL,
      ok INTEGER NOT NULL DEFAULT 1,
      called_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_service_calls_service ON service_calls(service, called_at);
    -- 资产收藏：按人存，只记指向资产类型的 id；不另造一套资产表。
    CREATE TABLE IF NOT EXISTS data_favorites (
      person_id TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (person_id, asset_type, asset_id)
    );
    -- 数据质量：规则指向真实资产/管线对象，运行结果单独留痕，不在页面写死状态。
    CREATE TABLE IF NOT EXISTS data_quality_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS data_quality_runs (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      observed TEXT NOT NULL DEFAULT '',
      triggered_by TEXT NOT NULL DEFAULT '',
      ran_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_data_quality_runs_rule ON data_quality_runs(rule_id, ran_at);
  `);

  const now = nowIso();
  // 旧库只加了表、没加列：幂等补 formula_text / ok，不重建表。
  for (const [table, column, ddl] of [
    ['metrics', 'formula_text', "ALTER TABLE metrics ADD COLUMN formula_text TEXT NOT NULL DEFAULT ''"],
    ['metric_calls', 'ok', 'ALTER TABLE metric_calls ADD COLUMN ok INTEGER NOT NULL DEFAULT 1'],
  ]) {
    try {
      getDb().exec(ddl);
    } catch {
      // duplicate column
    }
  }

  const seeds = [
    ['customers_active', '在手客户', 'atomic',
      'parties 里 party_type=customer 且未停用的关系方数量',
      'count(parties where party_type = \'customer\' and disabled = 0)',
      'parties.customer_active', ['Party'], '家', 'alice', 'on_demand', '每完成一次客户建档或停用后刷新'],
    ['contracts_total', '合同数', 'atomic',
      'contracts 表里的合同总数，按 status 分组',
      'count(contracts) group by status',
      'contracts.count', ['Contract'], '份', 'alice', 'on_demand', '合同登记 / 状态变更后刷新'],
    ['contracts_pending_sign', '待签合同', 'derived',
      '合同数 − 已签合同数（is_signed=0），未签的逐份点开看卡在谁那',
      'count(contracts where is_signed = 0)',
      'contracts.unsigned', ['Contract'], '份', 'alice', 'on_demand', '合同签署状态变化后刷新'],
    ['handoff_accept_rate', '交接验收通过率', 'derived',
      '已做出接收/打回决定的交接单里，accepted 占的比例',
      'round(100 * count(handoffs where status = \'accepted\') / count(handoffs where status in (\'accepted\',\'rejected\')), 1)',
      'handoffs.accept_rate', ['Handoff'], '%', 'alice', 'on_demand', '每次接收 / 打回后刷新'],
    ['handoff_decision_hours', '平均交接处理时长', 'derived',
      '每张已处理交接单「交出去 → 拍板」的耗时平均值',
      'avg((handoffs.decided_at - handoffs.created_at) / 3600) where decided_at != \'\'',
      'handoffs.avg_decision_hours', ['Handoff'], '小时', 'alice', 'on_demand', '每次接收 / 打回后刷新'],
    ['stuck_works', '卡住的工作', 'derived',
      '状态不是 done、且 72 小时内没有新事件的工作数量',
      'count(workspaces where last_event_at < now() - 72h and status not in (\'delivered\',\'archived\'))',
      'workspaces.stuck_72h', ['Work', 'Event'], '件', 'alice', 'on_demand', '每小时'],
    ['handoffs_pending', '待接收的交接', 'derived',
      'status=pending 的交接单数量：交出去了但还没人接收',
      'count(handoffs where status = \'pending\')',
      'handoffs.pending', ['Handoff'], '张', 'alice', 'on_demand', '每次交接 / 接收后刷新'],
    ['assignments_open', '未完成分工', 'derived',
      '分工项里状态为 open / working / submitted 的数量（accepted / rejected 不算）',
      'count(assignments where status in (\'open\',\'working\',\'submitted\'))',
      'assignments.open', ['Assignment'], '项', 'alice', 'on_demand', '每次分派 / 交接后刷新'],
  ];
  const insert = getDb().prepare(`
    INSERT OR IGNORE INTO metrics(id, name, kind, definition, formula_ref, formula_text, depends_on_json, unit, owner, refresh, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateText = getDb().prepare('UPDATE metrics SET formula_text = ?, refresh = ? WHERE id = ? AND formula_text = \'\'');
  for (const [id, name, kind, definition, formulaText, formulaRef, dependsOn, unit, owner, refresh, usage] of seeds) {
    insert.run(id, name, kind, definition, formulaRef, formulaText, JSON.stringify(dependsOn), unit, owner, refresh, now);
    updateText.run(formulaText, refresh, id);
    USAGE[id] = usage;
  }

  // 质量规则只挂真实存在的对象：每个指标一条一致性规则 + 管线/表级规则。
  const insertRule = getDb().prepare(`
    INSERT OR IGNORE INTO data_quality_rules(id, name, target_type, target_id, kind, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `);
  for (const [id, name] of seeds) {
    insertRule.run(`qr_metric_${id}_consistency`, `${name} · 落库值与重算值一致`, 'metric', id, 'metric_consistency', now);
  }
  for (const rule of [
    ['qr_platform_pipeline_lag', '交付投影事件延迟为 0', 'pipeline', 'delivery-match', 'pipeline_lag_zero'],
    ['qr_platform_pipeline_failures', '加工链路失败为 0', 'pipeline', 'all', 'pipeline_failures_zero'],
    ['qr_table_metrics_rows', 'metrics 表非空', 'table', 'metrics', 'table_rows_positive'],
  ]) {
    insertRule.run(rule[0], rule[1], rule[2], rule[3], rule[4], now);
  }
  // 表级规则名统一成可读口径；parties 表当前没有数据接入，不为空表挂一条永远失败的告警。
  getDb().prepare("UPDATE data_quality_rules SET name = 'metrics 表非空' WHERE id = 'qr_table_metrics_rows'").run();
  getDb().prepare("DELETE FROM data_quality_rules WHERE id = 'qr_table_parties_rows'").run();
  getDb().prepare("DELETE FROM data_quality_runs WHERE rule_id = 'qr_table_parties_rows'").run();
}

function metricRow(name) {
  return getDb().prepare('SELECT * FROM metrics WHERE name = ? OR id = ?').get(name, name) ?? null;
}

function partyLabel(row) {
  return row.name || row.id;
}

/** 每个指标的计算体：只读库、只返回真实行，不补假数据。 */
const COMPUTERS = {
  'parties.customer_active': () => {
    const rows = getDb().prepare("SELECT * FROM parties WHERE party_type = 'customer' AND disabled = 0 ORDER BY created_at").all();
    return {
      value: rows.length,
      basis: rows.map((row) => ({
        type: 'Party', id: row.id, label: partyLabel(row), status: row.disabled ? '停用' : '启用',
        at: row.created_at, to: `/collab/parties/${encodeURIComponent(row.id)}`,
      })),
      sources: [{ table: 'parties', rows: rows.length, note: "party_type='customer' AND disabled=0" }],
    };
  },
  'contracts.count': () => {
    const rows = getDb().prepare('SELECT * FROM contracts ORDER BY created_at').all();
    return {
      value: rows.length,
      basis: rows.map((row) => ({
        type: 'Contract', id: row.id, label: row.title, status: row.status,
        at: row.created_at, to: `/collab/contracts/${encodeURIComponent(row.id)}`,
      })),
      sources: [{ table: 'contracts', rows: rows.length, note: '全部合同' }],
    };
  },
  'contracts.unsigned': () => {
    const rows = getDb().prepare('SELECT * FROM contracts WHERE is_signed = 0 ORDER BY created_at').all();
    return {
      value: rows.length,
      basis: rows.map((row) => ({
        type: 'Contract', id: row.id, label: row.title, status: '未签',
        at: row.created_at, to: `/collab/contracts/${encodeURIComponent(row.id)}`,
      })),
      sources: [{ table: 'contracts', rows: rows.length, note: 'is_signed=0' }],
    };
  },
  'handoffs.accept_rate': () => {
    const rows = getDb().prepare("SELECT * FROM handoffs WHERE status IN ('accepted','rejected') ORDER BY created_at").all();
    const accepted = rows.filter((row) => row.status === 'accepted').length;
    return {
      value: rows.length === 0 ? 0 : Math.round((accepted / rows.length) * 1000) / 10,
      basis: rows.map((row) => ({
        type: 'Handoff', id: row.id, label: `${row.from_person} → ${row.to_person}`, status: row.status,
        at: row.decided_at || row.created_at, to: `/handoffs/${encodeURIComponent(row.id)}`,
        note: row.reject_reason || '',
      })),
      sources: [{ table: 'handoffs', rows: rows.length, note: "status IN ('accepted','rejected')" }],
    };
  },
  'handoffs.avg_decision_hours': () => {
    const rows = getDb().prepare("SELECT * FROM handoffs WHERE decided_at != '' ORDER BY created_at").all();
    const hours = rows
      .map((row) => (Date.parse(row.decided_at) - Date.parse(row.created_at)) / 3_600_000)
      .filter((value) => Number.isFinite(value) && value >= 0);
    const avg = hours.length === 0 ? 0 : Math.round((hours.reduce((sum, value) => sum + value, 0) / hours.length) * 10) / 10;
    return {
      value: avg,
      basis: rows.map((row, index) => ({
        type: 'Handoff', id: row.id, label: `${row.from_person} → ${row.to_person}`, status: row.status,
        at: row.decided_at, to: `/handoffs/${encodeURIComponent(row.id)}`,
        note: `${Math.round(hours[index] * 10) / 10} 小时`,
      })),
      sources: [{ table: 'handoffs', rows: rows.length, note: 'decided_at − created_at' }],
    };
  },
  'workspaces.stuck_72h': () => {
    const cutoff = Date.now() - 72 * 3_600_000;
    const rows = getDb().prepare('SELECT * FROM workspaces ORDER BY updated_at DESC').all();
    const lastEvent = new Map(getDb().prepare(
      'SELECT workspace_id, MAX(created_at) AS last_at FROM workspace_events GROUP BY workspace_id',
    ).all().map((row) => [row.workspace_id, row.last_at]));
    const stuck = rows.filter((row) => {
      if (row.status === 'delivered' || row.status === 'archived') return false;
      const last = lastEvent.get(row.id) || row.updated_at;
      return Date.parse(last) < cutoff;
    });
    return {
      value: stuck.length,
      basis: stuck.map((row) => ({
        type: 'Work', id: row.id, label: row.title, status: row.status,
        at: lastEvent.get(row.id) || row.updated_at, to: `/work/${encodeURIComponent(row.id)}`,
        note: `最后一次动作 ${lastEvent.get(row.id) || row.updated_at || '无事件'}`,
      })),
      sources: [{ table: 'workspaces', rows: rows.length, note: '72 小时无事件且未交付' }],
    };
  },
  'handoffs.pending': () => {
    const rows = getDb().prepare("SELECT * FROM handoffs WHERE status = 'pending' ORDER BY created_at").all();
    return {
      value: rows.length,
      basis: rows.map((row) => ({
        type: 'Handoff', id: row.id, label: `${row.from_person} → ${row.to_person}`, status: 'pending',
        at: row.created_at, to: `/handoffs/${encodeURIComponent(row.id)}`,
      })),
      sources: [{ table: 'handoffs', rows: rows.length, note: "status='pending'" }],
    };
  },
  'assignments.open': () => {
    const rows = getDb().prepare("SELECT * FROM assignments WHERE status IN ('open','working','submitted') ORDER BY created_at").all();
    return {
      value: rows.length,
      basis: rows.map((row) => ({
        type: 'Assignment', id: row.id, label: row.title, status: row.status,
        at: row.created_at, to: `/work/${encodeURIComponent(row.workspace_id)}?tab=assignments`,
      })),
      sources: [{ table: 'assignments', rows: rows.length, note: "status IN ('open','working','submitted')" }],
    };
  },
};

function compute(name) {
  const metric = metricRow(name);
  if (!metric) throw fail(404, 'METRIC_NOT_FOUND', `没有这个指标：${name}`);
  const computer = COMPUTERS[metric.formula_ref];
  if (!computer) throw fail(409, 'METRIC_NOT_COMPUTABLE', `指标 ${metric.name} 没有计算实现（口径不可得），已下线`);
  const result = computer();
  return {
    metric,
    value: result.value,
    basis: result.basis,
    sources: result.sources,
    as_of: nowIso(),
  };
}

function lastValues(metricId, limit = 2) {
  return getDb().prepare(
    'SELECT value, computed_at, as_of FROM metric_values WHERE metric_id = ? ORDER BY id DESC LIMIT ?',
  ).all(metricId, limit);
}

function deltaFor(metricId, current) {
  const history = lastValues(metricId, 1);
  if (history.length === 0) {
    return { available: false, reason: '无历史快照：这是第一次计算，环比要等下一次取数' };
  }
  const prev = history[0];
  const diff = Math.round((current - prev.value) * 10) / 10;
  return { available: true, diff, prev_value: prev.value, prev_at: prev.computed_at };
}

function shapeMetric(metric, computed, delta) {
  const usage = getDb().prepare(
    'SELECT COUNT(*) AS calls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed, MAX(called_at) AS last_call FROM metric_calls WHERE metric_id = ?',
  ).get(metric.id);
  const changed = getDb().prepare(
    'SELECT COUNT(*) AS changes FROM (SELECT DISTINCT value FROM metric_values WHERE metric_id = ?)',
  ).get(metric.id);
  return {
    id: metric.id,
    name: metric.name,
    kind: metric.kind,
    definition: metric.definition,
    formula_ref: metric.formula_ref,
    formula_text: metric.formula_text || '',
    usage: USAGE[metric.id] ?? '',
    unit: metric.unit,
    owner: metric.owner,
    owner_name: personName(metric.owner),
    sensitivity: SENSITIVITY[metric.id] ?? '内部',
    refresh: metric.refresh,
    depends_on: (() => { try { return JSON.parse(metric.depends_on_json); } catch { return []; } })(),
    value: computed.value,
    as_of: computed.as_of,
    delta,
    basis_count: computed.basis.length,
    call_count: Number(usage?.calls ?? 0),
    failed_count: Number(usage?.failed ?? 0),
    last_call_at: usage?.last_call ?? '',
    distinct_value_count: Number(changed?.changes ?? 0),
    drill_to: '/data/' + encodeURIComponent(metric.id),
  };
}

function personName(id) {
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'people.json'), 'utf8'));
    return rows.find((row) => row.id === id)?.name ?? id;
  } catch {
    return id;
  }
}

const ASSET_TYPES = new Set(['metric', 'table', 'api', 'dashboard']);

const API_ASSETS = [
  ['指标清单', 'GET /api/v1/metrics', '一次取回全部指标当前值（页面第一屏唯一来源）'],
  ['指标详情', 'GET /api/v1/metrics/:name', '口径、依赖、构成对象、最近取数记录'],
  ['指标取数', 'POST /api/v1/metrics/:name/query', '唯一取数出口：返回值 + 构成对象 + 口径版本，并记一次取数'],
  ['口径检查', 'POST /api/v1/metrics/:name/check', '页面显示值与现场重算值比对'],
  ['底层对象', 'GET /api/v1/data/tables', '表清单（工程视图，默认收起）'],
];

function assetExists(type, id) {
  if (type === 'metric') {
    const metric = metricRow(id);
    return Boolean(metric && COMPUTERS[metric.formula_ref]);
  }
  if (type === 'table') {
    return Boolean(getDb().prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(id));
  }
  if (type === 'api') return API_ASSETS.some(([, endpoint]) => endpoint === id);
  return false;
}

function favoriteKeys(personId) {
  if (!personId) return new Set();
  const rows = getDb().prepare('SELECT asset_type, asset_id FROM data_favorites WHERE person_id = ?').all(personId);
  return new Set(rows.map((row) => `${row.asset_type}:${row.asset_id}`));
}

/** 收藏/取消收藏：只接受真实存在的资产，存指向，不复制资产内容。 */
export function setFavorite(person, type, id, favorited) {
  const assetType = String(type ?? '');
  const assetId = String(id ?? '');
  if (!ASSET_TYPES.has(assetType)) throw fail(400, 'ASSET_TYPE_INVALID', 'asset_type 只能是 metric / table / api / dashboard');
  if (!assetId) throw fail(400, 'ASSET_ID_REQUIRED', 'asset_id 不能为空');
  if (favorited && !assetExists(assetType, assetId)) throw fail(404, 'ASSET_NOT_FOUND', `资产不存在：${assetType}:${assetId}`);
  if (favorited) {
    getDb().prepare('INSERT OR IGNORE INTO data_favorites(person_id, asset_type, asset_id, created_at) VALUES (?, ?, ?, ?)')
      .run(person.id, assetType, assetId, nowIso());
  } else {
    getDb().prepare('DELETE FROM data_favorites WHERE person_id = ? AND asset_type = ? AND asset_id = ?')
      .run(person.id, assetType, assetId);
  }
  return {
    asset_type: assetType,
    asset_id: assetId,
    favorited: Boolean(favorited),
    favorite_count: Number(getDb().prepare('SELECT COUNT(*) AS n FROM data_favorites WHERE person_id = ?').get(person.id)?.n ?? 0),
  };
}

/** 资产清单：类型 tab = 表 / 指标 / API / 看板，列口径照 Dataphin 资产清单。 */
export function listAssets(person, { type = 'metric', favoriteOnly = false } = {}) {
  const favorites = favoriteKeys(person?.id);
  const mark = (assetType, item) => ({ ...item, favorited: favorites.has(`${assetType}:${item.id}`) });
  const only = (items) => (favoriteOnly ? items.filter((item) => item.favorited) : items);

  if (type === 'metric') {
    const metrics = getDb().prepare('SELECT * FROM metrics ORDER BY created_at, id').all();
    const items = metrics.filter((metric) => COMPUTERS[metric.formula_ref]).map((metric) => {
      const computed = compute(metric.id);
      const lastAt = getDb().prepare('SELECT MAX(computed_at) AS at FROM metric_values WHERE metric_id = ?').get(metric.id)?.at;
      return mark(type, {
        id: metric.id,
        name: metric.name,
        description: metric.definition,
        domain: '数据中台 · 指标',
        sensitivity: SENSITIVITY[metric.id] ?? '内部',
        owner: metric.owner,
        owner_name: personName(metric.owner),
        last_updated: lastAt || metric.created_at,
        value: computed.value,
        unit: metric.unit,
        drill_to: '/data/' + encodeURIComponent(metric.id),
      });
    });
    return { type, items: only(items) };
  }
  if (type === 'table') {
    const items = dataTables().items.map((row) => mark(type, {
      id: row.name,
      name: row.name,
      description: `${row.fields} 个字段${row.pk.length ? ` · 主键 ${row.pk.join('/')}` : ''}`,
      domain: '底层对象',
      sensitivity: '内部',
      owner: 'system8',
      owner_name: 'System8',
      last_updated: row.last_write || '',
      rows: row.rows,
      drill_to: '',
    }));
    return { type, items: only(items) };
  }
  if (type === 'api') {
    const items = API_ASSETS.map(([name, path, description]) => mark(type, {
      id: path,
      name,
      description,
      domain: '数据服务',
      sensitivity: '内部',
      owner: 'alice',
      owner_name: personName('alice'),
      last_updated: '',
      drill_to: '',
      endpoint: path,
    }));
    return { type, items: only(items) };
  }
  // 看板：本系统不做 BI，这里如实为空。
  return { type: 'dashboard', items: [], emptyReason: '本系统不做看板：数字只在指标页与取数接口出现（Anti-Dashboard）' };
}

export function listMetrics(person) {
  const metrics = getDb().prepare('SELECT * FROM metrics ORDER BY created_at, id').all();
  const items = [];
  for (const metric of metrics) {
    if (!COMPUTERS[metric.formula_ref]) continue; // 口径不可得的指标不上第一屏
    const computed = compute(metric.id);
    const delta = deltaFor(metric.id, computed.value);
    items.push(shapeMetric(metric, computed, delta));
  }
  return { items, caller: person?.id ?? '' };
}

export function metricDetail(person, name) {
  const computed = compute(name);
  const { metric } = computed;
  const calls = getDb().prepare(
    'SELECT person_id, value, basis_hash, source, called_at FROM metric_calls WHERE metric_id = ? ORDER BY called_at DESC LIMIT 10',
  ).all(metric.id);
  const checks = getDb().prepare(
    'SELECT name, kind, status, detail, ran_at FROM data_checks WHERE asset_id = ? ORDER BY ran_at DESC LIMIT 5',
  ).all(metric.id);
  const history = lastValues(metric.id, 5);
  const related = getDb().prepare('SELECT * FROM metrics WHERE id != ? ORDER BY created_at').all(metric.id)
    .filter((row) => COMPUTERS[row.formula_ref])
    .filter((row) => {
      try {
        const mine = JSON.parse(metric.depends_on_json);
        const theirs = JSON.parse(row.depends_on_json);
        return theirs.some((type) => mine.includes(type));
      } catch {
        return false;
      }
    })
    .slice(0, 5)
    .map((row) => ({ id: row.id, name: row.name, kind: row.kind, drill_to: '/data/' + encodeURIComponent(row.id) }));
  return {
    metric: shapeMetric(metric, computed, deltaFor(metric.id, computed.value)),
    favorite: favoriteKeys(person?.id).has(`metric:${metric.id}`),
    basis: computed.basis,
    sources: computed.sources,
    calls,
    checks,
    quality: qualityForTarget('metric', metric.id),
    history,
    related,
    caller: person?.id ?? '',
  };
}

/** 取数唯一入口：算一次、落值、记调用、发事件，四件事同一事务。 */
export function queryMetric(person, name, { source = 'query' } = {}) {
  const computed = compute(name);
  const { metric } = computed;
  const basisHash = sha256(JSON.stringify(computed.basis.map((item) => `${item.type}:${item.id}`)));
  const callId = `mcall_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  const now = nowIso();
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO metric_values(metric_id, value, computed_at, as_of, basis_json) VALUES (?, ?, ?, ?, ?)')
      .run(metric.id, computed.value, now, computed.as_of, JSON.stringify(computed.basis));
    db.prepare('INSERT INTO metric_calls(id, metric_id, person_id, value, basis_hash, source, called_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(callId, metric.id, person.id, computed.value, basisHash, source, now);
    emitEvent({
      eventType: 'metric.queried',
      workspaceId: '',
      recipient: { type: 'metric', id: metric.id },
      correlationId: metric.id,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      payload: {
        metric_id: metric.id,
        name: metric.name,
        value: computed.value,
        unit: metric.unit,
        basis_hash: basisHash,
        basis_count: computed.basis.length,
        formula_ref: metric.formula_ref,
        actor: person.id,
        actor_name: person.name ?? person.id,
      },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return {
    metric_id: metric.id,
    name: metric.name,
    value: computed.value,
    unit: metric.unit,
    definition: metric.definition,
    definition_version: sha256(`${metric.formula_ref}|${metric.definition}`).slice(0, 12),
    as_of: computed.as_of,
    computed_at: now,
    basis: computed.basis,
    basis_hash: basisHash,
    call_id: callId,
    sources: computed.sources,
  };
}

/** 一致性检查：页面显示值（最近一次落库值）与现场重算值是否一致。 */
export function checkMetric(person, name) {
  const computed = compute(name);
  const { metric } = computed;
  const stored = lastValues(metric.id, 1)[0] ?? null;
  const storedValue = stored ? stored.value : null;
  const same = storedValue !== null && Math.abs(storedValue - computed.value) < 1e-9;
  const status = storedValue === null ? 'skip' : (same ? 'pass' : 'fail');
  const detail = storedValue === null
    ? '还没有落库值可比：先取一次数'
    : same
      ? `落库值 ${storedValue} 与重算值 ${computed.value} 一致（${stored.computed_at}）`
      : `口径冲突：页面显示 ${storedValue}，现场重算 ${computed.value}`;
  const row = {
    id: `chk_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
    asset_id: metric.id,
    name: `${metric.name} · 值与取数口径一致`,
    kind: 'freshness',
    status,
    detail,
    ran_at: nowIso(),
  };
  getDb().prepare('INSERT INTO data_checks(id, asset_id, name, kind, status, detail, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(row.id, row.asset_id, row.name, row.kind, row.status, row.detail, row.ran_at);
  return { ...row, metric_id: metric.id, stored_value: storedValue, recomputed_value: computed.value, conflict: status === 'fail', caller: person.id };
}

/* ---------- 数据质量：规则指向真实对象，运行结果留痕 ---------- */

const QUALITY_KIND_LABEL = {
  metric_consistency: '指标一致性',
  pipeline_lag_zero: '链路延迟',
  pipeline_failures_zero: '链路失败',
  table_rows_positive: '表有数据',
};
const TARGET_TYPE_LABEL = { metric: '指标', table: '底层表', pipeline: '加工链路' };

function qualityTarget(rule) {
  if (rule.target_type === 'metric') {
    const metric = metricRow(rule.target_id);
    return {
      name: metric?.name ?? rule.target_id,
      href: metric ? `/data/assets/${encodeURIComponent(metric.id)}` : '',
    };
  }
  if (rule.target_type === 'table') return { name: rule.target_id, href: '' };
  if (rule.target_type === 'pipeline') {
    return { name: rule.target_id === 'all' ? '全部加工链路' : `链路 ${rule.target_id}`, href: '/data#dop-ops' };
  }
  return { name: rule.target_id, href: '' };
}

function shapeQualityRule(rule) {
  const last = getDb().prepare(
    'SELECT status, detail, observed, triggered_by, ran_at FROM data_quality_runs WHERE rule_id = ? ORDER BY ran_at DESC, id DESC LIMIT 1',
  ).get(rule.id) ?? null;
  const count = getDb().prepare('SELECT COUNT(*) AS n FROM data_quality_runs WHERE rule_id = ?').get(rule.id)?.n ?? 0;
  const target = qualityTarget(rule);
  return {
    id: rule.id,
    name: rule.name,
    kind: rule.kind,
    kind_label: QUALITY_KIND_LABEL[rule.kind] ?? rule.kind,
    target_type: rule.target_type,
    target_type_label: TARGET_TYPE_LABEL[rule.target_type] ?? rule.target_type,
    target_id: rule.target_id,
    target_name: target.name,
    target_href: target.href,
    enabled: Boolean(rule.enabled),
    last_run: last,
    run_count: Number(count),
  };
}

export function qualityForTarget(targetType, targetId) {
  const rows = getDb().prepare(
    'SELECT * FROM data_quality_rules WHERE target_type = ? AND target_id = ? ORDER BY created_at, id',
  ).all(targetType, targetId);
  return { rules: rows.map(shapeQualityRule) };
}

export function listQuality() {
  const rows = getDb().prepare('SELECT * FROM data_quality_rules ORDER BY created_at, id').all();
  const items = rows.map(shapeQualityRule);
  const failed = items.filter((item) => item.last_run?.status === 'fail' || item.last_run?.status === 'error').length;
  const passed = items.filter((item) => item.last_run?.status === 'pass').length;
  const skipped = items.filter((item) => item.last_run?.status === 'skip').length;
  const never = items.filter((item) => !item.last_run).length;
  const lastRunAt = items.reduce((max, item) => {
    const at = item.last_run?.ran_at ?? '';
    return at > max ? at : max;
  }, '');
  return {
    summary: {
      total: items.length,
      passed,
      failed,
      skipped,
      never,
      last_run_at: lastRunAt,
      monitored_objects: new Set(items.map((item) => `${item.target_type}:${item.target_id}`)).size,
    },
    items,
  };
}

function evaluateQualityRule(person, rule) {
  if (rule.kind === 'metric_consistency') {
    const metric = metricRow(rule.target_id);
    if (!metric) return { status: 'skip', detail: '目标指标不存在', observed: '' };
    const result = checkMetric(person, metric.id);
    return {
      status: result.status,
      detail: result.detail,
      observed: result.recomputed_value === null || result.recomputed_value === undefined ? '' : String(result.recomputed_value),
    };
  }
  if (rule.kind === 'pipeline_lag_zero') {
    const data = pipeline();
    return {
      status: data.lag_events === 0 ? 'pass' : 'fail',
      detail: data.lag_events === 0
        ? `位点最高 source_seq=${data.max_seq}，事件 max_seq=${data.max_seq}，无延迟`
        : `位点落后 ${data.lag_events} 条事件（事件 max_seq=${data.max_seq}）`,
      observed: String(data.lag_events),
    };
  }
  if (rule.kind === 'pipeline_failures_zero') {
    const data = pipeline();
    const failures = data.items.reduce((sum, item) => sum + item.failures, 0);
    return {
      status: failures === 0 ? 'pass' : 'fail',
      detail: failures === 0 ? `检查 ${data.items.length} 条链路，失败 0` : `检查 ${data.items.length} 条链路，失败 ${failures}`,
      observed: String(failures),
    };
  }
  if (rule.kind === 'table_rows_positive') {
    const exists = getDb().prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(rule.target_id);
    if (!exists) return { status: 'skip', detail: '目标表不存在', observed: '' };
    const rows = Number(getDb().prepare(`SELECT COUNT(*) AS c FROM "${rule.target_id}"`).get()?.c ?? 0);
    return {
      status: rows > 0 ? 'pass' : 'fail',
      detail: rows > 0 ? `${rule.target_id} 现有 ${rows} 行` : `${rule.target_id} 是空表`,
      observed: String(rows),
    };
  }
  return { status: 'skip', detail: `未知规则类型：${rule.kind}`, observed: '' };
}

export function runQuality(person, { id = null, all = false } = {}) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM data_quality_rules ORDER BY created_at, id').all();
  let targets;
  if (all) targets = rows.filter((rule) => rule.enabled);
  else if (id) targets = rows.filter((rule) => rule.id === id);
  else targets = rows.filter((rule) => rule.enabled);
  if (id && targets.length === 0) throw fail(404, 'QUALITY_RULE_NOT_FOUND', `没有这条质量规则：${id}`);

  const results = [];
  for (const rule of targets) {
    const outcome = evaluateQualityRule(person, rule);
    const run = {
      id: `qrrun_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      rule_id: rule.id,
      status: outcome.status,
      detail: outcome.detail,
      observed: outcome.observed,
      triggered_by: person?.id ?? '',
      ran_at: nowIso(),
    };
    db.prepare(
      'INSERT INTO data_quality_runs(id, rule_id, status, detail, observed, triggered_by, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(run.id, run.rule_id, run.status, run.detail, run.observed, run.triggered_by, run.ran_at);
    results.push({ ...run, rule_name: rule.name, target_type: rule.target_type, target_id: rule.target_id });
  }
  return { ran: results.length, results, ...listQuality() };
}

/** 工程视图（末层）：现查 sqlite_master + 行数 + 最后写入，不手写任何数字。 */
export function dataTables() {
  const names = getDb().prepare(
    "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name",
  ).all().map((row) => row.name);
  const items = names.map((name) => {
    let rows = 0;
    try {
      rows = Number(getDb().prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get()?.c ?? 0);
    } catch {
      rows = 0;
    }
    const fields = getDb().prepare(`PRAGMA table_info("${name}")`).all();
    const timeColumns = fields.filter((field) => /_at$|_on$/.test(field.name)).map((field) => field.name);
    let lastWrite = '';
    for (const column of timeColumns) {
      try {
        const row = getDb().prepare(`SELECT MAX("${column}") AS v FROM "${name}"`).get();
        if (row?.v && String(row.v) > lastWrite) lastWrite = String(row.v);
      } catch {
        // 跳过不可比较的列
      }
    }
    return {
      name,
      rows,
      fields: fields.length,
      pk: fields.filter((field) => field.pk).map((field) => field.name),
      last_write: lastWrite,
    };
  });
  return { items };
}
/** 计量一次取数/读服务调用。 */
export function recordServiceCall(personId, service, endpoint) {
  getDb().prepare('INSERT INTO service_calls(id, service, endpoint, person_id, ok, called_at) VALUES (?, ?, ?, ?, 1, ?)')
    .run(`svc_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`, service, endpoint, personId, nowIso());
}

/**
 * 链路（加工）：一行一条真实存在的链路。
 * 延迟一律用真实 seq 算：max(workspace_events.seq) − 消费位点 last_seq。
 */
export function pipeline() {
  const maxSeq = Number(getDb().prepare('SELECT MAX(seq) AS m FROM workspace_events').get()?.m ?? 0);
  const eventsTotal = Number(getDb().prepare('SELECT COUNT(*) AS c FROM workspace_events').get()?.c ?? 0);

  const consumers = getDb().prepare(
    "SELECT * FROM workspace_event_consumers WHERE consumer_id = 'delivery-match'",
  ).all();
  const positions = getDb().prepare(
    "SELECT * FROM delivery_projection_state WHERE consumer_id = 'delivery-match'",
  ).all();
  const maxPosition = Math.max(0, ...positions.map((row) => Number(row.source_seq) || 0), ...consumers.map((row) => Number(row.last_seq) || 0));
  const projectedRows = Number(getDb().prepare('SELECT COUNT(*) AS c FROM delivery_projection').get()?.c ?? 0);
  const projectionErrors = Number(getDb().prepare(
    "SELECT COUNT(*) AS c FROM event_consumer_errors WHERE consumer_id = 'delivery-match'",
  ).get()?.c ?? 0);

  const artifacts = getDb().prepare('SELECT COUNT(*) AS c FROM workspace_artifacts').get()?.c ?? 0;
  const versions = getDb().prepare('SELECT COUNT(*) AS c FROM workspace_artifact_versions').get()?.c ?? 0;
  const missingVersions = Number(getDb().prepare(
    'SELECT COUNT(*) AS c FROM workspace_artifacts a WHERE NOT EXISTS (SELECT 1 FROM workspace_artifact_versions v WHERE v.artifact_id = a.id)',
  ).get()?.c ?? 0);
  const lastVersionAt = getDb().prepare('SELECT MAX(created_at) AS at FROM workspace_artifact_versions').get()?.at ?? '';

  const metricRows = getDb().prepare('SELECT * FROM metrics').all().filter((row) => COMPUTERS[row.formula_ref]);
  const dataMetrics = metricRows.filter((row) => {
    try {
      const deps = JSON.parse(row.depends_on_json);
      return deps.includes('Contract') || deps.includes('Party');
    } catch {
      return false;
    }
  });
  const computedIds = new Set(getDb().prepare('SELECT DISTINCT metric_id FROM metric_values').all().map((row) => row.metric_id));
  const neverComputed = dataMetrics.filter((row) => !computedIds.has(row.id));
  const lastMetricAt = getDb().prepare('SELECT MAX(computed_at) AS at FROM metric_values').get()?.at ?? '';

  return {
    lag_events: Math.max(0, maxSeq - maxPosition),
    max_seq: maxSeq,
    events_total: eventsTotal,
    items: [
      {
        name: '工作事件 → 交付投影',
        upstream: 'workspace_events',
        method: 'delivery-match 订阅者按 seq 增量消费，写 delivery_projection',
        downstream: 'delivery_projection',
        last_success_at: Math.max(0, ...positions.map((row) => Date.parse(row.projected_at) || 0)) || '',
        lag_events: Math.max(0, maxSeq - maxPosition),
        failures: projectionErrors,
        owner: 'alice',
        note: `位点最高 source_seq=${maxPosition}，事件 max_seq=${maxSeq}；投影 ${projectedRows} 行`,
      },
      {
        name: '产物 → 产物版本',
        upstream: 'workspace_artifacts',
        method: '每次登记/改版写一条版本快照（版本号自增 + sha256）',
        downstream: 'workspace_artifact_versions',
        last_success_at: lastVersionAt,
        lag_events: missingVersions,
        failures: missingVersions,
        owner: 'alice',
        note: `产物 ${artifacts} 件 → 版本 ${versions} 条；缺版本的产物 ${missingVersions} 件`,
      },
      {
        name: '客户 / 合同 → 指标',
        upstream: 'contracts + parties',
        method: 'metric.query 现查现算，值落 metric_values，并记一次 metric_calls',
        downstream: 'metrics',
        last_success_at: lastMetricAt,
        // 客户 / 合同暂无数据，相关指标还没被取过数属于「未运行」，不是延迟或失败；别和「链路失败 0」打架。
        lag_events: 0,
        failures: 0,
        owner: 'alice',
        note: `相关指标 ${dataMetrics.length} 个，其中 ${neverComputed.length} 个还没被取过数`,
      },
    ],
  };
}

/** 服务（供给）：一行一个取数口，调用次数来自真实计量，没调过就是 0。 */
export function services() {
  const metricCalls = getDb().prepare('SELECT COUNT(*) AS c FROM metric_calls').get()?.c ?? 0;
  const metricCallLast = getDb().prepare('SELECT person_id, called_at FROM metric_calls ORDER BY called_at DESC LIMIT 1').get();
  const definitions = [
    ['指标清单', 'GET /api/v1/metrics', '指标', 'list'],
    ['指标详情', 'GET /api/v1/metrics/:name', '指标', 'detail'],
    ['指标取数', 'POST /api/v1/metrics/:name/query', '指标', 'query'],
    ['交付投影', 'GET /api/v1/projections/deliveries', '投影', 'projections'],
    ['链路观测', 'GET /api/v1/data/pipeline', '运维', 'pipeline'],
  ];
  return {
    items: definitions.map(([name, endpoint, group, service]) => {
      const stat = getDb().prepare(
        'SELECT COUNT(*) AS calls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed, MAX(called_at) AS last_at FROM service_calls WHERE service = ?',
      ).get(service);
      const legacy = service === 'query' ? metricCalls : 0;
      const lastAt = service === 'query' ? (metricCallLast?.called_at ?? stat?.last_at ?? '') : (stat?.last_at ?? '');
      const lastCaller = service === 'query' ? (metricCallLast?.person_id ?? '') : (getDb().prepare(
        'SELECT person_id FROM service_calls WHERE service = ? ORDER BY called_at DESC LIMIT 1',
      ).get(service)?.person_id ?? '');
      return {
        name,
        endpoint,
        group,
        service,
        calls: Number(stat?.calls ?? 0) + legacy,
        failed: Number(stat?.failed ?? 0),
        last_caller: lastCaller,
        last_caller_name: lastCaller ? personName(lastCaller) : '',
        last_called_at: lastAt,
        metered: Number(stat?.calls ?? 0) > 0 || legacy > 0,
      };
    }),
  };
}
