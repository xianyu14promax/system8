import {
  addArtifact,
  addInput,
  addMessage,
  agentContextFor,
  artifactVersions,
  createWorkspace,
  deleteArtifact,
  getWorkspace,
  handoffFor,
  linkExecution,
  listWorkspaces,
  prepareWorkspace,
  removeInput,
  restoreArtifactVersion,
  revokeDelivery,
  requireOwnedWorkspace,
  setPlan,
  submitWorkspace,
  updateArtifact,
  updateWorkspace,
} from './workspaces.mjs';
import { visibleCapabilityVersion } from './capability-service.mjs';
import { getKnowledgeDoc } from './knowledge.mjs';
import { contextPreviewFor } from './context-builder.mjs';
import { getResult, getDb } from './store.mjs';
import {
  ackCommand,
  collaborationFor,
  dispatchCheck,
  dispatchRun,
  heartbeatAgent,
  inboxCommands,
  offerHandoff,
  pauseRun,
  registerAgent,
  reportRun,
  resendCommand,
  resumeRun,
  revokeAgent,
  submitVerification,
  updateAgent,
} from './collaboration.mjs';
import { ackConsumer, listEvents, eventStats } from './events.mjs';
import { getHermesLink, listHermesSessions, setHermesAutoSync, syncHermesSession } from './hermes-sync.mjs';
import { verificationStateFor } from './verification.mjs';
import {
  addMember,
  assignmentsForAssignee,
  createAssignment,
  createHandoff,
  createTeamMember,
  decideHandoff,
  getHandoff,
  listAssignments,
  listHandoffs,
  listMembers,
  removeMember,
  teamDirectory,
  updateAssignment,
} from './team.mjs';
import {
  createAutomationRule,
  deleteAutomationRule,
  listAutomationRules,
  listAutomationRuns,
  updateAutomationRule,
} from './automation.mjs';
import {
  decide,
  edit,
  exportData,
  exportFile,
  exportPreview,
  importRows,
  listExports,
  listImports,
  listStaging,
  overview,
  processBatch,
} from './staging.mjs';
import { listEntities, listProcesses, processDetail } from './model.mjs';
import { checkMetric, dataTables, listAssets, listMetrics, listQuality, metricDetail, pipeline, queryMetric, recordServiceCall, runQuality, services, setFavorite } from './metrics.mjs';

function fail(status, code, message, detail) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  if (detail !== undefined) error.body.error.detail = detail;
  return error;
}

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function capabilityFrom(person, key, version) {
  const record = visibleCapabilityVersion(person, key, version ? String(version) : null);
  if (!record) throw fail(404, 'CAPABILITY_NOT_FOUND', '能力不存在、版本不存在，或当前身份无权读取');
  return {
    key,
    name: record.name ?? key,
    version: record.version,
    description: record.description ?? '',
    entry_skill: record.entry_skill ?? '',
    outputs: Array.isArray(record.outputs) ? record.outputs : [],
  };
}

/**
 * 工作空间 API：只读写当前身份自己的工作。云端不下发执行，也不接管 Agent；
 * 这里记录的是用户主动填写的目标、输入、产物、计划和主动提交的交付。
 */
export function mountWorkspaceRoutes(api, { requireScope, csrf, registerPerson }) {
  const read = requireScope('result:read');
  const write = requireScope('result:sync');
  const publish = requireScope('capability:publish');

  api.get('/team/members', read, wrap((req, res) => {
    res.json({ data: teamDirectory(req.person.id) });
  }));

  api.post('/team/members', publish, csrf, wrap((req, res) => {
    const person = createTeamMember(req.body ?? {});
    registerPerson?.(person, req);
    res.status(201).json({
      data: {
        member: { id: person.id, account: person.id, name: person.name, team: person.team, scopes: person.scopes },
      },
    });
  }));

  api.get('/workspaces', read, wrap((req, res) => {
    res.json({ data: { items: listWorkspaces(req.person.id) } });
  }));

  // 外部 Hermes 会话同步：读本机 Claude Code / Codex 的原生会话文件，写进工作的对话流。
  api.get('/hermes/sessions', read, wrap((req, res) => {
    res.json({ data: { items: listHermesSessions() } });
  }));

  api.get('/workspaces/:id/hermes', read, wrap((req, res) => {
    requireOwnedWorkspace(req.person.id, req.params.id);
    res.json({ data: getHermesLink(req.params.id) });
  }));

  api.patch('/workspaces/:id/hermes', write, csrf, wrap((req, res) => {
    res.json({ data: setHermesAutoSync(req.person.id, req.params.id, req.body ?? {}) });
  }));

  api.post('/workspaces/:id/hermes/sync', write, csrf, wrap((req, res) => {
    res.json({ data: syncHermesSession(req.person.id, req.params.id, req.body ?? {}) });
  }));

  api.post('/workspaces', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    let capability = null;
    if (body.capability_key) {
      capability = capabilityFrom(req.person, String(body.capability_key), body.capability_version);
    }
    const artifactName = String(body.artifact_name ?? '').trim()
      || (capability?.outputs?.[0]?.name ?? '');
    const workspace = createWorkspace(req.person.id, {
      ...body,
      capability,
      artifact_name: artifactName || undefined,
    });
    res.status(201).json({ data: workspace });
  }));

  api.get('/workspaces/:id', read, wrap((req, res) => {
    res.json({ data: getWorkspace(req.person.id, req.params.id) });
  }));

  api.get('/workspaces/:id/agent-context', read, wrap((req, res) => {
    res.json({
      data: agentContextFor(req.person.id, req.params.id, {
        includeContent: String(req.query.include_content ?? '1') !== '0',
        person: req.person,
      }),
    });
  }));

  // 上下文预览：返回结构化摘要（memory 只有 injected/count/reason，绝不回显私有记忆值）。
  api.get('/workspaces/:id/context-preview', read, wrap((req, res) => {
    res.json({
      data: contextPreviewFor(req.person, req.params.id, String(req.query.query ?? '')),
    });
  }));

  api.post('/workspaces/:id/prepare', write, csrf, wrap((req, res) => {
    res.json({ data: prepareWorkspace(req.person.id, req.params.id) });
  }));

  api.put('/workspaces/:id', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    if (body.context?.capability?.key) {
      body.context = {
        ...body.context,
        capability: capabilityFrom(req.person, String(body.context.capability.key), body.context.capability.version),
      };
    }
    const workspace = updateWorkspace(req.person.id, req.params.id, body);
    res.json({ data: workspace });
  }));

  api.post('/workspaces/:id/inputs', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const kind = String(body.kind ?? 'note');
    let name = String(body.name ?? '').trim();
    let ref = String(body.ref ?? '').trim();
    let detail = String(body.detail ?? '').trim();
    let content = typeof body.content === 'string' ? body.content : '';
    if (kind === 'knowledge') {
      const doc = getKnowledgeDoc(req.person, ref);
      if (!doc) throw fail(404, 'KNOWLEDGE_NOT_FOUND', '知识文档不存在或当前身份无权读取');
      name = name || `知识：${doc.title}`;
      detail = detail || `${doc.collection} · ${doc.source}`;
      content = content || String(doc.body ?? '').slice(0, 200_000);
    } else if (kind === 'capability') {
      const key = ref.split('@')[0];
      const version = ref.includes('@') ? ref.split('@').slice(1).join('@') : null;
      if (!key) throw fail(400, 'CAPABILITY_REF_REQUIRED', '能力输入必须提供能力标识');
      const capability = capabilityFrom(req.person, key, version);
      name = name || `${capability.name}@${capability.version}`;
      ref = `${capability.key}@${capability.version}`;
      detail = detail || capability.description;
    } else if (kind === 'data') {
      // 业务对象引用（contract:<id> / party:<id>）按实时字段注入上下文；其余沿用原有交付数据记录引用。
      if (ref.startsWith('contract:')) {
        const cid = ref.slice('contract:'.length);
        const c = getDb().prepare('SELECT * FROM contracts WHERE id = ?').get(cid);
        if (!c) throw fail(404, 'CONTRACT_NOT_FOUND', '合同不存在或已删除');
        const partyName = c.party_id ? (getDb().prepare('SELECT name FROM parties WHERE id = ?').get(c.party_id)?.name ?? '') : '';
        name = name || `合同：${c.title || cid}`;
        detail = detail || `${partyName ? `客户 ${partyName} · ` : ''}状态 ${c.status || '-'} · 履约 ${c.fulfilment_status || '-'} · ${c.start_date || '-'} 至 ${c.end_date || '-'}`;
      } else if (ref.startsWith('party:')) {
        const pid = ref.slice('party:'.length);
        const p = getDb().prepare('SELECT * FROM parties WHERE id = ? AND disabled = 0').get(pid);
        if (!p) throw fail(404, 'PARTY_NOT_FOUND', '客户或供应商不存在或已停用');
        name = name || `关系方：${p.name}`;
        detail = detail || `${p.party_type === 'customer' ? '客户' : p.party_type === 'supplier' ? '供应商' : '客户兼供应商'} · 地区 ${p.territory || '-'}`;
      } else {
        const result = getResult(req.person, ref);
        if (!result) throw fail(404, 'RESULT_NOT_FOUND', '数据记录不存在或无权读取');
        name = name || `交付数据：${result.run_id}`;
        detail = detail || `${result.task} · ${result.artifact_count} 个产物 · ${result.visibility}`;
      }
    }
    const workspace = addInput(req.person.id, req.params.id, {
      kind, name, ref, detail, content,
    });
    res.status(201).json({ data: workspace });
  }));

  api.delete('/workspaces/:id/inputs/:inputId', write, csrf, wrap((req, res) => {
    res.json({ data: removeInput(req.person.id, req.params.id, req.params.inputId) });
  }));

  api.put('/workspaces/:id/plan', write, csrf, wrap((req, res) => {
    res.json({ data: setPlan(req.person, req.params.id, req.body?.steps) });
  }));

  api.post('/workspaces/:id/artifacts', write, csrf, wrap((req, res) => {
    // 来源只能由服务端的执行导入链路写入；用户新建产物不得伪造 agent / execution 来源。
    const body = { ...(req.body ?? {}) };
    delete body.source;
    delete body.agent;
    delete body.execution_id;
    res.status(201).json({ data: addArtifact(req.person.id, req.params.id, body, req.person) });
  }));

  api.put('/workspaces/:id/artifacts/:artifactId', write, csrf, wrap((req, res) => {
    res.json({ data: updateArtifact(req.person.id, req.params.id, req.params.artifactId, req.body ?? {}) });
  }));

  api.delete('/workspaces/:id/artifacts/:artifactId', write, csrf, wrap((req, res) => {
    res.json({ data: deleteArtifact(req.person.id, req.params.id, req.params.artifactId) });
  }));

  api.get('/workspaces/:id/artifacts/:artifactId/versions', read, wrap((req, res) => {
    res.json({ data: artifactVersions(req.person.id, req.params.id, req.params.artifactId) });
  }));

  api.post('/workspaces/:id/artifacts/:artifactId/versions/:version/restore', write, csrf, wrap((req, res) => {
    res.json({
      data: restoreArtifactVersion(req.person.id, req.params.id, req.params.artifactId, req.params.version, req.body ?? {}),
    });
  }));

  api.post('/workspaces/:id/messages', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: addMessage(req.person.id, req.params.id, req.body ?? {}) });
  }));

  api.post('/workspaces/:id/executions', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: linkExecution(req.person.id, req.person, req.params.id, req.body ?? {}) });
  }));

  api.post('/workspaces/:id/submit', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: submitWorkspace(req.person.id, req.person, req.params.id, req.body ?? {}) });
  }));

  api.post('/workspaces/:id/deliveries/:deliveryId/revoke', write, csrf, wrap((req, res) => {
    res.json({ data: revokeDelivery(req.person.id, req.params.id, req.params.deliveryId) });
  }));

  api.get('/workspaces/:id/handoff', read, wrap((req, res) => {
    res.json({
      data: handoffFor(req.person.id, req.params.id, req.query.step_id ? String(req.query.step_id) : null),
    });
  }));

  // ---------- P4.2 多 Agent 协作 ----------
  // 读：用户和本地 Agent 都能核对协作事实；写：必须带 CSRF 与服务端权限。

  api.get('/workspaces/:id/collaboration', read, wrap((req, res) => {
    res.json({ data: collaborationFor(req.person.id, req.params.id) });
  }));

  api.get('/workspaces/:id/verification-state', read, wrap((req, res) => {
    requireOwnedWorkspace(req.person.id, req.params.id);
    const ids = String(req.query.artifact_ids ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    res.json({ data: verificationStateFor(req.params.id, ids) });
  }));

  api.post('/workspaces/:id/agents', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: registerAgent(req.person.id, req.params.id, req.body ?? {}) });
  }));

  api.put('/workspaces/:id/agents/:agentId', write, csrf, wrap((req, res) => {
    res.json({ data: updateAgent(req.person.id, req.params.id, req.params.agentId, req.body ?? {}) });
  }));

  api.delete('/workspaces/:id/agents/:agentId', write, csrf, wrap((req, res) => {
    res.json({ data: revokeAgent(req.person.id, req.params.id, req.params.agentId) });
  }));

  api.post('/workspaces/:id/agents/:agentId/heartbeat', write, csrf, wrap((req, res) => {
    res.json({ data: heartbeatAgent(req.person.id, req.params.id, req.params.agentId, req.body ?? {}) });
  }));

  api.get('/workspaces/:id/dispatch-check', read, wrap((req, res) => {
    res.json({
      data: dispatchCheck(req.person.id, req.person, req.params.id, {
        nodeId: req.query.node_id ? String(req.query.node_id) : '',
        agentRowId: String(req.query.agent_id ?? ''),
        confirmUserAssent: String(req.query.confirm ?? '') === '1',
      }),
    });
  }));

  api.post('/workspaces/:id/dispatch', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const result = dispatchRun(req.person.id, req.person, req.params.id, {
      ...body,
      agent_id: body.agent_id,
    });
    res.status(result.duplicate ? 200 : 201).json({ data: result });
  }));

  api.get('/workspaces/:id/commands', read, wrap((req, res) => {
    res.json({
      data: inboxCommands(req.person.id, req.params.id, {
        agentRowId: req.query.agent_id ? String(req.query.agent_id) : '',
        status: req.query.status ? String(req.query.status) : 'pending',
        limit: req.query.limit ? Number(req.query.limit) : 50,
      }),
    });
  }));

  api.post('/workspaces/:id/commands/:commandId/ack', write, csrf, wrap((req, res) => {
    res.json({ data: ackCommand(req.person.id, req.params.id, req.params.commandId, req.body ?? {}) });
  }));

  api.post('/workspaces/:id/commands/:commandId/resend', write, csrf, wrap((req, res) => {
    res.json({ data: resendCommand(req.person.id, req.params.id, req.params.commandId) });
  }));

  api.post('/workspaces/:id/runs/:runId/report', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: reportRun(req.person.id, req.person, req.params.id, req.params.runId, req.body ?? {}) });
  }));

  api.post('/workspaces/:id/runs/:runId/handoff', write, csrf, wrap((req, res) => {
    const result = offerHandoff(req.person.id, req.person, req.params.id, req.params.runId, req.body ?? {});
    res.status(result.duplicate ? 200 : 201).json({ data: result });
  }));

  api.post('/workspaces/:id/runs/:runId/verification', write, csrf, wrap((req, res) => {
    res.status(201).json({
      data: submitVerification(req.person.id, req.person, req.params.id, req.params.runId, req.body ?? {}),
    });
  }));

  api.post('/workspaces/:id/runs/:runId/pause', write, csrf, wrap((req, res) => {
    res.json({ data: pauseRun(req.person.id, req.params.id, req.params.runId, req.body ?? {}) });
  }));

  api.post('/workspaces/:id/runs/:runId/resume', write, csrf, wrap((req, res) => {
    res.json({ data: resumeRun(req.person.id, req.params.id, req.params.runId, req.body ?? {}) });
  }));

  api.get('/workspaces/:id/events', read, wrap((req, res) => {
    requireOwnedWorkspace(req.person.id, req.params.id);
    const items = listEvents(req.params.id, {
      afterSeq: req.query.after_seq ? Number(req.query.after_seq) : 0,
      limit: req.query.limit ? Number(req.query.limit) : 100,
    });
    res.json({ data: { items, stats: eventStats(req.params.id) } });
  }));

  api.post('/workspaces/:id/consumers', write, csrf, wrap((req, res) => {
    requireOwnedWorkspace(req.person.id, req.params.id);
    const consumerId = String(req.body?.consumer_id ?? '').trim();
    if (!consumerId) throw fail(400, 'CONSUMER_ID_REQUIRED', '消费者标识不能为空');
    res.json({ data: ackConsumer(req.params.id, consumerId, req.body?.last_seq ?? 0) });
  }));

  // ---------- 队内协作：成员 / 分工 / 交接 ----------
  // 成员制：owner 与成员都能读；加人只有 owner 能做。交接单是独立对象，不走状态字段。

  api.get('/workspaces/:id/members', read, wrap((req, res) => {
    res.json({ data: listMembers(req.person.id, req.params.id) });
  }));

  api.post('/workspaces/:id/members', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: addMember(req.person, req.params.id, req.body ?? {}) });
  }));

  api.delete('/workspaces/:id/members/:personId', write, csrf, wrap((req, res) => {
    res.json({ data: removeMember(req.person, req.params.id, req.params.personId) });
  }));

  // ---------- 自动化：事件触发规则 → 通知 / 加入参与人，运行记录可追溯 ----------
  api.get('/automation/rules', read, wrap((req, res) => {
    res.json({ data: listAutomationRules(req.person) });
  }));

  api.post('/automation/rules', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: createAutomationRule(req.person, req.body ?? {}) });
  }));

  api.patch('/automation/rules/:id', write, csrf, wrap((req, res) => {
    res.json({ data: updateAutomationRule(req.person, req.params.id, req.body ?? {}) });
  }));

  api.delete('/automation/rules/:id', write, csrf, wrap((req, res) => {
    res.json({ data: deleteAutomationRule(req.person, req.params.id) });
  }));

  api.get('/automation/runs', read, wrap((req, res) => {
    res.json({
      data: listAutomationRuns(req.person, {
        ruleId: req.query.rule ? String(req.query.rule) : '',
        limit: req.query.limit,
      }),
    });
  }));

  api.get('/workspaces/:id/assignments', read, wrap((req, res) => {
    res.json({ data: listAssignments(req.person.id, req.params.id) });
  }));

  api.post('/workspaces/:id/assignments', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: createAssignment(req.person, req.params.id, req.body ?? {}) });
  }));

  api.patch('/workspaces/:id/assignments/:assignmentId', write, csrf, wrap((req, res) => {
    res.json({ data: updateAssignment(req.person, req.params.id, req.params.assignmentId, req.body ?? {}) });
  }));

  /** 分派给我的、还没收的（我的工作页用）。 */
  api.get('/assignments', read, wrap((req, res) => {
    const scope = String(req.query.assignee ?? 'me');
    if (scope !== 'me') throw fail(400, 'ASSIGNEE_SCOPE_INVALID', '目前只支持 assignee=me');
    const statuses = String(req.query.status ?? 'open,working,submitted').split(',').map((item) => item.trim()).filter(Boolean);
    res.json({ data: assignmentsForAssignee(req.person.id, { statuses, limit: req.query.limit }) });
  }));

  /** 交接箱：box=inbox（交给我）/ outbox（我交出去）。 */
  api.get('/handoffs', read, wrap((req, res) => {
    res.json({
      data: listHandoffs(req.person.id, {
        box: String(req.query.box ?? 'inbox') === 'outbox' ? 'outbox' : 'inbox',
        status: req.query.status ? String(req.query.status) : '',
        limit: req.query.limit,
        workspaceId: req.query.workspace ? String(req.query.workspace) : '',
      }),
    });
  }));

  api.get('/handoffs/:id', read, wrap((req, res) => {
    res.json({ data: getHandoff(req.person.id, req.params.id, { includeContent: String(req.query.include_content ?? '1') !== '0' }) });
  }));

  api.post('/handoffs', write, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const workspaceId = String(body.workspace_id ?? '').trim();
    if (!workspaceId) throw fail(400, 'WORKSPACE_REQUIRED', '交接必须指明属于哪个工作');
    res.status(201).json({ data: createHandoff(req.person, workspaceId, body) });
  }));

  api.patch('/handoffs/:id', write, csrf, wrap((req, res) => {
    res.json({ data: decideHandoff(req.person, req.params.id, req.body ?? {}) });
  }));

  // ---------- 数据中台：指标 / 取数服务 / 血缘 ----------
  // 所有数字只有这一个出口；前端不许自己算。取数写 metric_calls 并同事务发 metric.queried。

  api.get('/metrics', read, wrap((req, res) => {
    recordServiceCall(req.person.id, 'list', 'GET /api/v1/metrics');
    res.json({ data: listMetrics(req.person) });
  }));

  api.get('/metrics/:name', read, wrap((req, res) => {
    recordServiceCall(req.person.id, 'detail', 'GET /api/v1/metrics/:name');
    res.json({ data: metricDetail(req.person, req.params.name) });
  }));

  api.post('/metrics/:name/query', read, csrf, wrap((req, res) => {
    recordServiceCall(req.person.id, 'query', 'POST /api/v1/metrics/:name/query');
    res.json({ data: queryMetric(req.person, req.params.name, { source: String(req.body?.source ?? 'query') }) });
  }));

  /** 数据中台：只有三屏 —— 概览+审核队列 / 导入 / 导出。 */
  api.get('/data/overview', read, wrap((req, res) => {
    res.json({ data: overview(req.person) });
  }));

  api.get('/data/staging', read, wrap((req, res) => {
    res.json({ data: listStaging(req.person, { status: String(req.query.status ?? 'pending'), limit: req.query.limit }) });
  }));

  api.post('/data/staging/process', write, csrf, wrap((req, res) => {
    res.json({ data: processBatch(req.person, { all: Boolean(req.body?.all) }) });
  }));

  api.post('/data/staging/:id/decide', write, csrf, wrap((req, res) => {
    res.json({ data: decide(req.person, req.params.id, req.body ?? {}) });
  }));

  api.post('/data/staging/:id/edit', write, csrf, wrap((req, res) => {
    res.json({ data: edit(req.person, req.params.id, req.body ?? {}) });
  }));

  api.post('/data/import', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: importRows(req.person, req.body ?? {}) });
  }));

  api.get('/data/imports', read, wrap((req, res) => {
    res.json({ data: listImports(req.person, { limit: req.query.limit }) });
  }));

  api.get('/data/export/preview', read, wrap((req, res) => {
    res.json({ data: exportPreview(req.person, req.query) });
  }));

  api.post('/data/export', write, csrf, wrap((req, res) => {
    res.status(201).json({ data: exportData(req.person, req.body ?? {}) });
  }));

  api.get('/data/exports', read, wrap((req, res) => {
    res.json({ data: listExports(req.person, { limit: req.query.limit }) });
  }));

  /** 真下载：把磁盘上那份导出文件按原样吐回来。 */
  api.get('/data/export/:id/file', read, wrap((req, res) => {
    const { row, content, mime } = exportFile(req.person, req.params.id);
    res.setHeader('content-type', `${mime}; charset=utf-8`);
    res.setHeader('content-disposition', `attachment; filename="${row.file_name}"`);
    res.send(content);
  }));

  /** 模型（OneModel）：业务过程列表，一行一个「谁干了什么、产生什么事实」。 */
  api.get('/data/model', read, wrap((req, res) => {
    recordServiceCall(req.person.id, 'model', 'GET /api/v1/data/model');
    res.json({ data: listProcesses() });
  }));

  api.get('/data/model/:key', read, wrap((req, res) => {
    res.json({ data: processDetail(req.params.key) });
  }));

  /** 实体（OneID）：同一个东西在系统里只有一份 ID。 */
  api.get('/data/entities', read, wrap((req, res) => {
    res.json({ data: listEntities() });
  }));

  /** 链路（加工）：真实 seq 算延迟，不写死。 */
  api.get('/data/pipeline', read, wrap((req, res) => {
    recordServiceCall(req.person.id, 'pipeline', 'GET /api/v1/data/pipeline');
    res.json({ data: pipeline() });
  }));

  /** 服务（供给）：调用次数来自 service_calls / metric_calls，没调过就是 0。 */
  api.get('/data/services', read, wrap((req, res) => {
    res.json({ data: services() });
  }));

  api.post('/metrics/:name/check', write, csrf, wrap((req, res) => {
    res.json({ data: checkMetric(req.person, req.params.name) });
  }));

  api.get('/data/tables', read, wrap((req, res) => {
    res.json({ data: dataTables() });
  }));

  /** 资产清单：type=metric|table|api|dashboard（Dataphin 资产清单口径）。 */
  api.get('/data/assets', read, wrap((req, res) => {
    const type = ['table', 'metric', 'api', 'dashboard'].includes(String(req.query.type))
      ? String(req.query.type)
      : 'metric';
    const favoriteOnly = String(req.query.favorite ?? '') === '1';
    res.json({ data: listAssets(req.person, { type, favoriteOnly }) });
  }));

  /** 资产收藏：只存指向，收藏计数从表里实时数。 */
  api.post('/data/assets/favorite', write, csrf, wrap((req, res) => {
    res.json({
      data: setFavorite(
        req.person,
        String(req.body?.asset_type ?? ''),
        String(req.body?.asset_id ?? ''),
        Boolean(req.body?.favorited),
      ),
    });
  }));

  /** 数据质量：规则列表带最近一次运行结果；运行只重算真实对象并留痕。 */
  api.get('/data/quality', read, wrap((req, res) => {
    recordServiceCall(req.person.id, 'quality', 'GET /api/v1/data/quality');
    res.json({ data: listQuality() });
  }));

  api.post('/data/quality/run', write, csrf, wrap((req, res) => {
    res.json({
      data: runQuality(req.person, {
        id: req.body?.id ? String(req.body.id) : null,
        all: req.body?.all === true,
      }),
    });
  }));
}
