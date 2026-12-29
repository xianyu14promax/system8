/** WorkBuddy 对标收口的纯规则函数：集中在这里，便于单测与前后端口径一致。 */

export type WorkChatMode = 'craft' | 'plan' | 'ask';
export const WORK_CHAT_MODES: WorkChatMode[] = ['craft', 'plan', 'ask'];

export function parseChatMode(value: unknown): WorkChatMode {
  return value === 'plan' || value === 'ask' ? value : 'craft';
}

/**
 * 交付卡摘要是否应隐藏：
 * - 本机自动收集：… 是系统生成的机械摘要，不往卡片上贴；
 * - 老数据里被截断的半截话（≥115 字且没有句末标点）也不渲染。
 */
export function shouldSuppressDeliverySummary(raw: unknown): boolean {
  const text = String(raw ?? '').trim();
  if (!text) return false;
  if (text.startsWith('本机自动收集：')) return true;
  return Array.from(text).length >= 115 && !/[。！？.!?\n”」』）)]$/.test(text);
}

/** 用户气泡里的技能 chip 文案：name 已带「技能 · / 能力包 ·」前缀则原样用，否则补「技能：」。 */
export function formatSkillChipText(rawName: unknown): string {
  const name = String(rawName ?? '').trim();
  if (!name) return '技能';
  if (name.startsWith('技能') || name.startsWith('能力包')) return name;
  return `技能：${name}`;
}

/** 发送前把「技能引用(skill:…)」与「资料引用(knowledge:… 等)」拆开，分别走 skill_refs 与 input_refs。 */
export function partitionInputRefs(ids: string[]): { inputRefs: string[]; skillRefs: string[] } {
  const inputRefs: string[] = [];
  const skillRefs: string[] = [];
  for (const id of ids) {
    if (!id) continue;
    if (id.startsWith('skill:')) skillRefs.push(id);
    else inputRefs.push(id);
  }
  return { inputRefs, skillRefs };
}

/** 斜杠面板触发词：输入框里以 / 开头（或空白后跟 /）时返回 / 后的过滤词；否则返回 null。 */
export function slashQueryOf(draft: string): string | null {
  const match = /(^|\s)\/([^\s/]*)$/.exec(draft);
  return match ? match[2] : null;
}

/** 选中斜杠条目后把草稿里那截「/xxx」去掉，保留前面的正文。 */
export function stripSlashToken(draft: string): string {
  return draft.replace(/(^|\s)\/[^\s/]*$/, (_all, lead: string) => (lead ? ' ' : '')).replace(/\s+$/, '');
}

const RELATION_LABELS = ['主讨论', '分支', '子任务', '单独聊', '独立会话'];

export type ThreadRelationInput = {
  kind?: string;
  thread_kind?: string;
  workspace_id?: string | null;
  relation?: string;
  chat_id?: string;
  parent_chat_id?: string;
  main_chat_id?: string;
  relation_label?: string;
};

/** 左栏关系标签：主讨论 / 分支 / 子任务 / 单独聊 / 独立会话（与后端 relation_label 口径一致） */
export function threadRelationLabel(input: ThreadRelationInput): string {
  const given = String(input.relation_label || '').trim();
  if (RELATION_LABELS.includes(given)) return given;
  if (input.relation === 'agent_direct') return '单独聊';
  const threadKind = input.thread_kind || (input.kind === 'chat' ? 'chat' : 'task');
  if (threadKind === 'chat') {
    if (!input.workspace_id && !input.relation && !input.parent_chat_id) return '独立会话';
    return String(input.parent_chat_id || '').trim() ? '分支' : '独立会话';
  }
  if (!input.workspace_id && !input.relation) return '独立会话';
  if (input.main_chat_id && input.chat_id && String(input.chat_id) === String(input.main_chat_id)) return '主讨论';
  if (input.relation === 'main') return '主讨论';
  if (input.relation === 'subtask') return '子任务';
  return '分支';
}

/** 未发言的空会话（默认标题且没有任何消息）——左栏连点新建时复用，避免刷屏 */
export const EMPTY_CHAT_TITLES = ['新会话', '新任务'];
export function isEmptyDraftChat(input: { title?: unknown; last_message_at?: unknown; last_message_preview?: unknown }): boolean {
  const title = String(input.title ?? '').trim();
  if (!EMPTY_CHAT_TITLES.includes(title)) return false;
  if (String(input.last_message_at ?? '').trim()) return false;
  if (String(input.last_message_preview ?? '').trim()) return false;
  return true;
}

type ProcessLike = { type: string; text?: string; label?: string; tool?: string };

function normalizeDedupeText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, '')
    .replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '')
    .toLowerCase();
}

/**
 * 过程区去重：模型在工具调用前写的短阶段话，若与紧邻工具行的说明相同/互相包含，就从过程项里去掉这条 text，
 * 只保留工具行。绝不改正文（调用方先确定 bodyText，再对 processItems 调本函数）。
 */
export function filterDuplicateStageTexts<T extends ProcessLike>(items: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.type !== 'text') {
      out.push(item);
      continue;
    }
    const raw = String(item.text ?? '');
    const norm = normalizeDedupeText(raw);
    const charLen = Array.from(raw.trim()).length;
    if (!norm || charLen > 100) {
      out.push(item);
      continue;
    }
    const matchesPeer = (peer?: T): boolean => {
      if (!peer || peer.type !== 'tool') return false;
      const labelNorm = normalizeDedupeText(peer.label || peer.tool || '');
      if (!labelNorm) return false;
      if (labelNorm === norm) return true;
      const shorter = Math.min(labelNorm.length, norm.length);
      if (shorter < 6) return false;
      return labelNorm.includes(norm) || norm.includes(labelNorm);
    };
    if (matchesPeer(items[i - 1]) || matchesPeer(items[i + 1])) continue;
    out.push(item);
  }
  return out;
}

/** Claude CLI 在 plan 模式下写给自己看的内部计划草稿（claude-*.md），不该显示成「修改项目文件」 */
export function isInternalPlanFileName(raw: unknown): boolean {
  const text = String(raw ?? '');
  if (!text) return false;
  if (/(^|[\\/])claude-[a-z0-9-]+\.md(?=$|[\\/\s"'`)])/i.test(text)) return true;
  return /[\\/]plans[\\/]/i.test(text) && /claude-[a-z0-9-]+\.md/i.test(text);
}

export function toolDisplayLabel(item: { tool?: string; label?: string; detail?: string }): string {
  const label = String(item.label || item.tool || '工具调用');
  const tool = String(item.tool || '').toLowerCase();
  const raw = `${item.label || ''} ${item.detail || ''}`;
  const writeTool = ['write', 'edit', 'multiedit', 'notebookedit'].includes(tool) || /修改|写入/.test(label);
  if (writeTool && isInternalPlanFileName(raw)) return '整理方案草稿（内部计划文件，不改项目文件）';
  return label;
}

/** 左栏「全部会话」去重：只按 id 去重，绝不按标题（两个「新会话」各留一条）。 */
export function dedupeThreadsById<T extends { id: string; chat_id?: string; conversation_id?: string }>(items: T[], excludeIds: string[] = []): T[] {
  const seen = new Set<string>(excludeIds);
  const out: T[] = [];
  for (const item of items) {
    const chatId = String(item.chat_id || item.conversation_id || item.id || '');
    if (!chatId) continue;
    if (seen.has(chatId) || seen.has(item.id)) continue;
    seen.add(chatId);
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/**
 * 运行中/等审批时的兜底状态行是否显示：
 * 仅当没有正文、过程区没有任何可见步骤、且没有待确认审批卡时才显示。
 * 有工具步骤或挂着审批卡时，过程区/审批卡已经说明了当前状态，不再重复一行「● 修改 xxx」。
 */
export function shouldShowAgentLive(input: {
  status?: string | null;
  bodyText?: string | null;
  processItemCount: number;
  pendingApprovalCount: number;
}): boolean {
  return input.status === 'streaming' && !input.bodyText && input.processItemCount === 0 && input.pendingApprovalCount === 0;
}