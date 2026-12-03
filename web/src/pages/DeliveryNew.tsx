import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { PageHead, Section } from '../components/ui';
import { useCapabilities } from '../lib/queries';
import { sha256File } from '../lib/sha256';
import { uploadCall } from '../lib/api';
import { bytes, visibilityLabel } from '../lib/format';
import { useToast } from '../components/toast';

type FileState = {
  file: File;
  sha256: string;
  status: 'hashing' | 'ready' | 'uploading' | 'done' | 'error';
  received: number;
};

type InitResponse = {
  upload_id: string;
  run_id: string;
  files: Array<{ file_id: string; path: string; size: number; sha256: string; received: number }>;
};

export function DeliveryNew() {
  const navigate = useNavigate();
  const toast = useToast();
  const capabilities = useCapabilities();

  const [runId, setRunId] = useState('');
  const [task, setTask] = useState('');
  const [agent, setAgent] = useState('');
  const [summary, setSummary] = useState('');
  const [visibility, setVisibility] = useState('private');
  const [acceptance, setAcceptance] = useState('not_run');
  const [acceptanceNotes, setAcceptanceNotes] = useState('');
  const [pack, setPack] = useState('solo-to-team@0.2.0');
  const [notes, setNotes] = useState('');
  const [files, setFiles] = useState<FileState[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState('');

  const addFiles = async (list: FileList | null) => {
    if (!list) return;
    const incoming = Array.from(list).slice(0, 30);
    const oversized = incoming.filter((file) => file.size > 50 * 1024 * 1024);
    if (oversized.length > 0) {
      toast.push(`${oversized.map((file) => file.name).join('、')} 超过单文件 50 MB，未加入上传队列。`, 'error', '文件过大');
    }
    const accepted = incoming.filter((file) => file.size <= 50 * 1024 * 1024);
    const next: FileState[] = [];
    for (const file of accepted) {
      try {
        const hash = await sha256File(file);
        next.push({ file, sha256: hash, status: 'ready', received: 0 });
      } catch {
        next.push({ file, sha256: '', status: 'error', received: 0 });
      }
    }
    setFiles((prev) => [...prev.filter((item) => !incoming.some((file) => file.name === item.file.name)), ...next]);
  };

  const removeFile = (name: string) => setFiles((prev) => prev.filter((item) => item.file.name !== name));

  const submit = async () => {
    setError(null);
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(runId.trim())) {
      setError('run_id 只允许字母、数字、点、下划线、连字符，长度 1..80。');
      return;
    }
    if (!task.trim()) { setError('任务描述不能为空。'); return; }
    if (!agent.trim()) { setError('请填写执行这次任务的 Agent / Runtime。'); return; }
    if (files.length === 0) { setError('至少选择一个产物文件。'); return; }
    if (files.some((item) => item.status === 'error')) { setError('有文件哈希计算失败，请移除后重试。'); return; }

    setSubmitting(true);
    try {
      setPhase('创建上传会话');
      const init = await uploadCall<InitResponse>('/api/v1/uploads/init', 'POST', {
        run_id: runId.trim(),
        task: task.trim(),
        agent: agent.trim(),
        summary: summary.trim(),
        visibility,
        capability_pack: pack,
        acceptance: { status: acceptance, notes: acceptanceNotes.trim() || undefined },
        notes: notes.trim(),
        files: files.map((item) => ({
          path: item.file.name,
          size: item.file.size,
          sha256: item.sha256,
          mime: item.file.type || 'application/octet-stream',
        })),
      });

      for (let index = 0; index < files.length; index += 1) {
        const item = files[index];
        const remote = init.files[index];
        setPhase(`上传 ${item.file.name}`);
        setFiles((prev) => prev.map((row) => row.file.name === item.file.name ? { ...row, status: 'uploading' } : row));
        const response = await uploadCall<{ received: number; size: number; done: boolean }>(
          `/api/v1/uploads/${init.upload_id}/files/${remote.file_id}?offset=0`,
          'PUT',
          item.file,
        );
        setFiles((prev) => prev.map((row) => row.file.name === item.file.name ? { ...row, status: 'done', received: response.received } : row));
      }

      setPhase('完整性校验并入库');
      const complete = await uploadCall<{ id: string; run_id: string; artifacts: Array<{ name: string; sha256: string }> }>(
        `/api/v1/uploads/${init.upload_id}/complete`,
        'POST',
      );
      toast.push(`交付 ${complete.run_id} 已入库，${complete.artifacts.length} 个产物哈希核对通过。`, 'ok', '提交成功');
      navigate(`/deliveries/${encodeURIComponent(complete.id)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交失败');
      toast.push(err instanceof Error ? err.message : '提交失败', 'error');
      setFiles((prev) => prev.map((row) => row.status === 'uploading' ? { ...row, status: 'error' } : row));
    } finally {
      setSubmitting(false);
      setPhase('');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '05 交付中心', to: '/deliveries' }, { label: '提交交付' }]}
        title="提交一次交付"
        lede="产物在浏览器里计算 SHA256，分片上传到云端，由服务端重新计算并核对后入库。提交范围默认仅自己，由你决定是否共享。"
        meta={[
          { label: '接口', value: 'uploads init / chunk / complete' },
          { label: '单文件上限', value: '50 MB' },
          { label: '默认范围', value: 'private' },
        ]}
      />

      {error && <div className="error-box" style={{ marginTop: 20 }} role="alert"><div className="error-title">无法提交</div><div className="error-body">{error}</div></div>}

      <Section index="01" title="交付元数据" note="Agent 与任务必须可追溯">
        <div className="split">
          <div className="stack">
            <div className="field">
              <label className="field-label" htmlFor="run-id">Run ID（1..80，同 ID 会覆盖旧结果）</label>
              <input id="run-id" className="input mono" value={runId} onChange={(event) => setRunId(event.target.value)} placeholder="web-20261203-01" autoComplete="off" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="task">任务</label>
              <input id="task" className="input" value={task} onChange={(event) => setTask(event.target.value)} placeholder="这次交付解决了什么问题" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="agent">Agent / Runtime</label>
              <input id="agent" className="input mono" value={agent} onChange={(event) => setAgent(event.target.value)} placeholder="claude-code / codex / hermes" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="summary">摘要（可选）</label>
              <textarea id="summary" className="textarea" style={{ minHeight: 90 }} value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="做了什么、结果在哪、怎么验证" />
            </div>
          </div>
          <div className="stack">
            <div className="field">
              <label className="field-label" htmlFor="pack">能力包</label>
              <select id="pack" className="select" value={pack} onChange={(event) => setPack(event.target.value)}>
                <option value="">未声明能力包</option>
                {(capabilities.data?.items ?? []).map((item) => (
                  <option key={item.name} value={`${item.name}@${item.version}`}>{item.name} v{item.version}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="visibility">共享范围</label>
              <select id="visibility" className="select" value={visibility} onChange={(event) => setVisibility(event.target.value)}>
                <option value="private">仅自己（private）</option>
                <option value="team">团队共享（team）</option>
                <option value="company">公司共享（company）</option>
              </select>
              <span className="field-hint">当前选择：{visibilityLabel[visibility]}。之后可在详情页调整。</span>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="acceptance">Agent 自报验收</label>
              <select id="acceptance" className="select" value={acceptance} onChange={(event) => setAcceptance(event.target.value)}>
                <option value="not_run">未运行验收（not_run）</option>
                <option value="pass">通过（pass）</option>
                <option value="fail">失败（fail）</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="acceptance-notes">验收备注</label>
              <input id="acceptance-notes" className="input" value={acceptanceNotes} onChange={(event) => setAcceptanceNotes(event.target.value)} placeholder="哪些检查项做了、结果如何" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="notes">交付备注</label>
              <input id="notes" className="input" value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="可选" />
            </div>
            <Link className="mono tiny" to="/standards">查看能力包验收标准 →</Link>
          </div>
        </div>
      </Section>

      <Section index="02" title="产物" note="浏览器计算哈希，服务端复核">
        <div className="row wrap" style={{ marginBottom: 14 }}>
          <label className="btn">
            选择文件
            <input
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={(event) => { void addFiles(event.target.files); event.target.value = ''; }}
              aria-label="选择产物文件"
            />
          </label>
          <span className="tiny muted">最多 30 个文件，单文件 50 MB；哈希在浏览器用 WebCrypto 计算。</span>
        </div>

        {files.length === 0 && <div className="notice">还没有选择产物。没有真实文件就无法完成一次可信交付。</div>}
        {files.map((item) => (
          <div className="artifact" key={item.file.name}>
            <div className="stack" style={{ gap: 3 }}>
              <span className="artifact-name">{item.file.name}</span>
              <span className="mono tiny muted">sha256 {item.sha256 ? item.sha256.slice(0, 24) : '计算失败'}…</span>
            </div>
            <span className="mono tiny muted">{bytes(item.file.size)}</span>
            <span className={`pill ${item.status === 'done' ? 'pill-pass' : item.status === 'error' ? 'pill-fail' : item.status === 'uploading' ? 'pill-warn' : 'pill-plain'}`}>
              {item.status === 'ready' ? '待上传' : item.status === 'hashing' ? '计算中' : item.status === 'uploading' ? '上传中' : item.status === 'done' ? '已核对' : '失败'}
            </span>
            <div className="record-end">
              <button type="button" className="btn btn-quiet btn-sm" onClick={() => removeFile(item.file.name)} disabled={submitting}>移除</button>
            </div>
          </div>
        ))}
      </Section>

      <Section index="03" title="提交" note={phase || 'init → chunk → complete'}>
        <div className="row-between">
          <div className="notice" style={{ maxWidth: 680 }}>
            提交后服务端会逐个核对声明哈希与落盘哈希；任何不一致都会拒绝入库。
            同 run_id 重复提交会覆盖同一结果记录，旧产物文件不会自动删除。
          </div>
          <button type="button" className="btn btn-primary btn-lg" onClick={submit} disabled={submitting}>
            {submitting ? (phase || '提交中…') : '上传并提交'}
          </button>
        </div>
      </Section>
    </>
  );
}
