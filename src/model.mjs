import { getDb } from './store.mjs';

/**
 * 模型层（OneModel / OneID）：业务过程、实体、指标挂载。
 *
 * 业务的躯干是「模型」：先有业务过程（谁在什么时候干了什么、产生什么事实），
 * 才谈得上建在事实上的度量和指标；资产清单只是索引，接口市场只是出口，都不是中台本身。
 *
 * 这里不建新表：业务过程、事实、维度、事件全部从现存的表和事件类型现查，
 * 查不到就标「无数据」，不画假过程。
 */

function metricRows() {
  return getDb().prepare('SELECT * FROM metrics').all();
}

function depsOf(metric) {
  try {
    return JSON.parse(metric.depends_on_json);
  } catch {
    return [];
  }
}

const PROCESSES = [
  {
    key: 'work_created',
    name: '工作创建',
    fact_table: 'workspaces',
    fact_label: '工作',
    measures: [{ name: '新建工作数', formula: 'count(workspaces)' }],
    dimensions: ['人（person_id）', '可见范围（visibility）', '时间（created_at）'],
    source_events: [],
    note: '工作由 API 直接创建，没有单独的创建事件；事实以 workspaces 行为准',
    entity_types: ['Work'],
    metricsKeys: [],
    eventTypes: [],
    idColumn: 'id',
    labelColumn: 'title',
    routeFor: (row) => `/work/${encodeURIComponent(row.id)}`,
    timeColumn: 'created_at',
  },
  {
    key: 'artifact_registered',
    name: '产物登记',
    fact_table: 'workspace_artifacts',
    fact_label: '产物',
    measures: [{ name: '产物数', formula: 'count(workspace_artifacts)' }, { name: '版本数', formula: 'count(workspace_artifact_versions)' }],
    dimensions: ['工作（workspace_id）', '产出人（created_by）', '类型（kind）', '时间（created_at）'],
    source_events: ['artifact.registered'],
    note: '产物必须记产出人：created_by 由写入口从会话身份带下来',
    entity_types: ['Artifact', 'Work'],
    metricsKeys: [],
    eventTypes: ['artifact.registered'],
    idColumn: 'id',
    labelColumn: 'name',
    routeFor: (row) => `/work/${encodeURIComponent(row.workspace_id)}?tab=artifacts`,
    timeColumn: 'created_at',
  },
  {
    key: 'delivery_submitted',
    name: '交付提交',
    fact_table: 'workspace_deliveries',
    fact_label: '交付',
    measures: [{ name: '交付数', formula: 'count(workspace_deliveries)' }],
    dimensions: ['工作（workspace_id）', '人（person_id）', '可见范围（visibility）', '时间（created_at）'],
    source_events: ['delivery.submitted'],
    note: '一次提交对应一条交付，产物清单快照写在 artifact_manifest_json',
    entity_types: ['Work', 'Artifact'],
    metricsKeys: [],
    eventTypes: ['delivery.submitted'],
    idColumn: 'id',
    labelColumn: 'result_id',
    routeFor: (row) => `/deliveries/${encodeURIComponent(row.result_id)}`,
    timeColumn: 'created_at',
  },
  {
    key: 'delivery_decided',
    name: '验收裁决',
    fact_table: 'result_decision_history',
    fact_label: '裁决',
    measures: [{ name: '裁决数', formula: 'count(result_decision_history)' }],
    dimensions: ['结果（result_id）', '裁决人（decided_by）', '结论（decision）', '时间（decided_at）'],
    source_events: ['delivery.accepted', 'delivery.rejected', 'delivery.pending'],
    note: '接收 / 打回 / 待定都以裁决事件落账，指标按此算通过率',
    entity_types: ['Delivery', 'Work'],
    metricsKeys: ['handoff_accept_rate'],
    eventTypes: ['delivery.accepted', 'delivery.rejected', 'delivery.pending'],
    idColumn: 'id',
    labelColumn: 'result_id',
    routeFor: (row) => `/deliveries/${encodeURIComponent(row.result_id)}`,
    timeColumn: 'decided_at',
  },
  {
    key: 'contract_signed',
    name: '合同签署',
    fact_table: 'contracts',
    fact_label: '合同',
    measures: [{ name: '合同数', formula: 'count(contracts)' }, { name: '已签数', formula: "count(contracts where is_signed = 1)" }],
    dimensions: ['客户（party_id）', '状态（status）', '时间（signed_on / created_at）'],
    source_events: ['contract.updated'],
    note: '签署状态与条款哈希都在 contracts；改动逐字段落事件',
    entity_types: ['Contract', 'Party'],
    metricsKeys: ['contracts_total', 'contracts_pending_sign'],
    eventTypes: ['contract.updated'],
    idColumn: 'id',
    labelColumn: 'title',
    routeFor: (row) => `/collab/contracts/${encodeURIComponent(row.id)}`,
    timeColumn: 'created_at',
  },
  {
    key: 'member_joined',
    name: '成员加入',
    fact_table: 'workspace_members',
    fact_label: '成员',
    measures: [{ name: '成员数', formula: 'count(workspace_members)' }],
    dimensions: ['工作（workspace_id）', '人（person_id）', '角色（role）', '时间（added_at）'],
    source_events: ['member.added'],
    note: 'owner 在建工作时自动入册，其余由 owner 手动加人',
    entity_types: ['Person', 'Work'],
    metricsKeys: [],
    eventTypes: ['member.added'],
    idColumn: 'person_id',
    labelColumn: 'person_id',
    routeFor: (row) => `/work/${encodeURIComponent(row.workspace_id)}?tab=assignments`,
    timeColumn: 'added_at',
  },
  {
    key: 'assignment_dispatched',
    name: '分工派发',
    fact_table: 'assignments',
    fact_label: '分工项',
    measures: [{ name: '分工项数', formula: 'count(assignments)' }, { name: '未完成数', formula: "count(assignments where status in ('open','working','submitted'))" }],
    dimensions: ['工作（workspace_id）', '负责人（assignee_id）', '状态（status）', '时间（created_at）'],
    source_events: ['assignment.created', 'assignment.assigned', 'assignment.submitted'],
    note: '分工项是「谁要交什么」，状态只能人工推进到 working，submitted 由交接产生',
    entity_types: ['Assignment', 'Person', 'Work'],
    metricsKeys: ['assignments_open'],
    eventTypes: ['assignment.created', 'assignment.assigned', 'assignment.submitted'],
    idColumn: 'id',
    labelColumn: 'title',
    routeFor: (row) => `/work/${encodeURIComponent(row.workspace_id)}?tab=assignments`,
    timeColumn: 'created_at',
  },
  {
    key: 'handoff',
    name: '交接',
    fact_table: 'handoffs',
    fact_label: '交接单',
    measures: [{ name: '交接张数', formula: 'count(handoffs)' }, { name: '待接收数', formula: "count(handoffs where status = 'pending')" }],
    dimensions: ['工作（workspace_id）', '交出人（from_person）', '接收人（to_person）', '状态（status）', '时间（created_at）'],
    source_events: ['handoff.created', 'handoff.accepted', 'handoff.rejected'],
    note: '一次交接 = 一版产物从一个人到另一个人，接收/打回都要写理由与拍板人',
    entity_types: ['Handoff', 'Artifact', 'Person'],
    metricsKeys: ['handoff_accept_rate', 'handoff_decision_hours', 'handoffs_pending'],
    eventTypes: ['handoff.created', 'handoff.accepted', 'handoff.rejected'],
    idColumn: 'id',
    labelColumn: 'id',
    routeFor: (row) => `/handoffs/${encodeURIComponent(row.id)}`,
    timeColumn: 'created_at',
  },
  {
    key: 'metric_query',
    name: '指标取数',
    fact_table: 'metric_calls',
    fact_label: '取数',
    measures: [{ name: '取数次数', formula: 'count(metric_calls)' }],
    dimensions: ['指标（metric_id）', '调用人（person_id）', '来源（source）', '时间（called_at）'],
    source_events: ['metric.queried'],
    note: '这是「供给」被使用的过程：数字只有一个出口，每一次取数都留痕',
    entity_types: ['Metric', 'Person'],
    metricsKeys: [],
    eventTypes: ['metric.queried'],
    idColumn: 'id',
    labelColumn: 'metric_id',
    routeFor: (row) => `/data/${encodeURIComponent(row.metric_id)}`,
    timeColumn: 'called_at',
  },
];

function eventStats(eventTypes) {
  if (!eventTypes || eventTypes.length === 0) return { count: 0, last_at: '', items: [] };
  const placeholders = eventTypes.map(() => '?').join(', ');
  const rows = getDb().prepare(
    `SELECT seq, event_type, workspace_id, created_at FROM workspace_events WHERE event_type IN (${placeholders}) ORDER BY seq DESC LIMIT 5`,
  ).all(...eventTypes);
  const stat = getDb().prepare(
    `SELECT COUNT(*) AS c, MAX(created_at) AS last_at FROM workspace_events WHERE event_type IN (${placeholders})`,
  ).get(...eventTypes);
  return {
    count: Number(stat?.c ?? 0),
    last_at: stat?.last_at ?? '',
    items: rows.map((row) => ({
      seq: row.seq,
      event_type: row.event_type,
      at: row.created_at,
      to: row.workspace_id ? `/work/${encodeURIComponent(row.workspace_id)}?tab=events` : '/audit',
    })),
  };
}

export function listProcesses() {
  const metrics = metricRows();
  return {
    items: PROCESSES.map((process) => {
      const rows = (() => {
        try {
          return Number(getDb().prepare(`SELECT COUNT(*) AS c FROM "${process.fact_table}"`).get()?.c ?? 0);
        } catch {
          return 0;
        }
      })();
      const events = eventStats(process.eventTypes);
      const metricsList = metrics.filter((metric) => process.metricsKeys.includes(metric.id));
      let lastFact = '';
      try {
        lastFact = getDb().prepare(`SELECT MAX("${process.timeColumn}") AS at FROM "${process.fact_table}"`).get()?.at ?? '';
      } catch {
        lastFact = '';
      }
      return {
        key: process.key,
        name: process.name,
        fact_table: process.fact_table,
        fact_label: process.fact_label,
        fact_rows: rows,
        measures: process.measures,
        dimensions: process.dimensions,
        source_events: process.source_events,
        event_count: events.count,
        last_event_at: events.last_at,
        last_fact_at: lastFact,
        metrics: metricsList.map((metric) => ({ id: metric.id, name: metric.name, unit: metric.unit })),
        has_data: rows > 0 || events.count > 0,
        note: process.note,
        drill_to: `/data/process/${encodeURIComponent(process.key)}`,
      };
    }),
  };
}

export function processDetail(key) {
  const process = PROCESSES.find((row) => row.key === key);
  if (!process) {
    const error = new Error(`没有这个业务过程：${key}`);
    error.status = 404;
    error.code = 'PROCESS_NOT_FOUND';
    error.body = { error: { code: 'PROCESS_NOT_FOUND', message: error.message } };
    throw error;
  }
  const columns = getDb().prepare(`PRAGMA table_info("${process.fact_table}")`).all()
    .map((column) => ({ name: column.name, type: column.type, pk: Boolean(column.pk) }));
  const rows = getDb().prepare(`SELECT * FROM "${process.fact_table}" ORDER BY "${process.timeColumn}" DESC LIMIT 5`).all();
  const events = eventStats(process.eventTypes);
  const metrics = metricRows().filter((metric) => process.metricsKeys.includes(metric.id)).map((metric) => ({
    id: metric.id,
    name: metric.name,
    definition: metric.definition,
    unit: metric.unit,
    drill_to: `/data/${encodeURIComponent(metric.id)}`,
  }));
  const total = (() => {
    try {
      return Number(getDb().prepare(`SELECT COUNT(*) AS c FROM "${process.fact_table}"`).get()?.c ?? 0);
    } catch {
      return 0;
    }
  })();
  return {
    process: {
      key: process.key,
      name: process.name,
      fact_table: process.fact_table,
      fact_label: process.fact_label,
      fact_rows: total,
      measures: process.measures,
      dimensions: process.dimensions,
      source_events: process.source_events,
      note: process.note,
      has_data: total > 0 || events.count > 0,
      metric_count: metrics.length,
    },
    fields: columns,
    facts: rows.map((row) => ({
      id: row[process.idColumn],
      label: String(row[process.labelColumn] ?? row[process.idColumn]),
      at: row[process.timeColumn] ?? '',
      to: process.routeFor(row),
    })),
    events: events.items,
    event_count: events.count,
    last_event_at: events.last_at,
    metrics,
    entity_types: process.entity_types,
  };
}

/** OneID：同一个东西在系统里只有一份 ID。 */
export function listEntities() {
  const metrics = metricRows();
  const metricsUsing = (type) => metrics.filter((metric) => depsOf(metric).includes(type))
    .map((metric) => ({ id: metric.id, name: metric.name }));

  const people = getDb().prepare('SELECT id, name FROM people ORDER BY id').all();
  const parties = getDb().prepare('SELECT id, name, party_type, disabled FROM parties ORDER BY created_at').all();
  const contracts = getDb().prepare('SELECT id, title, party_id FROM contracts ORDER BY created_at').all();
  const artifacts = getDb().prepare('SELECT id, name, workspace_id, created_by FROM workspace_artifacts ORDER BY created_at LIMIT 20').all();
  const workspaces = getDb().prepare('SELECT id, title, person_id FROM workspaces ORDER BY created_at LIMIT 20').all();

  const dupParties = getDb().prepare('SELECT name, COUNT(*) AS c FROM parties GROUP BY name HAVING c > 1').all();

  return {
    dedup: {
      party_duplicate_names: dupParties.length,
      note: dupParties.length === 0
        ? '客户没有重名记录：一个客户在 parties 里只有一行'
        : `有 ${dupParties.length} 组重名客户，需要人工合并`,
    },
    items: [
      {
        type: 'Person',
        label: '人',
        source_table: 'people',
        count: people.length,
        metrics: metricsUsing('Person'),
        samples: people.map((row) => ({ id: row.id, label: row.name, to: '/identity' })),
      },
      {
        type: 'Party',
        label: '客户 / 供应商',
        source_table: 'parties',
        count: parties.length,
        metrics: metricsUsing('Party'),
        samples: parties.map((row) => ({
          id: row.id,
          label: `${row.name}${row.disabled ? '（停用）' : ''}`,
          to: `/collab/parties/${encodeURIComponent(row.id)}`,
        })),
      },
      {
        type: 'Contract',
        label: '合同',
        source_table: 'contracts',
        count: contracts.length,
        metrics: metricsUsing('Contract'),
        samples: contracts.map((row) => ({ id: row.id, label: row.title, to: `/collab/contracts/${encodeURIComponent(row.id)}` })),
      },
      {
        type: 'Artifact',
        label: '产物',
        source_table: 'workspace_artifacts',
        count: Number(getDb().prepare('SELECT COUNT(*) AS c FROM workspace_artifacts').get()?.c ?? 0),
        metrics: metricsUsing('Artifact'),
        samples: artifacts.map((row) => ({
          id: row.id,
          label: row.name,
          to: `/work/${encodeURIComponent(row.workspace_id)}?tab=artifacts`,
        })),
      },
      {
        type: 'Work',
        label: '工作',
        source_table: 'workspaces',
        count: Number(getDb().prepare('SELECT COUNT(*) AS c FROM workspaces').get()?.c ?? 0),
        metrics: metricsUsing('Work'),
        samples: workspaces.map((row) => ({ id: row.id, label: row.title, to: `/work/${encodeURIComponent(row.id)}` })),
      },
      {
        type: 'Handoff',
        label: '交接单',
        source_table: 'handoffs',
        count: Number(getDb().prepare('SELECT COUNT(*) AS c FROM handoffs').get()?.c ?? 0),
        metrics: metricsUsing('Handoff'),
        samples: getDb().prepare('SELECT id, from_person, to_person FROM handoffs ORDER BY created_at DESC LIMIT 10').all()
          .map((row) => ({ id: row.id, label: `${row.from_person} → ${row.to_person}`, to: `/handoffs/${encodeURIComponent(row.id)}` })),
      },
    ],
  };
}