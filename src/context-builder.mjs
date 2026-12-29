import { getDb, memoryRead } from './store.mjs';
import { workspaceRole } from './team.mjs';
import { searchKnowledge, getKnowledgeDoc } from './knowledge.mjs';
import { getCapability } from './capabilities.mjs';
import { listExperiences } from './assets.mjs';

/**
 * 全系统唯一上下文装配器（同步、纯读、按查看者 ACL 过滤）：
 * - 单模型 SSE 对话、本地交接书、Agent 上下文与 context-preview 共用 buildWorkContext；
 * - 硬隐私规则：只有 Work visibility === 'private' 且调用者角色为 owner，且显式 includePrivateMemory=true 时才读私有记忆；
 *   team / company 共享工作一律 memory=[]，绝不把 Alice 的私人记忆经模型回复泄漏给 Bob；
 * - 所有外部读取（能力文件、知识检索、经验、Run 表）均失败降级并记入 provenance.degraded，不拖垮主流程。
 */

const PROMPT_LIMIT_DEFAULT = 12_000;

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.body = { error: { code, message } };
  return error;
}

function jsonParse(raw, fallback) {
  try { return JSON.parse(raw || '') || fallback; } catch { return fallback; }
}

function safeText(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

function findWorkAndAssertAccess(person, workspaceId) {
  if (!person?.id) throw fail(401, 'AUTH_REQUIRED', '缺少查看者身份');
  const ws = getDb().prepare('SELECT * FROM workspaces WHERE id = ?').get(String(workspaceId ?? ''));
  if (!ws) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在或无权访问');
  let role = null;
  try { role = workspaceRole(person.id, ws.id); } catch { role = ws.person_id === person.id ? 'owner' : null; }
  if (!role) throw fail(404, 'WORKSPACE_NOT_FOUND', '工作不存在或无权访问');
  return { ws, role };
}

function capabilityRefParts(itemRefText, ctxCapability, inputs) {
  let key = '';
  let version = '';
  let skillName = '';
  let name = '';
  if (ctxCapability && typeof ctxCapability === 'object') {
    key = String(ctxCapability.key || '').trim();
    version = String(ctxCapability.version || '').trim();
    skillName = String(ctxCapability.entry_skill || ctxCapability.skill || '').trim();
    name = String(ctxCapability.name || '').trim();
  }
  if (itemRefText) {
    const [refKey, ...vp] = String(itemRefText).split('@');
    if (!key) key = refKey;
    if (!version) version = vp.join('@');
  }
  // context.capability 若只给 key/name 没给 version，从 workspace_inputs 的 ref 补全版本
  if (key && !version) {
    const capInput = inputs.find((row) => row.kind === 'capability' && String(row.ref || '').startsWith(`${key}@`));
    if (capInput) {
      const parts = String(capInput.ref).split('@');
      version = parts.slice(1).join('@');
    }
  }
  return { key, version, skillName, name: name || key };
}

export function buildWorkContext({ person, workspaceId, query = '', includePrivateMemory = false, limits = {}, extraInputRefs = [], knowledgeMode = 'auto' }) {
  const { ws, role } = findWorkAndAssertAccess(person, workspaceId);
  const db = getDb();
  const ctx = jsonParse(ws.context_json, {});
  const capLimit = Number(limits.capability ?? PROMPT_LIMIT_DEFAULT) || PROMPT_LIMIT_DEFAULT;
  const inputLimit = Number(limits.input ?? 4_000) || 4_000;
  const knowledgeLimit = Number(limits.knowledge ?? 5) || 5;
  const experienceLimit = Number(limits.experiences ?? 3) || 3;

  const provenance = {
    capability_ref: '',
    knowledge_doc_ids: [],
    experience_ids: [],
    memory_keys: [],
    run_ids: [],
    memory_excluded_by_policy: false,
    degraded: [],
    generated_at: new Date().toISOString(),
  };

  const workspace = {
    id: ws.id,
    title: ws.title || '',
    goal: ws.goal || '',
    requirement: String(ctx.requirement ?? ''),
    visibility: ws.visibility || 'private',
    thread_kind: ctx.thread_kind === 'chat' ? 'chat' : 'task',
  };

  const allInputs = db.prepare('SELECT * FROM workspace_inputs WHERE workspace_id = ? ORDER BY created_at ASC').all(ws.id);
  const capInputRow = allInputs.find((row) => row.kind === 'capability') || null;

  // 1) 能力包真实正文（getCapability 同步读文件并做 canReadCapability 权限检查）
  let capability = null;
  const rawRef = capInputRow?.ref || (ctx.capability?.key ? `${ctx.capability.key}${ctx.capability.version ? `@${ctx.capability.version}` : ''}` : '');
  const capParts = capabilityRefParts(rawRef, ctx.capability, allInputs);
  if (capParts.key) {
    const capRef = capParts.version ? `${capParts.key}@${capParts.version}` : capParts.key;
    provenance.capability_ref = capRef;
    try {
      let pack;
      try {
        pack = getCapability(person, capParts.key, capParts.skillName || '');
      } catch (skillErr) {
        // 入口 skill 改名或不存在时降级为只读 instructions/checklist，不让整段上下文消失
        if (capParts.skillName && String(skillErr?.message || '').includes('skill not found')) {
          provenance.degraded.push({ type: 'capability_skill', ref: capRef, reason: String(skillErr.message).slice(0, 200) });
          pack = getCapability(person, capParts.key, '');
        } else {
          throw skillErr;
        }
      }
      const skillContentRaw = pack.skill?.content || '';
      let remaining = capLimit;
      const take = (raw) => {
        const { text, truncated } = safeText(raw || '', Math.max(remaining, 0));
        remaining -= text.length;
        return { text, truncated };
      };
      const ins = take(pack.instructions);
      const chk = take(pack.checklist);
      const skl = take(skillContentRaw);
      capability = {
        key: capParts.key,
        version: pack.version || capParts.version || '',
        name: pack.description ? (capParts.name || capParts.key) : (capParts.name || pack.name || capParts.key),
        description: pack.description || '',
        skill_name: pack.skill?.name || capParts.skillName || '',
        instructions: ins.text,
        checklist: chk.text,
        skill_content: skl.text,
        truncated: Boolean(ins.truncated || chk.truncated || skl.truncated),
      };
    } catch (err) {
      const reason = String(err?.message || err).slice(0, 300);
      provenance.degraded.push({ type: 'capability', ref: capRef, reason });
      capability = {
        key: capParts.key,
        version: capParts.version || '',
        name: capParts.name || capParts.key,
        skill_name: capParts.skillName || '',
        instructions: '',
        checklist: '',
        skill_content: '',
        truncated: false,
        error: reason,
      };
    }
  }

  // 2) 知识库检索（searchKnowledge 内部已按 allowedDocs(person) 做 ACL 过滤）
  const q = String(query ?? '').trim() || String(ws.goal || ws.title || '').trim();
  let knowledge = [];
  // knowledgeMode === 'explicit-only' 时只认本轮显式 @ 引用的资料（见下方 2.5 步），不做隐式模糊检索；缺省 'auto' 保持原行为
  if (q && knowledgeMode !== 'explicit-only') {
    try {
      const res = searchKnowledge(person, q, { mode: 'hybrid', limit: knowledgeLimit });
      const items = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : []);
      knowledge = items.slice(0, knowledgeLimit).map((item) => ({
        doc_id: item.doc_id || '',
        title: item.title || '',
        chunk_text: String(item.chunk_text ?? item.snippet ?? item.body ?? '').slice(0, Number(limits.knowledgeChunk ?? 1_500) || 1_500),
        score: Number(item.score ?? 0) || 0,
        collection: item.collection || '',
      })).filter((item) => item.chunk_text);
      provenance.knowledge_doc_ids = [...new Set(knowledge.map((item) => item.doc_id).filter(Boolean))];
    } catch (err) {
      provenance.degraded.push({ type: 'knowledge', reason: String(err?.message || err).slice(0, 200) });
    }
  }

  // 2.5) 本轮消息显式 @ 引用的知识库文档：按查看者权限读取真实正文，合并到 knowledge 最前并按 doc_id 去重
  const explicitRefs = Array.isArray(extraInputRefs)
    ? extraInputRefs.map((item) => String(item ?? '').trim()).filter(Boolean)
    : [];
  const explicitDocIds = [];
  for (const ref of explicitRefs) {
    if (!ref.startsWith('knowledge:')) continue;
    const docId = ref.slice('knowledge:'.length).trim();
    if (!docId || explicitDocIds.includes(docId)) continue;
    explicitDocIds.push(docId);
    let doc = null;
    try { doc = getKnowledgeDoc(person, docId); } catch { doc = null; }
    if (!doc) continue;
    const body = String(doc.body || '').slice(0, 3_000);
    if (!body) continue;
    knowledge = knowledge.filter((item) => item.doc_id !== doc.doc_id);
    knowledge.unshift({
      doc_id: doc.doc_id,
      title: doc.title || '',
      chunk_text: body,
      score: 1,
      collection: doc.collection || '',
    });
  }
  if (knowledge.length > knowledgeLimit + 3) knowledge = knowledge.slice(0, knowledgeLimit + 3);
  provenance.knowledge_doc_ids = [...new Set(knowledge.map((item) => item.doc_id).filter(Boolean))];

  // 3) 可见经验（复用 listExperiences 的真实权限过滤：本人 / company / 同团队 team）
  let experiences = [];
  try {
    const visibleExp = listExperiences(person);
    const terms = [...new Set(String(q).toLowerCase().split(/[\s,，、。；;：:！!？?/\\|()（）\[\]]+/).filter((t) => t.length >= 2).slice(0, 24))];
    const scored = visibleExp.map((exp) => {
      const hay = `${exp.title || ''} ${exp.lesson || ''} ${(Array.isArray(exp.tags) ? exp.tags : []).join(' ')}`.toLowerCase();
      const hits = terms.filter((t) => hay.includes(t)).length;
      return { exp, hits };
    }).filter(({ hits }) => hits > 0 || terms.length === 0);
    scored.sort((a, b) => (b.hits - a.hits) || String(b.exp.created_at || '').localeCompare(String(a.exp.created_at || '')));
    experiences = scored.slice(0, experienceLimit).map(({ exp }) => ({
      id: exp.id,
      title: String(exp.title || '').slice(0, 200),
      lesson: String(exp.lesson || '').slice(0, 1_200),
      tags: Array.isArray(exp.tags) ? exp.tags.slice(0, 10) : [],
    }));
    provenance.experience_ids = experiences.map((item) => item.id).filter(Boolean);
  } catch (err) {
    provenance.degraded.push({ type: 'experiences', reason: String(err?.message || err).slice(0, 200) });
  }

  // 4) 私有记忆：硬隐私规则（private + owner + includePrivateMemory=true 才注入）
  let memory = [];
  if (ws.visibility === 'private' && role === 'owner' && includePrivateMemory) {
    try {
      const rows = memoryRead(person.id) || [];
      memory = rows.slice(0, Number(limits.memory ?? 10) || 10).map((row) => ({ key: String(row.key || ''), value: String(row.value ?? '') }));
      provenance.memory_keys = memory.map((row) => row.key);
    } catch (err) {
      provenance.degraded.push({ type: 'memory', reason: String(err?.message || err).slice(0, 200) });
    }
  } else if (ws.visibility !== 'private') {
    provenance.memory_excluded_by_policy = true;
  }

  // 5) 显式输入材料（非 capability 行；contract:/party: 引用行在下面实时解析，避免快照过期）
  // 本轮消息临时 @ 引用的资料（extraInputRefs）只在内存里并入，不强制永久写进 workspace_inputs。
  const extraRefs = Array.isArray(extraInputRefs) ? extraInputRefs.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
  const existingIds = new Set(allInputs.map((item) => String(item.id)));
  const existingRefs = new Set(allInputs.map((item) => String(item.ref || '').trim()).filter(Boolean));
  const extraPseudoRows = [];
  for (const ref of extraRefs) {
    // 知识库引用已在 2.5 步按权限读取真实正文并合并到 knowledge，不再生成占位说明
    if (ref.startsWith('knowledge:')) continue;
    if (/^(contract|party):/.test(ref)) continue;
    if (existingIds.has(ref) || existingRefs.has(ref)) continue;
    let row = null;
    try { row = db.prepare('SELECT * FROM workspace_inputs WHERE id = ? OR ref = ? LIMIT 1').get(ref, ref); } catch { row = null; }
    if (row) {
      extraPseudoRows.push({ id: row.id, kind: row.kind || 'text', name: row.name || '', ref: row.ref || '', detail: row.detail || '', content: row.content || '' });
    } else {
      extraPseudoRows.push({ id: ref, kind: 'reference', name: ref, ref, detail: '', content: `本轮消息引用了资料：${ref}` });
    }
  }
  const allInputsForPrompt = [...allInputs, ...extraPseudoRows];
  const inputs = allInputsForPrompt
    .filter((item) => item.kind !== 'capability' && !/^(contract|party):/.test(String(item.ref || '')))
    .map((item) => {
      const cut = safeText(item.content || '', inputLimit);
      return {
        id: item.id,
        kind: item.kind || 'text',
        name: item.name || '',
        ref: item.ref || '',
        detail: item.detail || '',
        content: cut.text,
        truncated: cut.truncated,
      };
    });

  // 5.5) 业务对象实时读取：挂到工作里的客户（party:<id>）与合同（contract:<id>）按当前最新字段注入上下文。
  // 这样合同状态、履约进度、起止日期、客户地区与负责人后续变更时，AI 拿到的是当前事实而不是挂载当天的旧快照。
  const business = [];
  try {
    const refRows = [
      ...allInputs.filter((item) => /^(contract|party):/.test(String(item.ref || ''))),
      ...extraRefs.filter((ref) => /^(contract|party):/.test(ref) && !existingRefs.has(ref)).map((ref) => ({ ref })),
    ];
    const seenRef = new Set();
    for (const row of refRows) {
      const ref = String(row.ref || '').trim();
      if (seenRef.has(ref)) continue;
      seenRef.add(ref);
      const [kind, ...rest] = ref.split(':');
      const targetId = rest.join(':').trim();
      if (!targetId) continue;
      if (kind === 'contract') {
        const c = db.prepare('SELECT * FROM contracts WHERE id = ?').get(targetId);
        if (!c) {
          business.push({ kind: 'contract', id: targetId, missing: true, text: `合同 ${targetId}（引用已失效或已删除）` });
          provenance.degraded.push({ type: 'business', ref, reason: '合同不存在或已删除' });
          continue;
        }
        const partyRow = c.party_id ? db.prepare('SELECT id, name, territory FROM parties WHERE id = ?').get(c.party_id) : null;
        const lines = [
          `合同标题：${c.title || c.id}`,
          `关联客户/供应商：${partyRow?.name || c.party_id || '未指定'}${partyRow?.territory ? `（地区：${partyRow.territory}）` : ''}`,
          `合同状态：${c.status || '-'} · 履约状态：${c.fulfilment_status || '-'}`,
          `起止日期：${c.start_date || '-'} 至 ${c.end_date || '-'}`,
          `签署情况：${c.is_signed ? `已签署（签署人：${c.signee || '-'}，日期：${c.signed_on || '-'}）` : '未签署'}`,
        ];
        if (c.terms_hash) lines.push(`条款文件指纹（SHA256）：${c.terms_hash}（此处为哈希指纹，不代替条款原文）`);
        business.push({ kind: 'contract', id: c.id, title: c.title || c.id, status: c.status || '', text: lines.join('\n') });
        provenance.business_refs = [...(provenance.business_refs ?? []), ref];
      } else if (kind === 'party') {
        const p = db.prepare('SELECT * FROM parties WHERE id = ? AND disabled = 0').get(targetId);
        if (!p) {
          business.push({ kind: 'party', id: targetId, missing: true, text: `客户/关系方 ${targetId}（引用已失效或已停用）` });
          provenance.degraded.push({ type: 'business', ref, reason: '客户/关系方不存在或已停用' });
          continue;
        }
        const typeText = p.party_type === 'customer' ? '客户' : p.party_type === 'supplier' ? '供应商' : '客户兼供应商';
        const ownerName = p.owner_id
          ? (() => { try { return db.prepare('SELECT name FROM people WHERE id = ?').get(p.owner_id)?.name || p.owner_id; } catch { return p.owner_id; } })()
          : '';
        const groupVal = p.group || p.group_name || p.grp || '';
        const lines = [
          `名称：${p.name}`,
          `对象类型：${typeText}${p.legal_type ? `（主体类型：${p.legal_type}）` : ''}`,
          `地区：${p.territory || '-'}${groupVal ? ` · 分组：${groupVal}` : ''}${p.tax_id ? ` · 税号：${p.tax_id}` : ''}`,
          ownerName ? `内部负责人：${ownerName}` : '',
        ].filter(Boolean);
        const relatedContracts = db.prepare('SELECT title, status, start_date, end_date FROM contracts WHERE party_id = ? ORDER BY created_at DESC LIMIT 5').all(p.id);
        if (relatedContracts.length) {
          lines.push(`名下相关合同（最近 ${relatedContracts.length} 份）：${relatedContracts.map((item) => `${item.title}（${item.status || '-'}）`).join('、')}`);
        }
        business.push({ kind: 'party', id: p.id, title: p.name, text: lines.join('\n') });
        provenance.business_refs = [...(provenance.business_refs ?? []), ref];
      }
    }
  } catch (err) {
    provenance.degraded.push({ type: 'business', reason: String(err?.message || err).slice(0, 200) });
  }

  // 6) 最近真实执行记录（workspace_runs 状态摘要，绝不伪造聊天消息）
  let recentRuns = [];
  try {
    recentRuns = db.prepare('SELECT id, node_id, agent_name, status, reason, verdict, heartbeat_at, finished_at, created_at FROM workspace_runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 5').all(ws.id)
      .map((row) => ({
        id: row.id,
        status: row.status || '',
        node_key: row.node_id || '',
        node_id: row.node_id || '',
        agent_name: row.agent_name || '',
        summary: String(row.reason || row.verdict || row.status || '').slice(0, 300),
        updated_at: row.finished_at || row.heartbeat_at || row.created_at,
      }));
    provenance.run_ids = recentRuns.map((row) => row.id).filter(Boolean);
  } catch (err) {
    if (String(err?.message || '').includes('no such table')) {
      // 极简测试库无 workspace_runs 表时忽略，不记为异常
    } else {
      provenance.degraded.push({ type: 'recent_runs', reason: String(err?.message || err).slice(0, 200) });
    }
  }

  // 7) 最近真实对话（挂在 pack 供消费方核对，渲染 prompt 时仍走 history 避免重复）
  let recentMessages = [];
  try {
    const chat = db.prepare('SELECT id FROM chat_conversations WHERE workspace_id = ? ORDER BY COALESCE(last_message_at, updated_at) DESC, created_at DESC LIMIT 1').get(ws.id);
    if (chat) {
      recentMessages = db.prepare('SELECT role, author_name, content, created_at FROM chat_messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20').all(chat.id)
        .reverse()
        .map((row) => ({ role: row.role || '', author_name: row.author_name || '', content: String(row.content || '').slice(0, 1_500), created_at: row.created_at }));
    }
  } catch { /* chat 表不存在时忽略 */ }

  return {
    workspace,
    capability,
    knowledge,
    experiences,
    memory,
    inputs,
    business,
    recent_runs: recentRuns,
    recent_messages: recentMessages,
    provenance,
  };
}

export function renderContextForPrompt(pack) {
  if (!pack || typeof pack !== 'object') return '';
  const sections = [];

  if (pack.workspace && (pack.workspace.goal || pack.workspace.requirement || pack.workspace.title)) {
    const lines = [];
    if (pack.workspace.title) lines.push(`工作标题：${pack.workspace.title}`);
    if (pack.workspace.goal) lines.push(`工作目标：${pack.workspace.goal}`);
    if (pack.workspace.requirement) lines.push(`工作要求：${pack.workspace.requirement}`);
    if (lines.length) sections.push(`【工作目标与要求】\n${lines.join('\n')}`);
  }

  const cap = pack.capability;
  if (cap && (cap.instructions || cap.checklist || cap.skill_content)) {
    const lines = [];
    lines.push(`能力包：${cap.key || ''}${cap.version ? `@${cap.version}` : ''}${cap.skill_name ? `（技能：${cap.skill_name}）` : ''}${cap.truncated ? '（内容较长已截断）' : ''}`);
    if (cap.instructions) lines.push(`规范说明：\n${cap.instructions}`);
    if (cap.checklist) lines.push(`验收清单：\n${cap.checklist}`);
    if (cap.skill_content) lines.push(`技能正文：\n${cap.skill_content}`);
    sections.push(`【工作规范（能力包 instructions / checklist / SKILL）】\n${lines.join('\n\n')}`);
  }

  if (Array.isArray(pack.knowledge) && pack.knowledge.length) {
    const lines = pack.knowledge.map((item, idx) => `[${idx + 1}] 《${item.title}》${item.collection ? `（${item.collection}）` : ''}\n${item.chunk_text}`);
    sections.push(`【参考资料（知识库检索）】\n${lines.join('\n\n')}`);
  }

  if (Array.isArray(pack.experiences) && pack.experiences.length) {
    const lines = pack.experiences.map((item) => `- 【${item.title}】${item.lesson}${item.tags?.length ? `（标签：${item.tags.join('、')}）` : ''}`);
    sections.push(`【历史经验】\n${lines.join('\n')}`);
  }

  if (Array.isArray(pack.memory) && pack.memory.length) {
    const lines = pack.memory.map((item) => `- ${item.key}：${String(item.value ?? '').slice(0, 500)}`);
    sections.push(`【个人偏好记忆（仅私有上下文）】\n${lines.join('\n')}`);
  }

  if (Array.isArray(pack.inputs) && pack.inputs.length) {
    const lines = pack.inputs.map((item) => {
      const body = item.content || item.detail || (item.ref ? `引用：${item.ref}` : '');
      return `### ${item.name || item.kind}${item.ref ? `（${item.ref}）` : ''}\n${body}`;
    }).filter((block) => block.trim().length > 5);
    if (lines.length) sections.push(`【输入材料】\n${lines.join('\n\n')}`);
  }

  if (Array.isArray(pack.business) && pack.business.length) {
    sections.push(`【业务对象（关联客户与合同实时字段）】\n${pack.business.map((item) => `- ${item.text}`).join('\n\n')}`);
  }

  if (Array.isArray(pack.recent_runs) && pack.recent_runs.length) {
    const lines = pack.recent_runs.map((run) => `- Run ${run.id}（节点 ${run.node_key || '-'} / ${run.agent_name || '本地 Agent'}）：状态 ${run.status}${run.summary ? ` · ${run.summary}` : ''}（${run.updated_at}）`);
    sections.push(`【最近执行记录（系统 Run 摘要）】\n${lines.join('\n')}`);
  }

  if (!sections.length) return '';
  sections.push('以上规范与资料供你执行时参考；资料不足时请直说，不要编造。');
  return sections.join('\n\n');
}

export function renderContextHandoffMarkdown(pack) {
  if (!pack || typeof pack !== 'object') return '';
  const parts = [];
  const cap = pack.capability;
  parts.push('## 工作规范与能力正文（真实文件内容，不是标签）', '');
  if (cap && (cap.instructions || cap.checklist || cap.skill_content)) {
    parts.push(`- 能力：${cap.key}${cap.version ? `@${cap.version}` : ''}${cap.skill_name ? ` · 技能 ${cap.skill_name}` : ''}${cap.truncated ? '（正文已按上下文上限截断）' : ''}`, '');
    if (cap.instructions) parts.push('### instructions.md', '', cap.instructions, '');
    if (cap.checklist) parts.push('### 验收 checklist', '', cap.checklist, '');
    if (cap.skill_content) parts.push(`### SKILL 正文（${cap.skill_name || 'entry'}）`, '', cap.skill_content, '');
  } else {
    parts.push('（未绑定可读取的能力正文；若能力文件权限不足，请让负责人在本地确认。）', '');
  }
  if (Array.isArray(pack.knowledge) && pack.knowledge.length) {
    parts.push('## 相关知识资料', '');
    for (const item of pack.knowledge) parts.push(`- 《${item.title}》（${item.doc_id}）：${item.chunk_text.slice(0, 400)}`);
    parts.push('');
  }
  if (Array.isArray(pack.recent_runs) && pack.recent_runs.length) {
    parts.push('## 最近真实执行记录（来自系统 Run，不是口头汇报）', '');
    for (const run of pack.recent_runs) parts.push(`- ${run.id} · ${run.agent_name || 'Agent'} · 状态 ${run.status}${run.summary ? ` · ${run.summary}` : ''}`);
    parts.push('');
  }
  if (Array.isArray(pack.business) && pack.business.length) {
    parts.push('## 关联客户与合同（实时字段）', '');
    for (const item of pack.business) parts.push(`- ${item.text.replace(/\n/g, '；')}`);
    parts.push('');
  }
  parts.push('> 安全声明：以上资料由云端从工作上下文与可读知识库装配；云端不代跑、不读取你的本地文件。个人私有记忆未写入团队共享交接书。', '');
  return parts.join('\n');
}

export function contextPreviewFor(person, workspaceId, query = '') {
  // includePrivateMemory=true 仅用于计算是否「会」注入记忆，返回值只给布尔/条数/原因，绝不回显记忆 key 或 value 原文。
  const pack = buildWorkContext({ person, workspaceId, query, includePrivateMemory: true });
  const wsVisibility = pack.workspace.visibility;
  const memoryInjected = pack.memory.length > 0;
  const memoryReason = memoryInjected
    ? '私有工作且你为负责人，本次对话会注入你的个人记忆（预览不回显内容）'
    : (wsVisibility !== 'private'
      ? '团队共享工作默认不注入个人私有记忆'
      : '当前查看者非负责人或未开启记忆注入，不注入个人私有记忆');
  return {
    workspace: pack.workspace,
    capability: pack.capability
      ? {
        key: pack.capability.key,
        name: pack.capability.name,
        version: pack.capability.version,
        skill_name: pack.capability.skill_name,
        instructions: String(pack.capability.instructions || '').slice(0, 3_000),
        checklist: String(pack.capability.checklist || '').slice(0, 2_000),
        skill_excerpt: String(pack.capability.skill_content || '').slice(0, 1_500),
        has_content: Boolean(pack.capability.instructions || pack.capability.checklist || pack.capability.skill_content),
        truncated: pack.capability.truncated,
        error: pack.capability.error || '',
      }
      : null,
    knowledge: pack.knowledge.map((item) => ({
      doc_id: item.doc_id,
      title: item.title,
      snippet: item.chunk_text.slice(0, 300),
      score: item.score,
      collection: item.collection,
    })),
    experiences: pack.experiences.map((item) => ({ id: item.id, title: item.title, summary: item.lesson.slice(0, 200) })),
    memory: {
      injected: memoryInjected,
      count: pack.memory.length,
      reason: memoryReason,
    },
    inputs: pack.inputs.map((item) => ({ id: item.id, kind: item.kind, name: item.name, ref: item.ref, excerpt: item.content.slice(0, 500) })),
    business: pack.business,
    recent_runs: pack.recent_runs,
    provenance: pack.provenance,
  };
}
