import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useSession, useWorkspaces } from '../lib/queries';
import { relativeTime, visibilityLabel, workspaceStatusLabel } from '../lib/format';
import type { CapDiscoveryItem, KnowledgeSearchResult, ResultSummary } from '../lib/types';

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [q, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const session = useSession();
  const canPublish = Boolean(session.data?.identity.scopes.includes('capability:publish'));

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 30);
    } else {
      setQ('');
    }
  }, [open]);

  const capabilities = useQuery({
    queryKey: ['palette-capabilities', q],
    queryFn: ({ signal }) => api.get<{ total: number; items: CapDiscoveryItem[] }>(`/api/v1/capabilities?q=${encodeURIComponent(q)}`, signal),
    enabled: open && q.trim().length > 0,
  });

  const knowledge = useQuery({
    queryKey: ['palette-knowledge', q],
    queryFn: ({ signal }) => api.get<KnowledgeSearchResult>(`/api/v1/knowledge/search?q=${encodeURIComponent(q)}&page_size=4`, signal),
    enabled: open && q.trim().length > 0,
  });

  const results = useQuery({
    queryKey: ['palette-results', q],
    queryFn: ({ signal }) => api.get<{ total: number; items: ResultSummary[] }>(`/api/v1/results?q=${encodeURIComponent(q)}&limit=4`, signal),
    enabled: open && q.trim().length > 1,
  });

  const works = useWorkspaces();
  const workItems = q.trim().length > 1
    ? (works.data?.items ?? []).filter((item) => `${item.title} ${item.goal}`.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 4)
    : [];

  if (!open) return null;

  const capItems = capabilities.data?.items ?? [];
  const knowledgeItems = knowledge.data?.items ?? [];
  const resultItems = results.data?.items ?? [];
  const nothing = q.trim().length > 0 && !capabilities.isLoading && !knowledge.isLoading && capItems.length === 0 && knowledgeItems.length === 0 && resultItems.length === 0 && workItems.length === 0;
  const quickGroups: Array<{ title: string; items: Array<{ to: string; label: string; hint: string }> }> = [
    {
      title: '任务',
      items: [
        { to: '/', label: '任务', hint: '说清要交出的结果' },
        { to: '/tasks', label: '全部任务', hint: '工作与对话线程' },
        { to: '/inbox', label: '收件箱', hint: '需要你处理、Agent 动态与通知' },
        { to: '/automation', label: '自动化', hint: '定时与触发规则' },
      ],
    },
    {
      title: '资料',
      items: [
        { to: '/data/knowledge', label: '知识库', hint: '文档、检索与源文件' },
        { to: '/data/assets', label: '资产库', hint: '指标与口径' },
        { to: '/data', label: '数据中台', hint: '导入、导出与批次处理' },
        { to: '/collab/parties', label: '关系方', hint: '客户与供应商档案' },
        { to: '/collab/contracts', label: '合同', hint: '合同与履行状态' },
        { to: '/memory', label: '记忆', hint: '个人与团队记忆' },
        { to: '/experience', label: '经验', hint: '可复用的经验记录' },
      ],
    },
    {
      title: '连接',
      items: [
        { to: '/models', label: '模型', hint: '供应商与默认模型' },
        { to: '/capabilities', label: '能力目录', hint: '可用能力与版本' },
        { to: '/capabilities/mine', label: '我的能力', hint: '已获取与安装状态' },
        ...(canPublish ? [{ to: '/publisher', label: '发布者工作台', hint: '能力版本、草稿与反馈' }] : []),
        { to: '/agents', label: '客户端连接', hint: '已连接的 Agent 客户端' },
        { to: '/gateway', label: '本地服务', hint: '本机网关与运行环境' },
        { to: '/agent', label: '连接诊断', hint: '接入参数、工具与诊断' },
        { to: '/connect', label: '这台电脑', hint: '本机连接与状态' },
      ],
    },
    {
      title: '治理',
      items: [
        { to: '/collab/team', label: '团队协作', hint: '成员、分工与共享' },
        { to: '/identity', label: '身份与权限', hint: '登录身份、令牌与权限' },
        { to: '/governance', label: '治理体检', hint: '系统检查与待处理项' },
        { to: '/audit', label: '审计日志', hint: '操作记录' },
      ],
    },
  ];;

  return (
    <div className="palette" role="dialog" aria-modal="true" aria-label="全局搜索" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="palette-panel">
        <input
          ref={inputRef}
          className="palette-input"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          placeholder="搜索工作、能力、知识、消息与交付…"
          aria-label="全局搜索关键词"
          onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}
        />
        <div className="palette-results">
          {q.trim().length === 0 && (
            <>
              <div className="notice" style={{ margin: '12px 20px 8px' }}>
                输入关键词，搜索工作、能力、知识、消息与交付；也可以直接跳到下面的常用页面。
              </div>
              {quickGroups.map((group) => (
                <div key={group.title}>
                  <div className="palette-group">{group.title}</div>
                  {group.items.map((item) => (
                    <Link key={item.to} to={item.to} className="palette-item" onClick={onClose}>
                      <span>{item.label}</span>
                      <span className="palette-kind">{item.hint}</span>
                    </Link>
                  ))}
                </div>
              ))}
            </>
          )}
          {workItems.length > 0 && (
            <>
              <div className="palette-group">工作 · {workItems.length}</div>
              {workItems.map((item) => (
                <Link key={item.id} to={`/tasks/${item.id}`} className="palette-item" onClick={onClose}>
                  <span>{item.title} <span className="muted small">{item.goal}</span></span>
                  <span className="palette-kind">{workspaceStatusLabel[item.status] ?? item.status} · {item.artifact_count} 产物 · {relativeTime(item.updated_at ?? item.created_at)}</span>
                </Link>
              ))}
            </>
          )}
          {capItems.length > 0 && (
            <>
              <div className="palette-group">能力包 · {capItems.length}</div>
              {capItems.map((item) => (
                <Link key={`cap-${item.name}`} to={`/capabilities/${item.name}`} className="palette-item" onClick={onClose}>
                  <span>{item.name} <span className="muted small">{item.description}</span></span>
                  <span className="palette-kind">{item.acquired ? '已获取' : '未获取'} · v{item.current_version}</span>
                </Link>
              ))}
            </>
          )}
          {knowledgeItems.length > 0 && (
            <>
              <div className="palette-group">知识 · {knowledgeItems.length}</div>
              {knowledgeItems.map((item) => (
                <Link key={item.chunk_id} to={`/knowledge/${item.doc_id}`} className="palette-item" onClick={onClose}>
                  <span>{item.title} <span className="muted small">{item.heading ?? item.collection}</span></span>
                  <span className="palette-kind">{item.source} · v{item.version} · {visibilityLabel[item.visibility] ?? item.visibility}</span>
                </Link>
              ))}
            </>
          )}
          {resultItems.length > 0 && (
            <>
              <div className="palette-group">交付 · {resultItems.length}</div>
              {resultItems.map((item) => (
                <Link key={item.id} to={`/deliveries/${encodeURIComponent(item.id)}`} className="palette-item" onClick={onClose}>
                  <span>{item.task} <span className="mono tiny muted">{item.run_id}</span></span>
                  <span className="palette-kind">{visibilityLabel[item.visibility] ?? item.visibility} · {item.artifact_count} 产物 · {relativeTime(item.created_at)}</span>
                </Link>
              ))}
            </>
          )}
          {nothing && (
            <div className="notice" style={{ margin: '12px 20px 16px' }}>
              没有找到匹配的内容，换个词试试。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
