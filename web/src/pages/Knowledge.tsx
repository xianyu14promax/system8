import { useDeferredValue, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { HubTabs } from '../components/HubTabs';
import { useKnowledgeCollections, useKnowledgeDocuments, useKnowledgeSearch } from '../lib/queries';
import { formatDate, visibilityLabel } from '../lib/format';

const MODES = [
  { value: 'hybrid', label: '混合（RRF）' },
  { value: 'keyword', label: '关键词（FTS5）' },
  { value: 'vector', label: '向量（本地词法）' },
];

export function Knowledge() {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('hybrid');
  const [collection, setCollection] = useState('');
  const deferred = useDeferredValue(query);

  const collections = useKnowledgeCollections();
  const docs = useKnowledgeDocuments(collection);
  const search = useKnowledgeSearch(deferred, collection, mode);

  const searching = deferred.trim().length > 0;

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '知识' }]}
        title="知识"
        lede="公司、团队与个人知识库。检索先按 ACL 过滤文档，再返回片段；每条结果都能追到源文件与版本。"
        meta={[
          { label: '接口', value: 'knowledge_search / v1' },
          { label: '文档', value: docs.data ? `${docs.data.total} 篇` : '—' },
          { label: '集合', value: collections.data ? `${collections.data.items.length} 个` : '—' },
        ]}
      />
      <div style={{ paddingTop: 18 }}><HubTabs current="knowledge" /></div>

      <Section index="01" title="检索" note="local-hash-trigram-v1 · 词法向量，非语义模型">
        <div className="search-line">
          <div className="field">
            <label className="field-label" htmlFor="knowledge-q">检索词</label>
            <input
              id="knowledge-q"
              className="input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="例如：内容团队 SOP、待收登记、验收证据"
              autoComplete="off"
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="knowledge-mode">检索模式</label>
            <select id="knowledge-mode" className="select" value={mode} onChange={(event) => setMode(event.target.value)}>
              {MODES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </div>
          <div className="field">
            <span className="field-label">集合</span>
            <select className="select" value={collection} onChange={(event) => setCollection(event.target.value)} aria-label="集合过滤">
              <option value="">全部可见集合</option>
              {(collections.data?.items ?? []).map((item) => (
                <option key={item.collection} value={item.collection}>{item.collection}（{item.docs}）</option>
              ))}
            </select>
          </div>
        </div>

        {searching && (
          <div className="stack" style={{ marginTop: 18 }}>
            {search.isLoading && <Loading label="检索知识库" />}
            {search.isError && <ErrorState error={search.error} retry={() => search.refetch()} />}
            {search.data && (
              <>
                <div className="row-between small">
                  <span className="mono tiny muted">
                    {search.data.total} 个片段 · 模式 {search.data.mode} · 模型 {search.data.vector_model}
                  </span>
                  {search.data.has_more && <span className="tiny muted">还有更多结果，缩小关键词可提高精度</span>}
                </div>
                {search.data.items.length === 0 && (
                  <Empty title="没有命中片段" body="换一个更短的关键词，或取消集合过滤。检索不会跨出当前身份可见的文档。" />
                )}
                {search.data.items.map((hit) => (
                  <div className="hit" key={hit.chunk_id}>
                    <div className="hit-head">
                      <Link className="hit-title" to={`/knowledge/${hit.doc_id}`}>{hit.title}</Link>
                      {hit.heading && <span className="small muted">/ {hit.heading}</span>}
                      <span className="chips">
                        {hit.retrieval.map((source) => <span className="chip" key={source}>{source}</span>)}
                      </span>
                      <span className="mono tiny muted" style={{ marginLeft: 'auto' }}>score {hit.score}</span>
                    </div>
                    <div className="hit-snippet">{hit.snippet}</div>
                    <div className="hit-source">{hit.source} · v{hit.version} · {visibilityLabel[hit.visibility] ?? hit.visibility}</div>
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </Section>

      {!searching && (
        <Section index="02" title="文档目录" note={docs.data ? `${docs.data.total} 篇` : undefined}>
          {docs.isLoading && <Loading />}
          {docs.isError && <ErrorState error={docs.error} retry={() => docs.refetch()} />}
          {docs.data && docs.data.items.length === 0 && <Empty title="没有可见文档" body="当前身份没有可读取的知识文档。" />}
          {docs.data && docs.data.items.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>标题</th><th>集合</th><th>可见性</th><th>版本</th><th>更新时间</th></tr></thead>
                <tbody>
                  {docs.data.items.map((doc) => (
                    <tr key={doc.doc_id}>
                      <td>
                        <Link to={`/knowledge/${doc.doc_id}`} className="stack" style={{ gap: 2 }}>
                          <span className="strong">{doc.title}</span>
                          <span className="mono tiny muted">{doc.source}</span>
                        </Link>
                      </td>
                      <td className="mono tiny">{doc.collection}</td>
                      <td className="small">{visibilityLabel[doc.visibility] ?? doc.visibility}</td>
                      <td className="mono tiny">{doc.version}</td>
                      <td className="mono tiny muted">{formatDate(doc.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      )}
    </>
  );
}
