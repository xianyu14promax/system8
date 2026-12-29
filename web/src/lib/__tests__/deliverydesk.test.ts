import { describe, expect, it } from 'vitest';
import { deliveryBadges, buildDeliveryDeskEntries } from '../deliverydesk';
import type { WorkspaceDelivery, WorkspaceExecution } from '../types';

const baseDelivery: WorkspaceDelivery = {
  id: 'd1', result_id: 'res_1', run_id: '', visibility: 'team', acceptance_status: 'not_run', created_at: '2026-12-26T00:00:00Z', revoked_at: '',
};

describe('deliverydesk honest badges', () => {
  it('手工提交有 result_id 但无执行记录时不标已执行', () => {
    const badges = deliveryBadges({ ...baseDelivery }, null, null, 3);
    const exec = badges.find((b) => b.key === 'execution')!;
    expect(exec.state).toBe('pending');
    expect(exec.text).toBe('无运行记录');
  });

  it('存在匹配 run_id 的执行记录时才标已执行', () => {
    const execution: WorkspaceExecution = { id: 'e1', workspace_id: 'w1', step_id: 's1', run_id: 'run_1', result_id: 'res_1', created_at: '' } as unknown as WorkspaceExecution;
    const badges = deliveryBadges({ ...baseDelivery, run_id: 'run_1' }, execution, null, 3);
    expect(badges.find((b) => b.key === 'execution')!.state).toBe('matched');
  });

  it('验证失败时质量显示验证未通过，即使 delivery 残留 verification_id 也不显示已验证', () => {
    const badges = deliveryBadges({ ...baseDelivery, verification_id: 'ver_old', verification_state: 'fail' }, null, null, 3);
    const q = badges.find((b) => b.key === 'quality')!;
    expect(q.state).toBe('rejected');
    expect(q.text).toBe('验证未通过');
  });

  it('人工覆盖显示 override 而不是 matched，且说明不等于验证通过', () => {
    const badges = deliveryBadges({ ...baseDelivery, verification_override: true, verification_state: 'missing' }, null, null, 3);
    const q = badges.find((b) => b.key === 'quality')!;
    expect(q.state).toBe('override');
    expect(q.text).toBe('人工覆盖');
    expect(q.detail).toContain('不等于验证通过');
  });

  it('验证过期时显示验证已过期，当前确有 pass 覆盖时才显示已验证', () => {
    const stale = deliveryBadges({ ...baseDelivery, verification_id: 'ver_1', verification_state: 'stale' }, null, null, 3);
    expect(stale.find((b) => b.key === 'quality')!.text).toBe('验证已过期');
    const pass = deliveryBadges({ ...baseDelivery, verification_id: 'ver_2', verification_state: 'pass' }, null, null, 3);
    expect(pass.find((b) => b.key === 'quality')!.state).toBe('matched');
  });

  it('buildDeliveryDeskEntries 不把空 run_id 匹配到空 run_id 的执行记录', () => {
    const entries = buildDeliveryDeskEntries([{
      id: 'w1', title: 't', status: 'open' as never, visibility: 'team', context: {},
      deliveries: [baseDelivery],
      executions: [{ id: 'e0', run_id: '', result_id: 'res_x' } as unknown as WorkspaceExecution],
    }], [{ id: 'res_1', decision: null } as never]);
    expect(entries[0].badges.find((b) => b.key === 'execution')!.state).toBe('pending');
  });
});