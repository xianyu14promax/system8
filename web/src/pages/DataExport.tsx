import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { PageHead } from '../components/ui';
import { relativeTime } from '../lib/format';
import '../styles/dataops.css';

/**
 * 数据中台 · 导出：一次带条件的取数，不是一个下载按钮。
 * 格式 × 质量门槛 × 分类 × 来源，四个条件决定这一批导出包含哪些会话；
 * 每次导出写 export_batches 留痕（谁、什么条件、多少条、校验和）。
 */

const FORMATS: Array<[string, string, string]> = [
  ['sharegpt', 'ShareGPT', '多轮对话，LLaMA-Factory 直接用'],
  ['alpaca', 'Alpaca', '指令微调：instruction / input / output'],
  ['openai', 'OpenAI Chat (.jsonl)', '一行一条 messages'],
  ['jsonl', 'JSONL（通用）', '一行一条问答对，带分类与评分'],
  ['rag', 'RAG 知识库 (.csv)', '问答对 CSV，给检索库用'],
];

const CATEGORIES: Array<[string, string]> = [
  ['sales', '销售话术'],
  ['course', '课程咨询'],
  ['objection', '异议处理'],
  ['deal', '成交转化'],
  ['followup', '客户跟进'],
  ['qa', '问答'],
  ['knowledge', '知识分享'],
];

type Preview = {
  count: number;
  format: string;
  min_quality: string;
  categories: string[];
  source_scope: string;
  sample: string;
  sample_rows: Array<{ question: string; answer: string; category: string; score: number; session_id: string }>;
};

type ExportBatch = {
  id: string;
  format: string;
  min_quality: string;
  categories: string[];
  source_scope: string;
  item_count: number;
  checksum: string;
  file_name: string;
  created_by: string;
  created_at: string;
};

export function DataExport() {
  const [sourceScope, setSourceScope] = useState<'all' | 'ai_only'>('all');
  const [format, setFormat] = useState('sharegpt');
  const [minQuality, setMinQuality] = useState<'high' | 'medium' | 'low'>('medium');
  const [categories, setCategories] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [done, setDone] = useState<ExportBatch | null>(null);

  const previewQuery = useMemo(() => {
    const params = new URLSearchParams({ format, min_quality: minQuality, source_scope: sourceScope });
    if (categories.length > 0) params.set('categories', categories.join(','));
    return params.toString();
  }, [format, minQuality, sourceScope, categories]);

  const preview = useQuery({
    queryKey: ['data-export-preview', previewQuery],
    queryFn: ({ signal }) => api.get<Preview>(`/api/v1/data/export/preview?${previewQuery}`, signal),
  });

  const batches = useQuery({
    queryKey: ['data-exports'],
    queryFn: ({ signal }) => api.get<{ items: ExportBatch[] }>('/api/v1/data/exports', signal),
  });

  const run = useMutation({
    mutationFn: () => api.post<ExportBatch>('/api/v1/data/export', {
      format,
      min_quality: minQuality,
      categories,
      source_scope: sourceScope,
    }),
    onSuccess: (data) => {
      setDone(data);
      setError('');
      void batches.refetch();
    },
    onError: (err) => setError(String((err as Error).message)),
  });

  return (
    <div className="page dop-page">
      <PageHead
        title="导出训练数据"
        crumb={[{ label: 'System 8' }, { label: '数据空间' }, { label: '导出' }]}
        actions={<Link className="dop-btn" to="/data">返回概览</Link>}
      />

      <div className="dop-groups">
        <section className="dop-group">
          <h3>1. 数据来源</h3>
          <label>
            <input type="radio" name="scope" checked={sourceScope === 'all'} onChange={() => setSourceScope('all')} />
            全部数据（人工订正 + 机器生成）
          </label>
          <label>
            <input type="radio" name="scope" checked={sourceScope === 'ai_only'} onChange={() => setSourceScope('ai_only')} />
            仅 AI 生成（人没改过的那部分）
            <small>只取 human 列全空、直接用机器版本的会话</small>
          </label>
        </section>

        <section className="dop-group">
          <h3>2. 导出格式</h3>
          {FORMATS.map(([key, label, note]) => (
            <label key={key}>
              <input type="radio" name="format" checked={format === key} onChange={() => setFormat(key)} />
              {label}
              <small>{note}</small>
            </label>
          ))}
        </section>

        <section className="dop-group">
          <h3>3. 最低质量要求</h3>
          <label>
            <input type="radio" name="quality" checked={minQuality === 'high'} onChange={() => setMinQuality('high')} />
            高质量（≥8 分，完整对话）
          </label>
          <label>
            <input type="radio" name="quality" checked={minQuality === 'medium'} onChange={() => setMinQuality('medium')} />
            中等（≥6 分，有价值问答）
          </label>
          <label>
            <input type="radio" name="quality" checked={minQuality === 'low'} onChange={() => setMinQuality('low')} />
            低质量（不设门槛，基础问答）
          </label>
        </section>

        <section className="dop-group">
          <h3>4. 内容分类（可多选，不选 = 全部分类）</h3>
          {CATEGORIES.map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={categories.includes(key)}
                onChange={() => setCategories((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))}
              />
              {label}
            </label>
          ))}
        </section>
      </div>

      <div className="dop-export-bar">
        <button
          type="button"
          className="dop-btn dop-btn--primary"
          disabled={run.isPending || (preview.data?.count ?? 0) === 0}
          onClick={() => run.mutate()}
        >
          {run.isPending ? '导出中…' : `导出 ${preview.data?.count ?? 0} 条`}
        </button>
        <span className="dop-hint">
          {preview.isFetching
            ? '正在按当前条件取数…'
            : preview.isError
              ? `取不到条件预览：${String((preview.error as Error)?.message ?? '')}`
              : `当前条件命中 ${preview.data?.count ?? 0} 条已通过会话`}
        </span>
      </div>

      {error && <div className="dop-error">导出失败：{error}</div>}

      {preview.data && preview.data.count > 0 && (
        <div className="dop-preview-box">
          <div className="field-label">按当前条件的样例（前 3 条，框内滚动；导出文件是完整内容）</div>
          <pre className="dop-raw" style={{ marginTop: 8 }}>{preview.data.sample}</pre>
        </div>
      )}
      {preview.data && preview.data.count === 0 && (
        <p className="dop-hint">当前条件没有命中任何已通过会话。放宽质量门槛或分类，或先去概览页审核几条。</p>
      )}

      {done && (
        <div className="dop-done">
          导出完成：{done.item_count} 条 · 格式 {done.format} · 门槛 {done.min_quality} · 来源 {done.source_scope === 'ai_only' ? '仅 AI 生成' : '全部'}
          <br />
          批次 <span className="dop-code">{done.id}</span> · 校验和 <span className="dop-code">{done.checksum.slice(0, 16)}…</span>
          <br />
          <a className="dop-link" href={`/api/v1/data/export/${encodeURIComponent(done.id)}/file`}>下载 {done.file_name}</a>
        </div>
      )}

      <div className="dop-panel" style={{ marginTop: 16 }}>
        <h3 style={{ margin: '0 0 10px', fontSize: 13 }}>最近导出批次（留痕：谁、什么条件、多少条、校验和）</h3>
        <table className="dop-table">
          <thead>
            <tr><th>批次</th><th>格式</th><th>门槛</th><th>来源</th><th>分类</th><th>条数</th><th>校验和</th><th>导出人</th><th>时间</th><th>文件</th></tr>
          </thead>
          <tbody>
            {(batches.data?.items ?? []).map((batch) => (
              <tr key={batch.id}>
                <td className="dop-code">{batch.id}</td>
                <td>{batch.format}</td>
                <td>{batch.min_quality}</td>
                <td>{batch.source_scope === 'ai_only' ? '仅 AI' : '全部'}</td>
                <td>{batch.categories.length === 0 ? '全部' : batch.categories.length + ' 类'}</td>
                <td>{batch.item_count}</td>
                <td className="dop-code">{batch.checksum.slice(0, 10)}</td>
                <td>{batch.created_by}</td>
                <td>{relativeTime(batch.created_at)}</td>
                <td><a className="dop-link" href={`/api/v1/data/export/${encodeURIComponent(batch.id)}/file`}>下载</a></td>
              </tr>
            ))}
            {(batches.data?.items ?? []).length === 0 && (
              <tr><td colSpan={10} className="dop-hint">还没有导出记录。</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

