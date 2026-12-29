import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, CopyButton } from '../components/ui';
import { Markdown } from '../components/markdown';
import { useKnowledgeDoc } from '../lib/queries';
import { ApiError } from '../lib/api';
import { formatDate, visibilityLabel } from '../lib/format';

export function KnowledgeDocPage() {
  const { docId = '' } = useParams();
  const doc = useKnowledgeDoc(docId);
  const [activeHeading, setActiveHeading] = useState('');

  const headings = useMemo(() => parseHeadings(doc.data?.body ?? ''), [doc.data?.body]);

  useEffect(() => {
    if (!doc.data) return;
    const headingEls = Array.from(document.querySelectorAll('.md h2, .md h3, .md h4'));
    const onScroll = () => {
      let current = '';
      for (const el of headingEls) {
        const rect = el.getBoundingClientRect();
        if (rect.top <= 140) current = el.textContent ?? '';
        else break;
      }
      setActiveHeading(current);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [doc.data]);

  if (doc.isLoading) return <div className="page"><Loading /></div>;
  if (doc.isError) {
    const missing = doc.error instanceof ApiError && doc.error.status === 404;
    return (
      <div className="page">
        {missing ? (
          <div className="stack" style={{ maxWidth: 460, paddingTop: 24 }}>
            <h1 className="display page-title">找不到这份文档</h1>
            <div className="small soft">文档不存在、已被移出知识库，或当前身份无权读取。</div>
            <div className="mono tiny muted">{docId}</div>
            <div className="row" style={{ marginTop: 8 }}>
              <Link className="btn" to="/data/knowledge">返回知识库</Link>
            </div>
          </div>
        ) : (
          <ErrorState error={doc.error} retry={() => doc.refetch()} />
        )}
      </div>
    );
  }
  if (!doc.data) {
    if (!doc.isFetched) return <div className="page"><Loading /></div>;
    return (
      <div className="page">
        <div className="stack" style={{ maxWidth: 460, paddingTop: 24 }}>
          <h1 className="display page-title">找不到这份文档</h1>
          <div className="small soft">文档不存在、已被移出知识库，或当前身份无权读取。</div>
          <div className="mono tiny muted">{docId}</div>
          <div className="row" style={{ marginTop: 8 }}>
            <Link className="btn" to="/data/knowledge">返回知识库</Link>
          </div>
        </div>
      </div>
    );
  }
  const data = doc.data;

  const jumpTo = (text: string) => {
    const headingEls = Array.from(document.querySelectorAll('.md h2, .md h3, .md h4'));
    const el = headingEls.find((node) => node.textContent === text);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '数据' }, { label: '知识库', to: '/data/knowledge' }, { label: data.title }]}
        title={data.title}
        lede={`来源 ${data.source} · ${data.chunks.length} 个片段。`}        actions={<CopyButton value={data.source} label="复制源路径" />}
      />

      <div className="split" style={{ alignItems: 'start' }}>
        <div className="stack-lg" style={{ minWidth: 0 }}>
          <Section index="01" title="正文" note={`${data.chunks.length} 个片段`}>
            <Markdown text={data.body} />
          </Section>

          <Section index="02" title="来源与版本">
            <div className="split">
              <div className="stack">
                <span className="tag">完整内容哈希</span>
                <span className="mono small" style={{ overflowWrap: 'anywhere' }}>{data.content_hash}</span>
              </div>
              <div className="stack">
                <span className="tag">片段结构</span>
                {(data.chunks ?? []).map((chunk) => (
                  <div key={chunk.seq} className="row-between small">
                    <span className="mono tiny">{String(chunk.seq).padStart(2, '0')} {chunk.heading ?? '（无小标题）'}</span>
                    <span className="mono tiny muted">{chunk.chars} 字 · 召回 {chunk.recall_count ?? 0} 次</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="row" style={{ marginTop: 16 }}>
              <Link className="btn btn-sm" to="/data/knowledge">返回知识目录</Link>
            </div>
          </Section>
        </div>

        <aside aria-label="文档属性" style={{ position: 'sticky', top: 16, minWidth: 0 }}>
          <section className="di-sec">
            <h4>属性</h4>
            <div className="di-row"><span>可见性</span><b>{visibilityLabel[data.visibility] ?? data.visibility}</b></div>
            <div className="di-row"><span>集合</span><b>{data.collection}</b></div>
            <div className="di-row"><span>状态</span><b>{data.state === 'disabled' ? '已停用' : data.state === 'archived' ? '已归档' : '可用'}</b></div>
            <div className="di-row"><span>召回</span><b>{data.recall_count ?? 0} 次</b></div>
            <div className="di-row"><span>版本</span><b className="mono">v{data.version}</b></div>
            <div className="di-row"><span>更新时间</span><b>{formatDate(data.updated_at)}</b></div>
            <div className="di-row"><span>团队</span><b>{data.team ?? '个人'}</b></div>
            <div className="di-row"><span>归属</span><b>{data.owner ?? '公司'}</b></div>
            <div className="di-row"><span>来源</span><b className="mono" style={{ overflowWrap: 'anywhere' }}>{data.source}</b></div>
          </section>

          {headings.length > 0 && (
            <section className="di-sec">
              <h4>目录</h4>
              <nav aria-label="正文目录">
                {headings.map((heading, index) => (
                  <button
                    key={`${heading.text}-${index}`}
                    type="button"
                    className="data-text-btn"
                    style={{
                      display: 'block',
                      width: '100%',
                      padding: '5px 0 5px',
                      paddingLeft: (heading.level - 1) * 12,
                      textAlign: 'left',
                      fontSize: heading.level >= 3 ? 10 : 11,
                      color: activeHeading === heading.text ? 'var(--app-brand)' : 'var(--app-text-2)',
                    }}
                    onClick={() => jumpTo(heading.text)}
                  >
                    {heading.text}
                  </button>
                ))}
              </nav>
            </section>
          )}
        </aside>
      </div>    </>
  );
}

function parseHeadings(body: string): Array<{ level: number; text: string }> {
  const out: Array<{ level: number; text: string }> = [];
  for (const line of String(body ?? '').split('\n')) {
    const match = line.match(/^(#{1,4})\s+(.*)$/);
    if (match) out.push({ level: match[1].length, text: match[2].trim() });
  }
  return out;
}
