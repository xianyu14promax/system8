/**
 * Work 唯一聚合：工作面 4 个主视图与旧 16 个 tab 别名的统一映射。
 * 历史链接（?tab=overview / accept / records / handoffs 等）一律确定性归一，不在地址栏保留脏 key。
 */
export type PaneKey = 'work' | 'inputs' | 'deliveries' | 'plan';

export const PANE_KEYS: readonly PaneKey[] = ['work', 'inputs', 'deliveries', 'plan'];

export const LEGACY_TAB_MAP: Record<string, PaneKey> = {
  overview: 'work',
  chat: 'work',
  records: 'work',
  refs: 'inputs',
  inputs: 'inputs',
  accept: 'deliveries',
  artifacts: 'deliveries',
  deliveries: 'deliveries',
  plan: 'plan',
  steps: 'plan',
  assignments: 'plan',
  handoffs: 'plan',
  executions: 'plan',
  collab: 'plan',
  collaboration: 'plan',
  events: 'plan',
};

export function normalizePane(raw: string | null | undefined): PaneKey {
  const value = String(raw ?? '').trim();
  if (!value) return 'work';
  if ((PANE_KEYS as readonly string[]).includes(value)) return value as PaneKey;
  return LEGACY_TAB_MAP[value] ?? 'work';
}

export function readPane(value: string | null | undefined): PaneKey {
  return normalizePane(value);
}

/**
 * 与 WorkSurface 的 patchPane 同源参数构造：切换 tab 时写入归一后的主 key，
 * 并清理只在特定交接上下文有意义的 assignment 参数，保留 result / send 等业务参数。
 */
export function patchPaneParams(source: URLSearchParams | string, nextKey: string): URLSearchParams {
  const params = new URLSearchParams(typeof source === 'string' ? source : source.toString());
  params.delete('assignment');
  params.set('tab', normalizePane(nextKey));
  return params;
}
