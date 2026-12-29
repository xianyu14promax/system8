import { describe, expect, it } from 'vitest';
import { LEGACY_TAB_MAP, PANE_KEYS, normalizePane, patchPaneParams, readPane, type PaneKey } from '../work-pane';

describe('work-pane 收敛映射', () => {
  it('16 个旧 tab 别名全部精确映射到 4 个主值', () => {
    const expected: Record<string, PaneKey> = {
      overview: 'work',
      chat: 'work',
      records: 'work',
      refs: 'inputs',
      accept: 'deliveries',
      artifacts: 'deliveries',
      plan: 'plan',
      steps: 'plan',
      assignments: 'plan',
      handoffs: 'plan',
      executions: 'plan',
      collab: 'plan',
      collaboration: 'plan',
      events: 'plan',
      inputs: 'inputs',
      deliveries: 'deliveries',
    };
    expect(Object.keys(LEGACY_TAB_MAP).sort()).toEqual(Object.keys(expected).sort());
    for (const [legacy, target] of Object.entries(expected)) {
      expect(normalizePane(legacy)).toBe(target);
      expect(readPane(legacy)).toBe(target);
    }
  });

  it('4 个主值原样返回', () => {
    for (const key of PANE_KEYS) expect(normalizePane(key)).toBe(key);
  });

  it('空值与未知值兜底为 work，且不会产生未定义的页签', () => {
    expect(normalizePane(null)).toBe('work');
    expect(normalizePane(undefined)).toBe('work');
    expect(normalizePane('')).toBe('work');
    expect(normalizePane('   ')).toBe('work');
    expect(normalizePane('nonsense-tab')).toBe('work');
  });

  it('patchPaneParams 只写主 key、保留 result 等参数并清理 assignment', () => {
    const next = patchPaneParams(new URLSearchParams('tab=records&result=r_1&assignment=as_9&send=hi'), 'handoffs');
    expect(next.get('tab')).toBe('plan');
    expect(next.get('result')).toBe('r_1');
    expect(next.get('send')).toBe('hi');
    expect(next.get('assignment')).toBeNull();
    expect(next.getAll('tab')).toHaveLength(1);

    const fallback = patchPaneParams('tab=bogus', 'totally-unknown');
    expect(fallback.get('tab')).toBe('work');
  });
});
