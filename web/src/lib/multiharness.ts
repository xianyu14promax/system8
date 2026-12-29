import type { ChatHarness, ChatHarnessModelInfo, ChatMember, ChatPermission } from './queries';

export const HARNESS_ORDER: ChatHarness[] = ['claude', 'codex', 'opencode', 'hermes', 'openclaw'];
export const HARNESS_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
};

export const HARNESS_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

export function harnessLabelOf(harness?: string, fallback?: string): string {
  if (harness && HARNESS_LABELS[harness]) return HARNESS_LABELS[harness];
  return fallback || harness || '';
}

/** 发言头部的引擎小标签：按真实 harness 取名称，不拿作者名猜 Claude。 */
export function engineHintOf(name: string, harness?: string, label?: string): string {
  const text = harnessLabelOf(harness, label);
  if (!text) return '';
  return (name || '').toLowerCase().includes(text.toLowerCase()) ? '' : text;
}

export function permissionNoteOf(harness?: string, permission: ChatPermission = 'read-only'): string {
  const workspace = permission === 'workspace';
  switch (harness) {
    case 'claude':
      return workspace ? '文件修改自动进行，外部命令先问你' : '不修改文件，命令按需询问';
    case 'codex':
      return workspace ? '需要授权的操作在对话里问你' : '只读模式，禁止修改文件';
    case 'opencode':
      return workspace ? '写入和命令操作在对话里问你' : '只读模式，禁止修改文件';
    case 'hermes':
      return workspace ? '直接执行修改，不逐条弹审批' : '仅启用只读能力，不改文件';
    case 'openclaw':
      return workspace ? '直接执行修改，不逐条弹审批' : '只读模式，通过会话规则约束，不逐条弹审批';
    default:
      return workspace ? '可改工作区' : '只读';
  }
}

export function validateHarnessModel(harness: string | undefined, value: string): boolean {
  const model = String(value ?? '').trim();
  if (!model) return true;
  if (harness === 'claude') return /^[a-zA-Z0-9._-]{1,64}$/.test(model);
  return HARNESS_MODEL_RE.test(model);
}

export type ResolvedModelControl = {
  options: Array<{ key: string; label: string }>;
  defaultModel: string;
  supportsCustom: boolean;
  current: string;
};

export function resolveCliModelControl(
  member: Pick<ChatMember, 'harness' | 'model'>,
  detail: { claude_model_options?: Array<{ key: string; label: string }>; claude_default_model?: string; harness_models?: Record<string, ChatHarnessModelInfo> } | undefined,
): ResolvedModelControl {
  const harness = String(member.harness || '');
  if (harness === 'claude') {
    const options = detail?.claude_model_options ?? [];
    return {
      options,
      defaultModel: detail?.claude_default_model || '',
      supportsCustom: false,
      current: String(member.model || ''),
    };
  }
  const info = detail?.harness_models?.[harness];
  const options = Array.isArray(info?.options) ? info.options.map((o) => ({ key: String(o.key), label: String(o.label || o.key) })) : [];
  return {
    options,
    defaultModel: String(info?.default_model || ''),
    supportsCustom: info?.supports_custom !== false || options.length === 0,
    current: String(member.model || ''),
  };
}

export function cliModelPatchBody(memberId: string, model: string): { memberId: string; model: string } {
  return { memberId, model: String(model ?? '').trim() };
}