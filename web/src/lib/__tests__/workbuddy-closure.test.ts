import { describe, expect, it } from 'vitest';
import {
  dedupeThreadsById,
  filterDuplicateStageTexts,
  formatSkillChipText,
  isEmptyDraftChat,
  isInternalPlanFileName,
  parseChatMode,
  partitionInputRefs,
  shouldSuppressDeliverySummary,
  slashQueryOf,
  stripSlashToken,
  threadRelationLabel,
  toolDisplayLabel,
} from '../workbuddy-closure';

describe('workbuddy-closure 纯规则', () => {
  it('本机自动收集摘要一律不显示；旧截断摘要（≥115 字无句末标点）也不显示', () => {
    expect(shouldSuppressDeliverySummary('本机自动收集：小助手 本轮产出的 3 个文件')).toBe(true);
    const truncated = '这是一段被截断的半截话'.repeat(12); // 120 字，结尾无标点
    expect(Array.from(truncated).length).toBeGreaterThanOrEqual(115);
    expect(shouldSuppressDeliverySummary(truncated)).toBe(true);
    expect(shouldSuppressDeliverySummary(`${truncated}。`)).toBe(false);
    expect(shouldSuppressDeliverySummary('完成了 3 份交付，均已登记哈希。')).toBe(false);
    expect(shouldSuppressDeliverySummary('')).toBe(false);
  });

  it('技能 chip 文案：已带前缀原样用，否则补「技能：」', () => {
    expect(formatSkillChipText('技能 · 合同审查')).toBe('技能 · 合同审查');
    expect(formatSkillChipText('能力包 · 财务')).toBe('能力包 · 财务');
    expect(formatSkillChipText('合同审查')).toBe('技能：合同审查');
    expect(formatSkillChipText('')).toBe('技能');
  });

  it('skill_refs 与 input_refs 拆开', () => {
    const out = partitionInputRefs(['knowledge:doc1', 'skill:legal/review', 'skill:finance/close', 'knowledge:doc2', '']);
    expect(out.inputRefs).toEqual(['knowledge:doc1', 'knowledge:doc2']);
    expect(out.skillRefs).toEqual(['skill:legal/review', 'skill:finance/close']);
  });

  it('斜杠面板触发：只在开头或空白后的 / 触发，URL 不误触发', () => {
    expect(slashQueryOf('/')).toBe('');
    expect(slashQueryOf('/合同')).toBe('合同');
    expect(slashQueryOf('帮我看下 /合同')).toBe('合同');
    expect(slashQueryOf('https://example.com')).toBeNull();
    expect(slashQueryOf('普通文本')).toBeNull();
    expect(stripSlashToken('帮我看下 /合同')).toBe('帮我看下');
    expect(stripSlashToken('/合同')).toBe('');
  });

  it('chat_mode 兜底为 craft', () => {
    expect(parseChatMode('plan')).toBe('plan');
    expect(parseChatMode('ask')).toBe('ask');
    expect(parseChatMode('craft')).toBe('craft');
    expect(parseChatMode(undefined)).toBe('craft');
    expect(parseChatMode('unknown')).toBe('craft');
  });

  it('左栏关系标签与仅按 id 去重（同标题两条都保留）', () => {
    expect(threadRelationLabel({ kind: 'work', relation: 'main', workspace_id: 'ws1' })).toBe('主讨论');
    expect(threadRelationLabel({ kind: 'work', relation: 'subtask', workspace_id: 'ws1' })).toBe('子任务');
    expect(threadRelationLabel({ kind: 'work', relation: 'branch', workspace_id: 'ws1' })).toBe('分支');
    expect(threadRelationLabel({ kind: 'chat', relation: 'agent_direct' })).toBe('单独聊');
    expect(threadRelationLabel({ kind: 'chat' })).toBe('独立会话');
    expect(threadRelationLabel({ kind: 'chat', workspace_id: '' })).toBe('独立会话');
    expect(threadRelationLabel({ kind: 'chat', workspace_id: 'ws1', parent_chat_id: 'p1' })).toBe('分支');
    expect(threadRelationLabel({ kind: 'work', workspace_id: 'ws1', relation: 'agent_direct' })).toBe('单独聊');
    expect(threadRelationLabel({ kind: 'work', workspace_id: 'ws1', relation: 'main' })).toBe('主讨论');
    expect(threadRelationLabel({ kind: 'work', workspace_id: 'ws1', relation: 'subtask' })).toBe('子任务');
    expect(threadRelationLabel({ kind: 'work', workspace_id: 'ws1', relation: 'branch' })).toBe('分支');
    expect(threadRelationLabel({ kind: 'work', workspace_id: null })).toBe('独立会话');
    expect(threadRelationLabel({ relation_label: '主讨论', relation: 'branch' })).toBe('主讨论');
    expect(threadRelationLabel({ relation_label: '随便写的', kind: 'work', workspace_id: 'ws1', relation: 'subtask' })).toBe('子任务');
    const threads = [
      { id: 'c1', chat_id: 'c1', title: '新会话' },
      { id: 'c2', chat_id: 'c2', title: '新会话' },
      { id: 'c3', chat_id: 'c3', title: '已排除' },
    ];
    const out = dedupeThreadsById(threads, ['c3']);
    expect(out.map((item) => item.id)).toEqual(['c1', 'c2']);
  });

  it('过程区去重：≤100 字且紧邻 tool 相同/包含的阶段话隐藏，正文不动', () => {
    const items = [
      { type: 'text', id: 't1', text: '修改方案文件' },
      { type: 'tool', id: 'u1', tool: 'Write', label: '修改方案文件' },
      { type: 'text', id: 't2', text: '说明：修改方案文件。' },
      { type: 'text', id: 't3', text: '这是一段正常正文总结，不该被隐藏。' },
      { type: 'tool', id: 'u2', tool: 'Read', label: '读取正文总结' },
      { type: 'text', id: 't4', text: '完全无关的短句' },
      { type: 'tool', id: 'u3', tool: 'Read', label: '读取周报' },
      { type: 'text', id: 't5', text: '长'.repeat(101) },
    ];
    const out = filterDuplicateStageTexts(items);
    expect(out.map((item) => item.id)).toEqual(['u1', 't3', 'u2', 't4', 'u3', 't5']);
  });

  it('内部计划草稿文件改写成可读中文，项目文件仍用原标签', () => {
    expect(isInternalPlanFileName('C:\\Users\\x\\.claude\\plans\\claude-eager-tiger.md')).toBe(true);
    expect(isInternalPlanFileName('/home/x/.claude/plans/claude-123.md')).toBe(true);
    expect(isInternalPlanFileName('D:\\proj\\docs\\方案说明.md')).toBe(false);
    expect(toolDisplayLabel({ tool: 'Write', label: '修改 claude-eager-tiger.md', detail: 'C:\\Users\\x\\.claude\\plans\\claude-eager-tiger.md' }))
      .toBe('整理方案草稿（内部计划文件，不改项目文件）');
    expect(toolDisplayLabel({ tool: 'Write', label: '修改方案说明.md', detail: 'D:\\proj\\docs\\方案说明.md' })).toBe('修改方案说明.md');
    expect(toolDisplayLabel({ tool: 'Write', label: '修改 README.md', detail: 'C:\\proj\\plans\\normal.md' })).toBe('修改 README.md');
  });

  it('空会话判定：默认标题且无消息时间/预览才算空', () => {
    expect(isEmptyDraftChat({ title: '新会话', last_message_at: null, last_message_preview: '' })).toBe(true);
    expect(isEmptyDraftChat({ title: '新任务' })).toBe(true);
    expect(isEmptyDraftChat({ title: '新会话', last_message_at: '2026-12-28T10:00:00Z' })).toBe(false);
    expect(isEmptyDraftChat({ title: '新会话', last_message_preview: '你好' })).toBe(false);
    expect(isEmptyDraftChat({ title: '方案讨论' })).toBe(false);
  });
});