import { describe, expect, it } from 'vitest';
import { shouldShowAgentLive } from '../workbuddy-closure';

// Chat 回合兜底状态行（[data-testid="chat-agent-live"]）显示条件：
// 有工具步骤或有 pending 审批卡时都不该再渲染底部重复的「● 修改 xxx」。
describe('Chat 运行中兜底状态行 chat-agent-live', () => {
  it('streaming + 有工具类型 processItems + 无正文：不渲染兜底状态行', () => {
    expect(shouldShowAgentLive({ status: 'streaming', bodyText: '', processItemCount: 1, pendingApprovalCount: 0 })).toBe(false);
  });

  it('streaming + processItems 为空 + 有 pending 审批卡 + 无正文：不渲染兜底状态行', () => {
    expect(shouldShowAgentLive({ status: 'streaming', bodyText: '', processItemCount: 0, pendingApprovalCount: 1 })).toBe(false);
  });

  it('streaming + processItems 为空 + 无 pending 审批 + 无正文：正常渲染兜底状态行', () => {
    expect(shouldShowAgentLive({ status: 'streaming', bodyText: '', processItemCount: 0, pendingApprovalCount: 0 })).toBe(true);
  });

  it('正文已出现、或状态不是 streaming：不渲染兜底状态行', () => {
    expect(shouldShowAgentLive({ status: 'streaming', bodyText: '正文已到', processItemCount: 0, pendingApprovalCount: 0 })).toBe(false);
    expect(shouldShowAgentLive({ status: 'done', bodyText: '', processItemCount: 0, pendingApprovalCount: 0 })).toBe(false);
  });
});