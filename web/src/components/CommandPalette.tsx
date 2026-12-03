import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { CapabilitySummary, KnowledgeSearchResult, ResultSummary } from '../lib/types';

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [q, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 30);
    } else {
      setQ('');
    }
  }, [open]);

  const capabilities = useQuery({
    queryKey: ['palette-capabilities', q],
    queryFn: ({ signal }) => api.get<{ total: number; items: CapabilitySummary[] }>(`/api/v1/capabilities?q=${encodeURIComponent(q)}`, signal),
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

  if (!open) return null;

  const capItems = capabilities.data?.items ?? [];
  const knowledgeItems = knowledge.data?.items ?? [];
  const resultItems = results.data?.items ?? [];
  const nothing = q.trim().length > 0 && !capabilities.isLoading && !knowledge.isLoading && capItems.length === 0 && knowledgeItems.length === 0 && resultItems.length === 0;

  return (
    <div className="palette" role="dialog" aria-modal="true" aria-label="全局检索" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="palette-panel">
        <input
          ref={inputRef}
          className="palette-input"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          placeholder="检索能力包、知识与交付编号…"
          aria-label="全局检索关键词"
          onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}
        />
        <div className="palette-results">
          {q.trim().length === 0 && (
            <div className="notice" style={{ margin: '12px 20px 16px' }}>
              输入关键词后会同时检索能力包、知识库与交付记录。检索走真实 API，结果按当前身份 ACL 过滤。
            </div>
          )}
          {capItems.length > 0 && (
            <>
              <div className="palette-group">能力包 · {capItems.length}</div>
              {capItems.map((item) => (
                <Link key={`cap-${item.name}`} to={`/capabilities/${item.name}`} className="palette-item" onClick={onClose}>
                  <span>{item.name} <span className="muted small">{item.description}</span></span>
                  <span className="palette-kind">{item.acquired ? '已获取' : '未获取'} · v{item.version}</span>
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
                  <span className="palette-kind">{item.source}</span>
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
                  <span className="palette-kind">{item.visibility} · {item.artifact_count} 产物</span>
                </Link>
              ))}
            </>
          )}
          {nothing && (
            <div className="notice" style={{ margin: '12px 20px 16px' }}>
              没有匹配结果。检索范围只包含当前身份可见的资产与交付。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
