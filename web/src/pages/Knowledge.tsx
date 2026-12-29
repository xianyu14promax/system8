import { useDeferredValue, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { api } from '../lib/api';
import {
  useKnowledgeCollections,
  useKnowledgeDocuments,
  useKnowledgeSearch,
  useKnowledgeDoc,
} from '../lib/queries';
import { collectionName, fileName, formatDate, relativeTime, visibilityLabel } from '../lib/format';
import type { KnowledgeHit } from '../lib/types';
import '../styles/datakb.css';

const MODES = [
  { value: 'hybrid', label: '混合检索' },
  { value: 'keyword', label: '关键词（FTS5）' },
  { value: 'vector', label: '向量（本地词法）' },
];

const treeNodeStyle = (active: boolean): CSSProperties => ({
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 8,
  width: '100%',
  padding: '7px 10px',
  borderRadius: 5,
  border: '1px solid transparent',
  background: active ? '#fff' : 'transparent',
  borderColor: active ? '#dfe7ee' : 'transparent',
  cursor: 'pointer',
  textAlign: 'left',
  color: 'var(--app-text)',
});

const RETRIEVAL_LABEL: Record<string, string> = {
  vector: '语义',
  keyword: '关键词',
  bm25: '关键词',
  hybrid: '混合',
  title: '标题匹配',
};

const DOC_STATE_LABEL: Record<string, string> = {
  active: '可用',
  disabled: '已停用',
  archived: '已归档',
};

export function Knowledge() {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('hybrid');
  const [topK, setTopK] = useState(6);
  const [minScore, setMinScore] = useState(0);
  const [collection, setCollection] = useState('');
  const [docState, setDocState] = useState('');
  const [selectedDocId, setSelectedDocId] = useState('');
  const [selectedHitId, setSelectedHitId] = useState('');
  const deferred = useDeferredValue(query);

  const collections = useKnowledgeCollections();
  const docs = useKnowledgeDocuments(collection);
  const search = useKnowledgeSearch(deferred, collection, mode, topK, minScore);
  const docPreview = useKnowledgeDoc(selectedDocId);

  const setDocStatus = useMutation({
    mutationFn: (input: { docId: string; state: 'active' | 'disabled' | 'archived' }) =>
      api.post(`/api/v1/knowledge/documents/${encodeURIComponent(input.docId)}/state`, { state: input.state }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['knowledge-documents'] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-doc'] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-collections'] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-search'] });
    },
  });

  // 检索命中会写入片段召回次数，结果返回后刷新文档列表与预览里的计数。
  useEffect(() => {
    if (!search.data) return;
    void queryClient.invalidateQueries({ queryKey: ['knowledge-documents'] });
    void queryClient.invalidateQueries({ queryKey: ['knowledge-doc'] });
  }, [search.data, queryClient]);

  const searching = deferred.trim().length > 0;

  const hitById = useMemo(() => {
    const map = new Map<string, KnowledgeHit>();
    (search.data?.items ?? []).forEach((hit) => map.set(hit.chunk_id, hit));
    return map;
  }, [search.data]);
  const selectedHit = selectedHitId ? hitById.get(selectedHitId) ?? null : null;

  const pickDoc = (docId: string) => { setSelectedDocId(docId); setSelectedHitId(''); };
  const pickHit = (chunkId: string) => { setSelectedHitId(chunkId); setSelectedDocId(''); };

  const totalDocs = collections.data?.items.reduce((sum, item) => sum + item.docs, 0) ?? 0;
  const allDocItems = docs.data?.items ?? [];
  const visibleDocs = allDocItems.filter((item) => !docState || (item.state ?? 'active') === docState);
  const firstVisibleDocId = visibleDocs[0]?.doc_id ?? '';
  // 打开知识库默认预览第一篇文档，右栏不再是一块「未选择」的空框；检索命中时让位给命中片段。
  useEffect(() => {
    if (searching || selectedHitId) return;
    if (selectedDocId && visibleDocs.some((item) => item.doc_id === selectedDocId)) return;
    if (firstVisibleDocId) setSelectedDocId(firstVisibleDocId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, selectedHitId, selectedDocId, firstVisibleDocId]);
  const totalChunks = allDocItems.reduce((sum, item) => sum + (item.chunk_count ?? 0), 0);
  const collectionCount = collections.data?.items.length ?? 0;

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '数据' }, { label: '知识库' }]}
        title="知识库"
      />

      <section className="kb-overview" aria-label="知识库概况">
        <div className="kb-stat">
          <span>可见文档</span>
          <strong>{totalDocs || '—'}</strong>
        </div>
        <div className="kb-stat">
          <span>集合空间</span>
          <strong>{collectionCount || '—'}</strong>
        </div>
        <div className="kb-stat">
          <span>检索片段</span>
          <strong>{totalChunks || '—'}</strong>
        </div>
      </section>

      <Section index="01" title="检索测试">
        <div className="search-line kb-search-line">
          <div className="field">
            <label className="field-label" htmlFor="knowledge-q">检索词</label>
            <input
              id="knowledge-q"
              className="input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索知识片段"
              autoComplete="off"
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="knowledge-mode">检索模式</label>
            <select id="knowledge-mode" className="select" value={mode} onChange={(event) => setMode(event.target.value)}>
              {MODES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </div>
          <div className="field kb-search-narrow">
            <label className="field-label" htmlFor="knowledge-topk">Top K</label>
            <select id="knowledge-topk" className="select" value={topK} onChange={(event) => setTopK(Number(event.target.value))}>
              {[3, 6, 10, 20].map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </div>
          <div className="field kb-search-narrow">
            <label className="field-label" htmlFor="knowledge-score">最低相关度</label>
            <select id="knowledge-score" className="select" value={minScore} onChange={(event) => setMinScore(Number(event.target.value))}>
              <option value={0}>0（不过滤）</option>
              <option value={0.3}>0.3</option>
              <option value={0.5}>0.5</option>
              <option value={0.7}>0.7</option>
            </select>
          </div>
        </div>

        <div
          className="stack"
          style={{ marginTop: 18, display: 'grid', gridTemplateColumns: '216px minmax(0, 1fr) 320px', gap: 16, alignItems: 'start' }}
        >
          <nav aria-label="集合空间树" style={{ borderRight: '1px solid var(--app-border-subtle)', paddingRight: 12, minWidth: 0 }}>
            <div className="kicker" style={{ marginBottom: 6 }}>空间集合</div>
            <button type="button" style={treeNodeStyle(collection === '')} onClick={() => setCollection('')}>
              <span>全部可见集合</span>
              <span className="mono tiny muted">{totalDocs}</span>
            </button>
            {(collections.data?.items ?? []).map((item) => (
              <button
                key={item.collection}
                type="button"
                style={{ ...treeNodeStyle(collection === item.collection), paddingLeft: 20 }}
                onClick={() => setCollection(item.collection)}
              >
                <span className="tiny" style={{ overflowWrap: 'anywhere' }}>{collectionName(item.collection)}</span>
                <span className="mono tiny muted">{item.docs}</span>
              </button>
            ))}
          </nav>

          <div style={{ minWidth: 0 }}>
            {searching && (
              <>
                {search.isLoading && <Loading label="检索知识库" />}
                {search.isError && <ErrorState error={search.error} retry={() => search.refetch()} />}
                {search.data && (
                  <>
                    <div className="row-between small" style={{ marginBottom: 10 }}>
                      <span className="small muted">
                        {search.data.total} 个片段 · {search.data.mode === 'hybrid' ? '混合' : search.data.mode === 'vector' ? '语义' : '关键词'}
                        {' '}· Top {search.data.top_k ?? topK} · 阈值 {search.data.min_score ?? minScore}
                      </span>
                    </div>
                    {search.data.items.length === 0 && <Empty title="没有命中片段" />}
                    <div className="stack" style={{ gap: 10 }}>
                      {search.data.items.map((hit) => (
                        <button
                          key={hit.chunk_id}
                          type="button"
                          className={`data-row${selectedHitId === hit.chunk_id ? ' active' : ''}`}
                          style={{ width: '100%' }}
                          onClick={() => pickHit(hit.chunk_id)}
                        >
                          <span className="data-row-main">
                            <span className="data-row-title">{hit.title}</span>
                            <span className="data-row-snippet">{hit.snippet}</span>
                            <span className="data-row-meta">{collectionName(hit.collection)} · {fileName(hit.source)}</span>
                          </span>
                          <span className="data-row-side">
                            {hit.retrieval.map((source) => RETRIEVAL_LABEL[source] ?? source).join(' + ')}
                            <i className="kb-score">{hit.score.toFixed(2)}</i>
                          </span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}

            {!searching && (
              <>
                {docs.isLoading && <Loading />}
                {docs.isError && <ErrorState error={docs.error} retry={() => docs.refetch()} />}
                {docs.data && docs.data.items.length === 0 && <Empty title="没有可见文档" />}
                {docs.data && docs.data.items.length > 0 && (
                  <div className="stack" style={{ gap: 10 }}>
                    <div className="row-between kb-doc-toolbar">
                      <span className="kicker">文档列表 · {visibleDocs.length}/{allDocItems.length}</span>
                      <select
                        className="select kb-doc-filter"
                        value={docState}
                        onChange={(event) => setDocState(event.target.value)}
                        aria-label="按文档状态筛选"
                      >
                        <option value="">全部状态</option>
                        <option value="active">可用</option>
                        <option value="disabled">已停用</option>
                        <option value="archived">已归档</option>
                      </select>
                    </div>
                    {visibleDocs.length === 0 && <Empty title="当前状态下没有文档" body="切回全部状态查看。" />}
                    {visibleDocs.map((item) => {
                      const state = item.state ?? 'active';
                      return (
                        <div
                          key={item.doc_id}
                          className={`data-row kb-doc-row${selectedDocId === item.doc_id ? ' active' : ''}`}
                        >
                          <button
                            type="button"
                            className="kb-doc-pick"
                            onClick={() => pickDoc(item.doc_id)}
                          >
                            <span className="data-row-main">
                              <span className="data-row-title">
                                {item.title}
                                <span className={`kb-state kb-state--${state}`}>{DOC_STATE_LABEL[state] ?? state}</span>
                              </span>
                              <span className="data-row-meta">
                                {collectionName(item.collection)} · {fileName(item.source)} · {item.chunk_count ?? 0} 片段 · 召回 {item.recall_count ?? 0}
                              </span>
                            </span>
                            <span className="data-row-side">{relativeTime(item.updated_at)}</span>
                          </button>
                          <div className="kb-doc-actions">
                            {state !== 'active' && (
                              <button
                                type="button"
                                className="btn btn-sm btn-quiet"
                                disabled={setDocStatus.isPending}
                                onClick={() => setDocStatus.mutate({ docId: item.doc_id, state: 'active' })}
                              >
                                {state === 'archived' ? '恢复' : '启用'}
                              </button>
                            )}
                            {state === 'active' && (
                              <button
                                type="button"
                                className="btn btn-sm btn-quiet"
                                disabled={setDocStatus.isPending}
                                onClick={() => setDocStatus.mutate({ docId: item.doc_id, state: 'disabled' })}
                              >
                                停用
                              </button>
                            )}
                            {state !== 'archived' && (
                              <button
                                type="button"
                                className="btn btn-sm btn-quiet"
                                disabled={setDocStatus.isPending}
                                onClick={() => setDocStatus.mutate({ docId: item.doc_id, state: 'archived' })}
                              >
                                归档
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>

          <aside aria-label="片段预览" style={{ borderLeft: '1px solid var(--app-border-subtle)', paddingLeft: 16, minWidth: 0 }}>
            {selectedHit && (
              <div className="stack">
                <div className="row-between">
                  <span className="strong">{selectedHit.title}</span>
                  <Link className="mono tiny" to={`/data/knowledge/${selectedHit.doc_id}`}>全文 →</Link>
                </div>
                {selectedHit.heading && <div className="small muted">/ {selectedHit.heading}</div>}
                <div className="hit-snippet" style={{ whiteSpace: 'pre-wrap' }}>{selectedHit.snippet}</div>
                <div className="chips">
                  {selectedHit.retrieval.map((source) => <span className="chip" key={source}>{RETRIEVAL_LABEL[source] ?? source}</span>)}
                </div>
                <div className="small muted">
                  {fileName(selectedHit.source)} · 第 {selectedHit.version} 版 · {visibilityLabel[selectedHit.visibility] ?? selectedHit.visibility} · 相关度 {selectedHit.score.toFixed(2)}
                </div>
              </div>
            )}

            {!selectedHit && selectedDocId && (
              <>
                {docPreview.isLoading && <Loading label="读取文档预览" />}
                {docPreview.isError && <ErrorState error={docPreview.error} retry={() => docPreview.refetch()} />}
                {docPreview.data && (
                  <div className="stack">
                    <div className="row-between">
                      <span className="strong">{docPreview.data.title}</span>
                      <Link className="mono tiny" to={`/data/knowledge/${docPreview.data.doc_id}`}>全文 →</Link>
                    </div>
                    <div className="di-row"><span>集合</span><b>{docPreview.data.collection}</b></div>
                    <div className="di-row"><span>状态</span><b>{DOC_STATE_LABEL[docPreview.data.state ?? 'active'] ?? docPreview.data.state}</b></div>
                    <div className="di-row"><span>可见性</span><b>{visibilityLabel[docPreview.data.visibility] ?? docPreview.data.visibility}</b></div>
                    <div className="di-row"><span>分段</span><b>{docPreview.data.chunks.length} 个片段</b></div>
                    <div className="di-row"><span>召回</span><b>{docPreview.data.recall_count ?? 0} 次</b></div>
                    <div className="di-row"><span>版本</span><b className="mono">v{docPreview.data.version}</b></div>
                    <div className="di-row"><span>更新时间</span><b>{formatDate(docPreview.data.updated_at)}</b></div>
                    <div className="kb-chunk-head">分块结构</div>
                    <div className="kb-chunks">
                      {docPreview.data.chunks.map((chunk) => (
                        <div className="kb-chunk" key={chunk.seq}>
                          <span className="mono">#{chunk.seq + 1}</span>
                          <span className="kb-chunk-title">{chunk.heading || '正文'}</span>
                          <span className="kb-chunk-meta">{chunk.chars} 字 · 召回 {chunk.recall_count ?? 0}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            {!selectedHit && !selectedDocId && (
              <div className="data-preview-empty">未选择</div>
            )}
          </aside>
        </div>
      </Section>
    </>
  );
}


