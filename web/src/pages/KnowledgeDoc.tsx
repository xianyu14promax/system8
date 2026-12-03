import { Link, useParams } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, CopyButton } from '../components/ui';
import { Markdown } from '../components/markdown';
import { useKnowledgeDoc } from '../lib/queries';
import { formatDate, visibilityLabel } from '../lib/format';

export function KnowledgeDocPage() {
  const { docId = '' } = useParams();
  const doc = useKnowledgeDoc(docId);

  if (doc.isLoading) return <div className="page"><Loading /></div>;
  if (doc.isError) return <div className="page"><ErrorState error={doc.error} retry={() => doc.refetch()} /></div>;
  if (!doc.data) return <div className="page"><Loading /></div>;
  const data = doc.data;

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '知识', to: '/knowledge' }, { label: data.title }]}
        title={data.title}
        lede={`来源 ${data.source} · ${data.chunks.length} 个片段。正文由服务端按 ACL 读取后返回，不经过前端拼接。`}
        meta={[
          { label: '集合', value: data.collection },
          { label: '可见性', value: visibilityLabel[data.visibility] ?? data.visibility },
          { label: '归属', value: data.owner ?? data.team ?? '公司' },
          { label: '版本', value: data.version },
          { label: '更新', value: formatDate(data.updated_at) },
        ]}
        actions={<CopyButton value={data.source} label="复制源路径" />}
      />

      <Section index="01" title="正文" note={`${data.chunks.length} 个片段`}>
        <Markdown text={data.body} />
      </Section>

      <Section index="02" title="来源与版本" note="可追溯到源文件">
        <div className="split">
          <div className="stack">
            <span className="tag">完整内容哈希</span>
            <span className="mono small" style={{ overflowWrap: 'anywhere' }}>{data.content_hash}</span>
            <span className="notice">版本号是内容哈希前 12 位，任何内容变化都会改变版本，无法静默漂移。</span>
          </div>
          <div className="stack">
            <span className="tag">片段结构</span>
            {(data.chunks ?? []).map((chunk) => (
              <div key={chunk.seq} className="row-between small">
                <span className="mono tiny">{String(chunk.seq).padStart(2, '0')} {chunk.heading ?? '（无小标题）'}</span>
                <span className="mono tiny muted">{chunk.chars} 字</span>
              </div>
            ))}
          </div>
        </div>
        <div className="row" style={{ marginTop: 16 }}>
          <Link className="btn btn-sm" to="/knowledge">返回知识目录</Link>
        </div>
      </Section>
    </>
  );
}
