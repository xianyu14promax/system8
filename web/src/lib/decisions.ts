import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import { api } from './api';
import { useAgent, useWorkspaces } from './queries';
import type { Collaboration, WorkspaceSummary } from './types';

export type Decision = {
  id: string;
  kind: '待验收' | '待处理' | '待接单' | '待授权';
  title: string;
  why: string;
  to: string;
};

export function collabHref(workspaceId: string, node?: { kind: string; id: string } | null) {
  const base = `/tasks/${encodeURIComponent(workspaceId)}?tab=collab`;
  return node ? `${base}&node=${node.kind}:${encodeURIComponent(node.id)}` : base;
}

/** 只判定三种人真的要动手的事；其余一律不进队列。 */
export function judge(ws: WorkspaceSummary, collab: Collaboration | undefined): Decision | null {
  const runs = collab?.runs ?? [];
  const latestRun = runs.length > 0 ? runs[runs.length - 1] : null;

  if (latestRun && latestRun.status === 'failed') {
    return {
      id: ws.id,
      kind: '待处理',
      title: ws.title,
      why: `${latestRun.agent_name || '未知 Agent'} 执行失败`,
      to: collabHref(ws.id, { kind: 'run', id: latestRun.id }),
    };
  }
  if (ws.status === 'paused') {
    return { id: ws.id, kind: '待处理', title: ws.title, why: '你暂停了这项工作', to: `/tasks/${ws.id}` };
  }
  if (collab?.workflow.requires_independent_verification) {
    const verifications = collab.verifications ?? [];
    const stale = verifications.find((item) => item.stale);
    if (stale) {
      return {
        id: ws.id,
        kind: '待验收',
        title: ws.title,
        why: '产物已变更 · 旧验证过期',
        to: collabHref(ws.id, { kind: 'verification', id: stale.id }),
      };
    }
    if (verifications.length === 0) {
      return { id: ws.id, kind: '待验收', title: ws.title, why: '产物已提交 · 等你给结论', to: `/tasks/${ws.id}?tab=accept` };
    }
  }
  const offered = (collab?.handoffs ?? []).find((item) => item.state === 'offered');
  if (offered) {
    const recipient = (collab?.agents ?? []).find((item) => (
      item.id === offered.to_agent_id || item.agent_id === offered.to_agent_id || item.agent_key === offered.to_agent_id
    ));
    return {
      id: ws.id,
      kind: '待接单',
      title: ws.title,
      why: `等 ${recipient?.name || offered.to_agent_id || 'Agent'} 接收交接`,
      to: collabHref(ws.id, { kind: 'handoff', id: offered.id }),
    };
  }
  return null;
}

/** 首页与收件箱共用：最近 8 件工作里需要当前身份动手的事。 */
export function useDecisions(limit = 8) {
  const workspaces = useWorkspaces();
  const agent = useAgent();
  const recent = (workspaces.data?.items ?? []).slice(0, limit);
  const collabQueries = useQueries({
    queries: recent.map((ws) => ({
      queryKey: ['ws-collab', ws.id],
      queryFn: ({ signal }) => api.get<Collaboration>(`/api/v1/workspaces/${encodeURIComponent(ws.id)}/collaboration`, signal),
      enabled: Boolean(ws.id),
      refetchInterval: false,
    })),
  });
  const decisions = useMemo(() => {
    const rows: Decision[] = [];
    recent.forEach((ws, index) => {
      const hit = judge(ws, collabQueries[index]?.data);
      if (hit) rows.push(hit);
    });
    const missing = (agent.data?.tools ?? []).filter((tool) => !tool.granted);
    if (missing.length > 0) {
      rows.push({
        id: 'auth',
        kind: '待授权',
        title: `${missing.length} 个工具缺权限`,
        why: '这些工具尚未对你授权',
        to: '/identity',
      });
    }
    return rows;
  }, [recent, collabQueries, agent.data]);

  return { decisions, recent, collabQueries, workspaces, agent };
}