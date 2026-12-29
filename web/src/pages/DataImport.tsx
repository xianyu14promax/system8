import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { PageHead } from '../components/ui';
import { relativeTime } from '../lib/format';
import '../styles/dataops.css';

/**
 * 数据中台 · 导入：三种来源进同一个暂存区。
 * 示例批次必须显式标 source=seed-demo，页面上说明「不是真实语料」，不许冒充。
 */

type Row = {
  session_id: string;
  start_time?: string;
  end_time?: string;
  messages: Array<{ role: string; content: string }>;
};

type ImportBatch = {
  id: string;
  source: string;
  file_name: string;
  row_count: number;
  status: string;
  created_by: string;
  created_at: string;
};

function parsePaste(text: string): Row[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const messages = lines.map((line) => {
    const match = line.match(/^(客户|销售|客服|user|customer|sales|agent|assistant)\s*[：:]\s*(.+)$/i);
    if (!match) return null;
    const speaker = match[1];
    const role = /客户|user|customer/i.test(speaker) ? 'customer' : 'sales';
    return { role, content: match[2] };
  }).filter(Boolean) as Array<{ role: string; content: string }>;
  if (messages.length === 0) return [];
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:00+08:00`;
  return [{
    session_id: `paste_${now.getTime().toString(36)}`,
    start_time: stamp,
    end_time: stamp,
    messages,
  }];
}

function parseCsv(text: string): Row[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const header = lines[0].split(',').map((cell) => cell.trim().replace(/^"|"$/g, ''));
  const idx = (name: string) => header.findIndex((cell) => cell.toLowerCase() === name);
  const sessionAt = idx('session_id');
  const roleAt = idx('role');
  const contentAt = idx('content');
  if (sessionAt < 0 || roleAt < 0 || contentAt < 0) {
    throw new Error('CSV 需要表头 session_id,role,content（可选 start_time,end_time）');
  }
  const startAt = idx('start_time');
  const endAt = idx('end_time');
  const groups = new Map<string, Row>();
  for (const line of lines.slice(1)) {
    const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g)?.map((cell) => cell.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')) ?? [];
    const session = cells[sessionAt]?.trim();
    const content = cells[contentAt]?.trim();
    if (!session || !content) continue;
    const row = groups.get(session) ?? { session_id: session, messages: [], start_time: startAt >= 0 ? cells[startAt] : '', end_time: endAt >= 0 ? cells[endAt] : '' };
    row.messages.push({ role: cells[roleAt]?.trim() || 'customer', content });
    groups.set(session, row);
  }
  return [...groups.values()];
}

function parseJson(text: string): Row[] {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('JSON 需要是数组：每条含 session_id 与 messages');
  return parsed.map((row, index) => ({
    session_id: String(row.session_id ?? `json_${index + 1}`),
    start_time: row.start_time ?? '',
    end_time: row.end_time ?? '',
    messages: Array.isArray(row.messages) ? row.messages : [],
  })).filter((row) => row.messages.length > 0);
}

export function DataImport() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'paste' | 'file' | 'batch'>('paste');
  const [paste, setPaste] = useState('');
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [parseError, setParseError] = useState('');
  const [done, setDone] = useState<{ batch: ImportBatch; inserted: number; skipped: number } | null>(null);

  const imports = useQuery({
    queryKey: ['data-imports'],
    queryFn: ({ signal }) => api.get<{ items: ImportBatch[] }>('/api/v1/data/imports', signal),
  });

  const submit = useMutation({
    mutationFn: (body: { source: string; file_name?: string; rows?: Row[] }) =>
      api.post<{ batch: ImportBatch; inserted: number; skipped: number; demo: boolean }>('/api/v1/data/import', body),
    onSuccess: (data) => {
      setDone({ batch: data.batch, inserted: data.inserted, skipped: data.skipped ?? 0 });
      setParseError('');
      void queryClient.invalidateQueries({ queryKey: ['data-imports'] });
      void queryClient.invalidateQueries({ queryKey: ['data-overview'] });
      void queryClient.invalidateQueries({ queryKey: ['data-staging'] });
    },
    onError: (err) => setParseError(String((err as Error).message)),
  });

  const preview = useMemo(() => rows.slice(0, 5), [rows]);

  const doPaste = () => {
    setParseError('');
    const parsed = parsePaste(paste);
    if (parsed.length === 0) {
      setParseError('没认出说话人。每行写成「客户：……」或「销售：……」。');
      return;
    }
    setRows(parsed);
    setFileName('');
  };

  const onFile = async (file: File | null) => {
    if (!file) return;
    setParseError('');
    try {
      const text = await file.text();
      const parsed = file.name.toLowerCase().endsWith('.json') ? parseJson(text) : parseCsv(text);
      if (parsed.length === 0) throw new Error('文件里没有可用的会话');
      setRows(parsed);
      setFileName(file.name);
    } catch (err) {
      setRows([]);
      setParseError(String((err as Error).message));
    }
  };

  return (
    <div className="page dop-page">
      <PageHead
        title="导入会话"
        crumb={[{ label: 'System 8' }, { label: '数据空间' }, { label: '导入' }]}
        actions={<Link className="dop-btn" to="/data">返回概览</Link>}
      />

      <div className="dop-tabs" role="tablist" aria-label="导入来源">
        <button type="button" aria-pressed={tab === 'paste'} onClick={() => setTab('paste')}>粘贴一段对话</button>
        <button type="button" aria-pressed={tab === 'file'} onClick={() => setTab('file')}>上传 JSON · CSV</button>
        <button type="button" aria-pressed={tab === 'batch'} onClick={() => setTab('batch')}>选择已有批次</button>
      </div>

      {tab === 'paste' && (
        <div className="dop-panel">
          <label className="field-label">每行一句，说话人写在最前面</label>
          <textarea
            className="dop-code"
            style={{ width: '100%', minHeight: 180, border: '1px solid var(--line, #dcd9d2)', borderRadius: 8, padding: 10 }}
            placeholder={'客户：基础班多少钱？\n销售：现在活动价，报名送资料包。\n客户：有点贵，能便宜点吗？'}
            value={paste}
            onChange={(event) => setPaste(event.target.value)}
          />
          <p className="dop-hint">清洗（价格、手机号、微信号脱敏）在「处理下一批」时做，原文会原样保留。</p>
          <div className="dop-actions">
            <button type="button" className="dop-btn" onClick={doPaste}>解析预览</button>
            <button
              type="button"
              className="dop-btn dop-btn--primary"
              disabled={rows.length === 0 || submit.isPending}
              onClick={() => submit.mutate({ source: 'paste', file_name: '', rows })}
            >
              确认导入 {rows.length > 0 ? `（${rows.length} 条）` : ''}
            </button>
          </div>
        </div>
      )}

      {tab === 'file' && (
        <div className="dop-panel">
          <label className="field-label">上传文件</label>
          <input type="file" accept=".json,.csv" onChange={(event) => void onFile(event.target.files?.[0] ?? null)} />
          <details className="dop-hint">
            <summary>文件格式说明</summary>
            JSON：<span className="dop-code">[{"{"}"session_id":"…","start_time":"…","end_time":"…","messages":[{"{"}"role":"customer","content":"…"{"}"}]{"}"}]</span>
            <br />
            CSV 表头：<span className="dop-code">session_id,role,content</span>（可选 start_time,end_time；同一 session_id 的多行合并成一个会话）
          </details>
          <div className="dop-actions">
            <button
              type="button"
              className="dop-btn dop-btn--primary"
              disabled={rows.length === 0 || submit.isPending}
              onClick={() => submit.mutate({ source: 'upload', file_name: fileName, rows })}
            >
              确认导入 {rows.length > 0 ? `（${rows.length} 条）` : ''}
            </button>
          </div>
        </div>
      )}

      {tab === 'batch' && (
        <div className="dop-panel">
          <table className="dop-table">
            <thead>
              <tr><th>批次</th><th>来源</th><th>文件</th><th>条数</th><th>导入人</th><th>时间</th></tr>
            </thead>
            <tbody>
              {(imports.data?.items ?? []).map((batch, index) => (
                <tr key={batch.id}>
                  <td>第 {index + 1} 批</td>
                  <td>{batch.source === 'seed-demo' ? '示例批次' : batch.source === 'paste' ? '粘贴导入' : '上传文件'}</td>
                  <td>{batch.file_name || '—'}</td>
                  <td>{batch.row_count}</td>
                  <td>{batch.created_by}</td>
                  <td>{relativeTime(batch.created_at)}</td>
                </tr>
              ))}
              {(imports.data?.items ?? []).length === 0 && (
                <tr><td colSpan={6} className="dop-hint">还没有导入批次。</td></tr>
              )}
            </tbody>
          </table>
          <p className="dop-hint">
            批次只存统计（来源、条数、导入人、时间），不存原始对话；要从同一来源再导一批，请用「粘贴」或「上传」。
          </p>
          <div className="dop-actions">
            <button
              type="button"
              className="dop-btn"
              disabled={submit.isPending}
              onClick={() => submit.mutate({ source: 'seed-demo', file_name: 'seed-demo.json' })}
            >
              导入示例批次
            </button>
          </div>
          <div className="dop-warn">这是示例批次，不是真实语料。登录后点「导入示例批次」才会写入三条示例会话。</div>
        </div>
      )}

      {parseError && <div className="dop-error">{parseError}</div>}

      {preview.length > 0 && (
        <div className="dop-preview">
          <div className="field-label">导入前预览（前 {preview.length} 条，共 {rows.length} 条）</div>
          {preview.map((row, index) => (
            <div className="dop-preview-row" key={`${row.session_id}-${index}`}>
              <div><b>{row.session_id}</b> · {row.messages.length} 句</div>
              <div className="dop-hint">{row.messages.map((message) => `${message.role === 'customer' ? '客户' : '销售'}：${message.content}`).join(' / ')}</div>
            </div>
          ))}
        </div>
      )}

      {done && (
        <div className="dop-done">
          已导入 {done.inserted} 条到暂存区（批次 <span className="dop-code">{done.batch.id}</span>，来源 {done.batch.source}）。
          {done.skipped > 0 && ` 另有 ${done.skipped} 条已在暂存区里，按「同 session_id + 同原文」判重跳过，没有重复入库。`}
          <Link className="dop-link" to="/data" style={{ marginLeft: 8 }}>回概览去处理这一批 →</Link>
        </div>
      )}
    </div>
  );
}

