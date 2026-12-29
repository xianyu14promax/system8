import { describe, expect, it } from 'vitest';
import chatSrc from '../../pages/Chat.tsx?raw';
import homeSrc from '../../pages/Home.tsx?raw';
import connectionsSrc from '../../pages/AgentConnections.tsx?raw';
import localAgentsSrc from '../../components/LocalAgents.tsx?raw';
import syncCardSrc from '../../components/CrossEngineSyncCard.tsx?raw';
import {
  HARNESS_LABELS,
  HARNESS_ORDER,
  buildModelSelectOptions,
  cliModelPatchBody,
  engineHintOf,
  harnessLabelOf,
  permissionNoteOf,
  resolveCliModelControl,
  resolveModelSelectChange,
  validateHarnessModel,
} from '../multiharness';


describe('多引擎与审批同步 · 前端纯规则', () => {
  it('五家引擎顺序与显示名固定，标签不重复', () => {
    expect(HARNESS_ORDER).toEqual(['claude', 'codex', 'opencode', 'hermes', 'openclaw']);
    expect(HARNESS_LABELS.claude).toBe('Claude Code');
    expect(HARNESS_LABELS.codex).toBe('Codex');
    expect(HARNESS_LABELS.opencode).toBe('OpenCode');
    expect(HARNESS_LABELS.hermes).toBe('Hermes');
    expect(HARNESS_LABELS.openclaw).toBe('OpenClaw');
    expect(harnessLabelOf('codex')).toBe('Codex');
    expect(harnessLabelOf('unknown', '旧标签')).toBe('旧标签');
    expect(engineHintOf('小助手', 'codex')).toBe('Codex');
    expect(engineHintOf('Codex 助手', 'codex')).toBe('');
    expect(engineHintOf('Codex 助手', 'opencode')).toBe('OpenCode');
  });

  it('模型名校验：Claude 旧规则，其他引擎允许 / : @ 等 ID 字符，拒绝空格与注入', () => {
    expect(validateHarnessModel('claude', 'claude-sonnet-4-5')).toBe(true);
    expect(validateHarnessModel('claude', 'foo/bar:1')).toBe(false);
    expect(validateHarnessModel('codex', 'gpt-5.4-codex')).toBe(true);
    expect(validateHarnessModel('opencode', 'opencode/foo:1')).toBe(true);
    expect(validateHarnessModel('openclaw', 'provider/model@latest')).toBe(true);
    expect(validateHarnessModel('hermes', '模型 名字')).toBe(false);
    expect(validateHarnessModel('codex', '--dangerous')).toBe(false);
    expect(validateHarnessModel('codex', 'a;rm -rf')).toBe(false);
    expect(validateHarnessModel('codex', '')).toBe(true);
  });

  it('权限灰字说明按引擎与权限档位写实，不含彩色标签', () => {
    expect(permissionNoteOf('codex', 'workspace')).toContain('对话里问你');
    expect(permissionNoteOf('codex', 'read-only')).toContain('禁止修改文件');
    expect(permissionNoteOf('opencode', 'workspace')).toContain('对话里问你');
    expect(permissionNoteOf('opencode', 'read-only')).toContain('禁止修改文件');
    expect(permissionNoteOf('hermes', 'read-only')).toContain('只读');
    expect(permissionNoteOf('hermes', 'workspace')).toContain('不逐条弹审批');
    expect(permissionNoteOf('openclaw', 'workspace')).toContain('不逐条弹审批');
    expect(permissionNoteOf('openclaw', 'read-only')).toContain('只读');
    expect(permissionNoteOf('claude', 'workspace')).toContain('外部命令先问你');
    for (const h of HARNESS_ORDER) {
      expect(permissionNoteOf(h, 'read-only')).not.toContain('<');
      expect(permissionNoteOf(h, 'workspace')).not.toContain('undefined');
    }
  });

  it('模型下拉数据源：Claude 用 claude_model_options，非 Claude 用 harness_models 且支持自定义', () => {
    const claude = resolveCliModelControl(
      { harness: 'claude', model: '' },
      { claude_model_options: [{ key: 'claude-sonnet-4-5', label: 'Sonnet' }], claude_default_model: 'claude-sonnet-4-5' },
    );
    expect(claude.options.map((o) => o.key)).toEqual(['claude-sonnet-4-5']);
    expect(claude.supportsCustom).toBe(false);
    const codex = resolveCliModelControl(
      { harness: 'codex', model: 'gpt-5.4-codex' },
      { harness_models: { codex: { harness: 'codex', options: [{ key: 'gpt-5.4-codex', label: 'GPT-5.4 Codex' }], default_model: 'gpt-5.4-codex', supports_custom: true } } },
    );
    expect(codex.options.length).toBe(1);
    expect(codex.supportsCustom).toBe(true);
    expect(codex.current).toBe('gpt-5.4-codex');
    const empty = resolveCliModelControl({ harness: 'openclaw', model: '' }, { harness_models: {} });
    expect(empty.options).toEqual([]);
    expect(empty.supportsCustom).toBe(true);
    expect(cliModelPatchBody('m1', '  foo/bar:1  ')).toEqual({ memberId: 'm1', model: 'foo/bar:1' });
  });

  it('单一模型下拉：默认项 + 预设去重 + 当前自定义回显 + 自定义入口，切换不串草稿', () => {
    const mc = {
      options: [
        { key: 'gpt-5.4-codex', label: 'GPT-5.4 Codex' },
        { key: 'gpt-5.4-codex', label: '重复项' },
      ],
      defaultModel: 'gpt-5.4-codex',
      supportsCustom: true,
      current: '',
    };
    const options = buildModelSelectOptions(mc, 'my-provider/custom:1');
    expect(options.map((item) => item.kind)).toEqual(['default', 'preset', 'current-custom', 'custom-entry']);
    expect(options.map((item) => item.value)).toEqual(['', 'gpt-5.4-codex', 'my-provider/custom:1', '__custom__']);
    expect(resolveModelSelectChange('__custom__', 'my-provider/custom:1')).toEqual({ mode: 'edit', draft: 'my-provider/custom:1' });
    expect(resolveModelSelectChange('', 'old-draft')).toEqual({ mode: 'save', model: '', draft: '' });
  });
});

describe('多引擎与审批同步 · 页面接线守护', () => {
  it('Chat.tsx：非 Claude 模型下拉已解锁，支持自定义输入与串行保存，权限灰字接入', () => {
    const src = chatSrc;
    expect(src).toContain('resolveCliModelControl');
    expect(src).toContain('validateHarnessModel');
    expect(src).toContain('模型名不能包含空格或特殊符号');
    expect(src).toContain('chat-model-custom');
    expect(src).toContain('inspector-model-custom-');
    expect(src).toContain('permissionNoteOf(member.harness, member.permission)');
    expect(src).toContain('harnessLabelOf(member.harness, member.harness_label)');
    expect(src).toContain('modelQueueRef');
    expect(src).toContain('MemberModelControl');
    expect(src).toContain('buildModelSelectOptions');
    expect(src).toContain('resolveModelSelectChange');
    expect(src).toContain('chat-model-edit-row');
    expect(src).toContain('chat-model-single');
    expect(src).not.toContain('customModelDraft');
    expect(src).not.toContain('customModelOf');
    expect(src).not.toContain('chat-insp-select--disabled');
    expect(src).not.toContain("harness !== 'claude'");
    expect(src).not.toContain('跟随本机配置');
    expect(src).not.toContain('先修复本机安装');
    expect(src).toContain('启动未就绪');
  });

  it('Home.tsx：默认执行者读取 runtime.default_harness，不再硬编码 Claude', () => {
    const src = homeSrc;
    expect(src).toContain('useChatRuntime');
    expect(src).toContain('runtime.data?.default_harness');
    expect(src).toContain("kind: 'engine'");
    expect(src).toContain("selectedExecutor.kind === 'engine'");
    expect(src).not.toContain("harness: 'claude'");
  });

  it('连接页：挂接本机 Agent 管理（五引擎 + Hermes 未就绪灰显）与跨引擎同步卡片', () => {
    const page = connectionsSrc;
    expect(page).toContain("import { LocalAgentsPanel } from '../components/LocalAgents'");
    expect(page).toContain("import { CrossEngineSyncCard } from '../components/CrossEngineSyncCard'");
    expect(page).toContain('<LocalAgentsPanel />');
    expect(page).toContain('<CrossEngineSyncCard />');

    const agents = localAgentsSrc;
    expect(agents).toContain('useChatRuntime');
    expect(agents).toContain('disabled={!item.usable}');
    expect(agents).toContain('（启动未就绪）');
    expect(agents).toContain('local-agent-model');
    expect(agents).toContain('validateHarnessModel');
    expect(agents).toContain('workdir');

    const sync = syncCardSrc;
    expect(sync).toContain('HARNESS_ORDER');
    expect(sync).toContain('同步到已选引擎');
    expect(sync).toContain('从已选引擎移除 System8 同步项');
    expect(sync).toContain('恢复上次同步前备份');
    expect(sync).toContain('sync-engine-check-');
    expect(sync).toContain('sync-item-${engine.harness}-${key}');
    expect(sync).toContain('engine_items');
    expect(sync).toContain('sync-result-panel');
    expect(sync).toContain('useSyncStatus');
    expect(sync).toContain('useSyncRun');
  });
});
