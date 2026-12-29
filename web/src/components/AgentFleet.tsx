import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { Collaboration, WorkspaceSummary } from '../lib/types';
import { runtimeLabel } from '../lib/format';
import { StatusDot, type DotTone } from './ui';

export interface FleetTab {
  id: string;
  title: string;
}

export interface FleetEntry {
  key: string;
  agentName: string;
  runtime: string;
  workspaceId: string;
  workspaceTitle: string;
  task: string;
  tone: DotTone;
  since: string | null;
  fixedElapsed?: number;
}

function elapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

function buildEntries(list: WorkspaceSummary[], collabs: Array<{ id: string; data: Collaboration | null }>): FleetEntry[] {
  const entries: FleetEntry[] = [];
  const ordered = [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  let used = 0;
  for (const ws of ordered) {
    if (used >= 8) break;
    if (!['active', 'paused', 'submitted'].includes(ws.status)) continue;
    const collab = collabs.find((row) => row.id === ws.id)?.data;
    if (!collab) continue;
    const live = collab.runs.some((run) => run.status === 'running' || run.status === 'paused');
    if (ws.status !== 'submitted' && !live && collab.pending_commands.length === 0 && !collab.handoffs.some((h) => h.state === 'offered')) continue;
    used += 1;
    const submitted = ws.status === 'submitted';
    const nodeTitle = (nodeId: string) => collab.nodes.find((node) => node.node_id === nodeId)?.title ?? '';
    const agentOf = (agentId: string) => collab.agents.find((agent) => agent.id === agentId);
    const busy = new Set<string>();

    for (const run of collab.runs) {
      if (run.status !== 'running' && run.status !== 'paused') continue;
      const agent = agentOf(run.agent_id);
      const name = run.agent_name || agent?.name || run.agent_id;
      const task = nodeTitle(run.node_id) || ws.title;
      busy.add(run.agent_id);
      entries.push({
        key: `run-${run.id}`, agentName: name, runtime: agent?.runtime ?? '', workspaceId: ws.id,
        workspaceTitle: ws.title, task, tone: run.status === 'running' ? 'running' : 'hold', since: run.started_at,
      });
    }
    if (submitted) {
      const latest = collab.runs.filter((run) => run.status === 'completed' && run.finished_at)
        .sort((a, b) => b.finished_at.localeCompare(a.finished_at))[0];
      if (latest) {
        const agent = agentOf(latest.agent_id);
        entries.push({
          key: `run-${latest.id}`, agentName: latest.agent_name || agent?.name || latest.agent_id,
          runtime: agent?.runtime ?? '', workspaceId: ws.id, workspaceTitle: ws.title,
          task: nodeTitle(latest.node_id) || ws.title, tone: 'done', since: latest.finished_at,
          fixedElapsed: Math.max(0, Date.parse(latest.finished_at) - Date.parse(latest.started_at)),
        });
      }
      continue;
    }

    for (const handoff of collab.handoffs) {
      if (handoff.state !== 'offered') continue;
      const agent = agentOf(handoff.to_agent_id);
      busy.add(handoff.to_agent_id);
      entries.push({
        key: `handoff-${handoff.id}`, agentName: agent?.name ?? handoff.to_agent_id, runtime: agent?.runtime ?? '',
        workspaceId: ws.id, workspaceTitle: ws.title, task: '交接待接收', tone: 'hold', since: handoff.created_at,
      });
    }

    if (collab.pending_commands.length > 0) {
      const holder = collab.pending_commands[0];
      entries.push({
        key: `cmd-${holder.id}`, agentName: '指令队列', runtime: '', workspaceId: ws.id,
        workspaceTitle: ws.title, task: `${collab.pending_commands.length} 条待确认`, tone: 'hold', since: holder.created_at ?? null,
      });
    }

    for (const agent of collab.agents) {
      if (busy.has(agent.id)) continue;
      const lastRun = [...collab.runs].reverse().find((run) => run.agent_id === agent.id);
      if (lastRun && lastRun.status === 'completed' && lastRun.finished_at) {
        entries.push({
          key: `run-${lastRun.id}`, agentName: agent.name, runtime: agent.runtime, workspaceId: ws.id,
          workspaceTitle: ws.title, task: nodeTitle(lastRun.node_id) || ws.title, tone: 'done',
          since: lastRun.finished_at,
          fixedElapsed: Math.max(0, Date.parse(lastRun.finished_at) - Date.parse(lastRun.started_at)),
        });
        continue;
      }
      entries.push({
        key: `agent-${agent.id}`, agentName: agent.name, runtime: agent.runtime, workspaceId: ws.id,
        workspaceTitle: ws.title, task: ws.next_step?.title ?? ws.title, tone: 'idle', since: null,
      });
    }
  }
  const order: Record<DotTone, number> = { running: 0, hold: 1, idle: 2, done: 3, fail: 4 };
  const sorted = entries.sort((a, b) => order[a.tone] - order[b.tone] || (a.since ?? '').localeCompare(b.since ?? ''));
  let idleShown = 0;
  return sorted.filter((entry) => {
    if (entry.tone !== 'idle') return true;
    idleShown += 1;
    return idleShown <= 4;
  });
}

const GROUP_TITLE: Array<{ tone: DotTone; label: string }> = [
  { tone: 'running', label: '运行中' },
  { tone: 'hold', label: '待你处理' },
  { tone: 'idle', label: '空闲' },
  { tone: 'done', label: '已完成' },
];

export function AgentFleet({
  onOpen,
  onCreate,
}: {
  onOpen: (tab: FleetTab) => void;
  onCreate: (title: string) => Promise<void>;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [creating, setCreating] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [saving, setSaving] = useState(false);

  const fleet = useQuery({
    queryKey: ['agent-fleet'],
    queryFn: async () => {
      const list = await api.get<{ items: WorkspaceSummary[] }>('/api/v1/workspaces');
      const candidates = list.items
        .filter((ws) => (ws.context?.agents?.length ?? 0) > 0 || ['active', 'paused', 'ready'].includes(ws.status))
        .slice(0, 12);
      const collabs = await Promise.all(candidates.map(async (ws) => {
        try {
          const data = await api.get<Collaboration>(`/api/v1/workspaces/${encodeURIComponent(ws.id)}/collaboration`);
          return { id: ws.id, data };
        } catch {
          return { id: ws.id, data: null };
        }
      }));
      return buildEntries(list.items, collabs);
    },
    refetchInterval: 15000,
    staleTime: 5000,
  });

  const entries = fleet.data ?? [];
  const hasRunning = useMemo(() => entries.some((entry) => entry.tone === 'running'), [entries]);

  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const submitCreate = async () => {
    const title = draftTitle.trim();
    if (!title || saving) return;
    setSaving(true);
    try {
      await onCreate(title);
      setDraftTitle('');
      setCreating(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="s8-fleet" aria-label="Agent 运行台">
      <div className="s8-fleet-head">
        <span className="s8-fleet-title">Agent 运行台</span>
        <button type="button" className="s8-fleet-new" onClick={() => setCreating((open) => !open)} aria-label="新建工作">
          + 新建
        </button>
      </div>

      {creating && (
        <div className="s8-fleet-create">
          <input
            className="s8-fleet-input"
            value={draftTitle}
            autoFocus
            placeholder="工作标题"
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submitCreate();
              if (event.key === 'Escape') setCreating(false);
            }}
          />
          <button type="button" className="s8-fleet-save" onClick={() => void submitCreate()} disabled={saving || !draftTitle.trim()}>
            {saving ? '建立中…' : '建立'}
          </button>
        </div>
      )}

      <div className="s8-fleet-list">
        {GROUP_TITLE.map((group) => {
          const rows = entries.filter((entry) => entry.tone === group.tone);
          if (rows.length === 0) return null;
          return (
            <div className="s8-fleet-group" key={group.tone}>
              <div className="s8-fleet-group-head">
                <StatusDot tone={group.tone} label={group.label} />
                <span className="s8-fleet-count">{rows.length}</span>
              </div>
              {rows.map((row) => {
                const ms = row.fixedElapsed ?? (row.since ? now - Date.parse(row.since) : 0);
                return (
                  <button
                    key={row.key}
                    type="button"
                    className="s8-fleet-row"
                    onClick={() => onOpen({ id: row.workspaceId, title: row.workspaceTitle })}
                    title={`${row.workspaceTitle} · ${row.task}`}
                  >
                    <span className="s8-fleet-line1">
                      <StatusDot tone={row.tone} />
                      <span className="s8-fleet-name">{row.agentName}</span>
                      {row.runtime ? <span className="s8-fleet-runtime">{runtimeLabel[row.runtime] ?? row.runtime}</span> : null}
                    </span>
                    <span className="s8-fleet-line2">
                      <span className="s8-fleet-task">{row.task}</span>
                      {row.tone === 'hold'
                        ? <span className="s8-fleet-hold">待你确认</span>
                        : row.tone === 'running'
                          ? <span className="s8-fleet-time">{elapsed(ms)}</span>
                          : null}
                    </span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
      {entries.length === 0 && !fleet.isLoading && (
        <div className="s8-fleet-empty">
          <button type="button" className="s8-fleet-row s8-fleet-row-empty" onClick={() => setCreating(true)}>+ 新建</button>
        </div>
      )}
    </section>
  );
}
