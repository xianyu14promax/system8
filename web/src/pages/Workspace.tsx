import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Dialog, Drawer } from '../components/overlays';
import { CopyButton, ErrorState, Loading, Pill, StatusDot } from '../components/ui';
import { Markdown } from '../components/markdown';
import { useToast } from '../components/toast';
import {
  useAddWorkspaceArtifact,
  useAddWorkspaceInput,
  useAddWorkspaceMessage,
  useAgent,
  useCapabilities,
  useKnowledgeDocuments,
  useLinkExecution,
  usePrepareWorkspace,
  useRemoveWorkspaceInput,
  useRestoreWorkspaceArtifactVersion,
  useResults,
  useRevokeWorkspaceDelivery,
  useSubmitWorkspace,
  useUpdateWorkspace,
  useUpdateWorkspaceArtifact,
  useWorkspace,
  useWorkspaceAgentContext,
  useWorkspaceArtifactVersions,
  useWorkspaceCollaboration,
  useWorkspaceVerificationState,
  useWorkspaceHandoff,
} from '../lib/queries';
import type {
  ResultSummary,
  Workspace,
  WorkspaceAgent,
  WorkspaceArtifact,
  WorkspaceArtifactVersion,
  WorkspaceStep,
} from '../lib/types';
import { bytes, relativeTime, shortHash } from '../lib/format';

const STEP_STATUS_LABEL: Record<string, string> = {
  pending: '待执行',
  running: '执行中',
  done: '已完成',
  failed: '失败',
  blocked: '阻塞',
};

const WORKSPACE_STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '进行中',
  paused: '已暂停',
  ready: '上下文就绪',
  submitted: '已提交',
};

const INPUT_LABEL: Record<string, string> = {
  note: '文本',
  file: '文件',
  knowledge: '知识',
  capability: '能力',
  data: '数据',
};

const VERIFICATION_STATUS_LABEL: Record<string, string> = {
  not_required: '未开启',
  missing: '待验证',
  stale: '结论已过期',
  pass: '已通过',
  passed: '已通过',
  fail: '未通过',
  failed: '未通过',
  inconclusive: '结论不明确',
};

function planForView(workspace: Workspace): WorkspaceStep[] {
  const hasInputs = workspace.inputs.length > 0;
  const hasEditedArtifact = workspace.artifacts.some((artifact) =>
    artifact.starter_sha256
      ? artifact.sha256 !== artifact.starter_sha256
      : artifact.size > 0
  );
  return workspace.plan.map((step) => {
    if (step.status === 'done') return step;
    if (step.id === 'step-input' && hasInputs) return { ...step, status: 'done', note: step.note || '输入已齐备 · 提交时一并确认' };
    if (step.id === 'step-compose' && hasEditedArtifact) return { ...step, status: 'done', note: step.note || '正文已保存 · 提交时一并确认' };
    return step;
  });
}

function nextStep(workspace: Workspace): WorkspaceStep | null {
  if (workspace.status === 'submitted') return null;
  const plan = planForView(workspace);
  const done = new Set(plan.filter((step) => step.status === 'done').map((step) => step.id));
  return plan.find((step) => step.status !== 'done' && step.depends_on.every((dep) => done.has(dep))) ?? null;
}

function toneForStep(status: string): string {
  if (status === 'done') return 'pass';
  if (status === 'failed') return 'fail';
  if (status === 'running' || status === 'blocked') return 'warn';
  return 'not_run';
}

function statusPill(status: string) {
  return <Pill status={toneForStep(status)} label={STEP_STATUS_LABEL[status] ?? status} />;
}

const ARTIFACT_KIND_LABEL: Record<string, string> = {
  markdown: 'Markdown',
  text: '文本',
  json: 'JSON',
  csv: 'CSV',
  code: '代码',
  html: 'HTML',
};

const ARTIFACT_SOURCE_LABEL: Record<string, string> = {
  user: '用户编辑',
  agent: '本地 Agent',
  import: '导入',
  restore: '历史恢复',
};

const ARTIFACT_MIME: Record<string, string> = {
  markdown: 'text/markdown;charset=utf-8',
  text: 'text/plain;charset=utf-8',
  json: 'application/json;charset=utf-8',
  csv: 'text/csv;charset=utf-8',
  code: 'text/plain;charset=utf-8',
  html: 'text/html;charset=utf-8',
};

function artifactSourceLabel(artifact: WorkspaceArtifact) {
  const label = ARTIFACT_SOURCE_LABEL[artifact.source] ?? artifact.source;
  return artifact.source === 'agent' && artifact.agent ? `${label} · ${artifact.agent}` : label;
}

function parseCsvRows(text: string, maxRows = 200): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (quoted) {
      if (char === '"' && next === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (rows.length >= maxRows) break;
    } else if (char !== '\r') {
      cell += char;
    }
  }
  if (cell || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.slice(0, maxRows);
}

function ArtifactPreview({ artifact, content }: { artifact: WorkspaceArtifact; content: string }) {
  if (!content.trim()) return <div className="ws-empty-inline">还没有内容。切回编辑开始写。</div>;
  if (artifact.kind === 'markdown') {
    return <div className="ws-preview"><Markdown text={content} /></div>;
  }
  if (artifact.kind === 'json') {
    let pretty = content;
    try { pretty = JSON.stringify(JSON.parse(content), null, 2); } catch { /* 保持原样，避免把非法 JSON 伪装成合法 */ }
    return <pre className="ws-code-view" aria-label={`${artifact.name} JSON 预览`}>{pretty}</pre>;
  }
  if (artifact.kind === 'csv') {
    const rows = parseCsvRows(content);
    return (
      <div className="ws-table-preview" role="region" aria-label={`${artifact.name} CSV 预览`}>
        <table>
          <thead><tr>{(rows[0] ?? []).map((cell, index) => <th key={`h-${index}`}>{cell || ' '}</th>)}</tr></thead>
          <tbody>
            {rows.slice(1).map((row, rowIndex) => (
              <tr key={`r-${rowIndex}`}>{row.map((cell, cellIndex) => <td key={`c-${rowIndex}-${cellIndex}`}>{cell}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (artifact.kind === 'html') {
    return (
      <div className="ws-html-preview">
        <iframe title={`${artifact.name} HTML 预览`} sandbox="" srcDoc={content} />
        <div className="ws-preview-note">HTML 预览在无脚本沙箱中渲染；不执行外部脚本或访问本地文件。</div>
      </div>
    );
  }
  return <pre className="ws-code-view" aria-label={`${artifact.name} 文本预览`}>{content}</pre>;
}

function ArtifactHistoryDialog({
  open,
  onClose,
  workspaceId,
  artifact,
}: {
  open: boolean;
  onClose: () => void;
  workspaceId: string;
  artifact: WorkspaceArtifact;
}) {
  const versions = useWorkspaceArtifactVersions(workspaceId, artifact.id, open);
  const restore = useRestoreWorkspaceArtifactVersion(workspaceId);
  const [selected, setSelected] = useState<number | null>(null);
  const [error, setError] = useState('');
  const toast = useToast();

  useEffect(() => {
    if (!open) {
      setSelected(null);
      setError('');
      return;
    }
    const current = versions.data?.versions?.find((item) => item.is_current);
    setSelected(current?.version ?? versions.data?.versions?.[0]?.version ?? null);
  }, [open, versions.data?.versions]);

  const selectedVersion = versions.data?.versions?.find((item) => item.version === selected) ?? null;
  const currentVersion = versions.data?.versions?.find((item) => item.is_current) ?? null;

  const runRestore = async (version: WorkspaceArtifactVersion) => {
    if (!window.confirm(`把 ${artifact.name} 恢复到 v${version.version}？会生成新的版本，旧版本仍保留。`)) return;
    setError('');
    try {
      await restore.mutateAsync({ artifactId: artifact.id, version: version.version, note: `从版本历史恢复到 v${version.version}` });
      toast.push(`已恢复 ${artifact.name} 到 v${version.version}`, 'ok', '版本已恢复');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复失败');
    }
  };

  return (
    <Dialog
      open={open}
      title={`版本历史 · ${artifact.name}`}
      kicker={`${artifact.version_count} 个快照`}
      onClose={onClose}
      wide
      footer={<button type="button" className="btn btn-quiet" onClick={onClose}>关闭</button>}
    >
      {versions.isLoading && <Loading label="正在读取版本历史" />}
      {versions.isError && <ErrorState error={versions.error} retry={() => versions.refetch()} />}
      {versions.data && (
        <div className="ws-history">
          <div className="ws-history-list">
            {versions.data.versions.map((version) => (
              <button
                type="button"
                key={version.id}
                className={`ws-history-row${selected === version.version ? ' active' : ''}`}
                onClick={() => setSelected(version.version)}
              >
                <span className="ws-history-version mono">v{version.version}</span>
                <span className="ws-history-main">
                  <span>{ARTIFACT_SOURCE_LABEL[version.source] ?? version.source}{version.agent ? ` · ${version.agent}` : ''}</span>
                  <span className="ws-hint">{relativeTime(version.created_at)} · {bytes(version.size)} · {version.is_current ? '当前版本' : shortHash(version.sha256, 8)}</span>
                </span>
              </button>
            ))}
          </div>
          <div className="ws-history-detail">
            {selectedVersion ? (
              <>
                <div className="ws-history-detail-head">
                  <span className="mono">v{selectedVersion.version}</span>
                  <span className="ws-hint">{selectedVersion.is_current ? '当前版本' : '历史快照'}</span>
                  {!selectedVersion.is_current && <button type="button" className="btn btn-sm" onClick={() => void runRestore(selectedVersion)} disabled={restore.isPending}>
                    {restore.isPending ? '恢复中…' : '恢复为当前'}
                  </button>}
                </div>
                <div className="ws-history-compare">
                  <div>
                    <div className="ws-history-col-title">历史版本 v{selectedVersion.version}</div>
                    <pre className="ws-code-view">{selectedVersion.content || '（空）'}</pre>
                  </div>
                  <div>
                    <div className="ws-history-col-title">当前版本 v{currentVersion?.version ?? artifact.version}</div>
                    <pre className="ws-code-view">{currentVersion?.content || artifact.content || '（空）'}</pre>
                  </div>
                </div>

                {error && <div className="ws-error-text" role="alert">{error}</div>}
                <div className="ws-dialog-note">恢复会生成新版本，不会删除历史快照；内容哈希会重新计算。</div>
              </>
            ) : <div className="ws-empty-inline">选择一个版本查看。</div>}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function ArtifactEditor({
  workspaceId,
  artifact,
  onSaved,
}: {
  workspaceId: string;
  artifact: WorkspaceArtifact;
  onSaved?: (name: string) => void;
}) {
  const update = useUpdateWorkspaceArtifact(workspaceId);
  const [content, setContent] = useState(artifact.content ?? '');
  const [dirty, setDirty] = useState(false);
  const [state, setState] = useState<'saved' | 'dirty' | 'saving' | 'error'>('saved');
  const [preview, setPreview] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const timer = useRef<number | null>(null);
  const latest = useRef(content);
  const dirtyRef = useRef(false);

  useEffect(() => {
    latest.current = content;
  }, [content]);

  useEffect(() => {
    if (dirtyRef.current) return;
    setContent(artifact.content ?? '');
    latest.current = artifact.content ?? '';
    setState('saved');
  }, [artifact.content, artifact.version]);

  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
    if (dirtyRef.current && latest.current !== artifact.content) {
      void update.mutateAsync({ artifactId: artifact.id, content: latest.current })
        .catch((error) => console.error('[workspace] 产物卸载时兜底保存失败', error));
    }
    // 只处理当前产物卸载时的一次兜底保存。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifact.id]);

  const save = async (value = latest.current, notify = false) => {
    if (timer.current) window.clearTimeout(timer.current);
    if (!dirtyRef.current && value === artifact.content) {
      setState('saved');
      return;
    }
    setState('saving');
    try {
      await update.mutateAsync({ artifactId: artifact.id, content: value });
      setDirty(false);
      dirtyRef.current = false;
      setState('saved');
      if (notify) onSaved?.(artifact.name);
    } catch {
      setState('error');
    }
  };

  const schedule = (value: string) => {
    setContent(value);
    latest.current = value;
    setDirty(true);
    dirtyRef.current = true;
    setState('dirty');
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { void save(value); }, 900);
  };

  const download = () => {
    const blob = new Blob([content], { type: ARTIFACT_MIME[artifact.kind] ?? 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = artifact.name;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="ws-editor">
      <div className="ws-editor-bar">
        <div className="ws-editor-state">
          {state === 'saving' && '正在保存…'}
          {state === 'saved' && '已保存到云端'}
          {state === 'dirty' && '未保存'}
          {state === 'error' && <span className="ws-error-text">保存失败，内容仍在本地</span>}
          <span className="ws-editor-sep" />
          <span>{content.length.toLocaleString()} 字符</span>
          <span className="ws-editor-sep" />
          <span className="mono" title={artifact.sha256}>{shortHash(artifact.sha256, 10)}</span>
          <span className="ws-editor-sep" />
          <span className="ws-artifact-kind-badge">{ARTIFACT_KIND_LABEL[artifact.kind] ?? artifact.kind}</span>
          {(artifact.source !== 'user' || artifact.agent) && (
            <span className="ws-artifact-source-badge" title={artifactSourceLabel(artifact)}>{artifactSourceLabel(artifact)}</span>
          )}
        </div>
        <div className="ws-editor-actions">
          <button type="button" className={`btn btn-sm${preview ? ' btn-quiet' : ''}`} onClick={() => setPreview((value) => !value)}>
            {preview ? '返回编辑' : '预览'}
          </button>
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setHistoryOpen(true)}>
            历史 v{artifact.version}
          </button>
          <button type="button" className="btn btn-sm btn-quiet" onClick={download}>下载</button>
          <button type="button" className="btn btn-sm" onClick={() => void save(latest.current, true)} disabled={update.isPending}>
            {update.isPending ? '保存中…' : '保存'}
          </button>
        </div>
      </div>

      {preview ? (
        <ArtifactPreview artifact={artifact} content={content} />
      ) : (
        <textarea
          className="ws-textarea"
          value={content}
          spellCheck={false}
          placeholder={`在这里写 ${ARTIFACT_KIND_LABEL[artifact.kind] ?? artifact.kind} 产物。保存后刷新页面仍会保留。`}
          onChange={(event) => schedule(event.target.value)}
          onBlur={() => { if (dirty) void save(); }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault();
              void save(latest.current, true);
            }
          }}
          aria-label={`编辑产物 ${artifact.name}`}
        />
      )}

      <div className="ws-editor-foot">
        <span>文件：<span className="mono">{artifact.name}</span></span>
        <span>版本 v{artifact.version} / {artifact.version_count} 个快照</span>
        <span>{bytes(artifact.size)}</span>
        <span>更新于 {relativeTime(artifact.updated_at)}</span>
        {artifact.execution_id && <span className="mono" title={artifact.execution_id}>执行 {shortHash(artifact.execution_id, 10)}</span>}
      </div>

      <ArtifactHistoryDialog open={historyOpen} onClose={() => setHistoryOpen(false)} workspaceId={workspaceId} artifact={artifact} />
    </div>
  );
}

function AddInputDialog({
  open,
  onClose,
  workspace,
}: {
  open: boolean;
  onClose: () => void;
  workspace: Workspace;
}) {
  const add = useAddWorkspaceInput(workspace.id);
  const docs = useKnowledgeDocuments();
  const results = useResults({});
  const capabilities = useCapabilities('');
  const [kind, setKind] = useState<'note' | 'file' | 'knowledge' | 'capability' | 'data'>('note');
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [ref, setRef] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setKind('note'); setName(''); setContent(''); setRef(''); setError('');
    }
  }, [open]);

  const submit = async () => {
    setError('');
    try {
      const inputName = name.trim()
        || (kind === 'note' ? `记录 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '');
      await add.mutateAsync({
        kind,
        name: inputName,
        ref: kind === 'knowledge' || kind === 'data' || kind === 'capability' ? ref : undefined,
        content: kind === 'note' || kind === 'file' ? content : undefined,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '加入失败');
    }
  };

  return (
    <Dialog
      open={open}
      title="添加输入"
      kicker="工作上下文"
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>取消</button>
          <button type="button" className="btn" onClick={() => void submit()} disabled={add.isPending}>
            {add.isPending ? '加入中…' : '加入工作'}
          </button>
        </>
      )}
    >
      <div className="stack">
        <div className="seg">
          {(['note', 'file', 'knowledge', 'capability', 'data'] as const).map((item) => (
            <button key={item} type="button" className={`seg-item${kind === item ? ' active' : ''}`} onClick={() => { setKind(item); setRef(''); setContent(''); setError(''); }}>
              {INPUT_LABEL[item]}
            </button>
          ))}
        </div>
        {kind === 'note' && (
          <>
            <div className="field"><label className="field-label" htmlFor="input-name">名称</label><input id="input-name" className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 12-06 客户沟通记录" /></div>
            <div className="field"><label className="field-label" htmlFor="input-content">内容</label><textarea id="input-content" className="input textarea" rows={8} value={content} onChange={(event) => setContent(event.target.value)} placeholder="粘贴原始记录、要求或会议纪要…" /></div>
          </>
        )}
        {kind === 'file' && (
          <>
            <div className="field"><label className="field-label" htmlFor="input-file-name">文件名</label><input id="input-file-name" className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="notes.md" /></div>
            <div className="field"><label className="field-label" htmlFor="input-file-content">文本内容</label><textarea id="input-file-content" className="input textarea" rows={8} value={content} onChange={(event) => setContent(event.target.value)} placeholder="直接粘贴文本文件内容；不支持二进制文件。" /></div>
          </>
        )}
        {kind === 'knowledge' && (
          <div className="stack">
            {(docs.data?.items ?? []).map((doc) => (
              <button key={doc.doc_id} type="button" className={`picker-row${ref === doc.doc_id ? ' is-selected' : ''}`} onClick={() => { setRef(doc.doc_id); setName(`知识：${doc.title}`); }}>
                <span className="picker-main"><span className="picker-title">{doc.title}</span><span className="picker-desc">{doc.collection} · {doc.visibility} · {doc.source}</span></span>
                <span className="picker-action">{ref === doc.doc_id ? '已选' : '选择'}</span>
              </button>
            ))}
            {(docs.data?.items ?? []).length === 0 && <div className="ws-empty-inline">当前身份没有可见知识文档。</div>}
          </div>
        )}
        {kind === 'capability' && (
          <div className="stack">
            {(capabilities.data?.items ?? []).map((capability) => {
              const refValue = `${capability.name}@${capability.version}`;
              return (
                <button key={refValue} type="button" className={`picker-row${ref === refValue ? ' is-selected' : ''}`} onClick={() => { setRef(refValue); setName(capability.name); }}>
                  <span className="picker-main"><span className="picker-title">{capability.name}</span><span className="picker-desc">v{capability.version} · {capability.description || '无描述'}</span></span>
                  <span className="picker-action">{ref === refValue ? '已选' : '加入组合'}</span>
                </button>
              );
            })}
            {(capabilities.data?.items ?? []).length === 0 && <div className="ws-empty-inline">当前身份没有可见能力。</div>}
          </div>
        )}
        {kind === 'data' && (
          <div className="stack">
            {(results.data?.items ?? []).filter((item) => item.person_id === workspace.person_id).map((item) => (
              <button key={item.id} type="button" className={`picker-row${ref === item.id ? ' is-selected' : ''}`} onClick={() => { setRef(item.id); setName(`交付数据：${item.run_id}`); }}>
                <span className="picker-main"><span className="picker-title">{item.task}</span><span className="picker-desc">{item.run_id} · {item.artifact_count} 个产物 · {relativeTime(item.created_at)}</span></span>
                <span className="picker-action">{ref === item.id ? '已选' : '选择'}</span>
              </button>
            ))}
            {(results.data?.items ?? []).filter((item) => item.person_id === workspace.person_id).length === 0 && <div className="ws-empty-inline">还没有你主动提交的交付数据。</div>}
          </div>
        )}
        {error && <div className="ws-error-text" role="alert">{error}</div>}
        <div className="ws-dialog-note">输入会保存到当前工作。</div>
      </div>
    </Dialog>
  );
}

function NewArtifactDialog({ open, onClose, workspace }: { open: boolean; onClose: () => void; workspace: Workspace }) {
  const add = useAddWorkspaceArtifact(workspace.id);
  const suggested = workspace.context.capability?.outputs?.[0]?.name ?? 'brief.md';
  const [name, setName] = useState(suggested);
  const [kind, setKind] = useState<'markdown' | 'text' | 'json' | 'csv' | 'code' | 'html'>('markdown');
  const [content, setContent] = useState(`# ${workspace.title}\n\n## 目标\n\n${workspace.goal || '（未填写）'}\n\n## 内容\n\n`);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setName(suggested);
      setKind('markdown');
      setContent(`# ${workspace.title}\n\n## 目标\n\n${workspace.goal || '（未填写）'}\n\n## 内容\n\n`);
      setError('');
    }
  }, [open, suggested, workspace.title, workspace.goal]);

  const submit = async () => {
    setError('');
    try {
      await add.mutateAsync({ name: name.trim(), kind, content });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败');
    }
  };

  return (
    <Dialog open={open} title="新建产物" kicker="中央生产区" onClose={onClose} footer={(
      <>
        <button type="button" className="btn btn-quiet" onClick={onClose}>取消</button>
        <button type="button" className="btn" onClick={() => void submit()} disabled={add.isPending}>{add.isPending ? '创建中…' : '创建并打开'}</button>
      </>
    )}>
      <div className="stack">
        <div className="grid-2">
          <div className="field"><label className="field-label" htmlFor="artifact-name">文件名</label><input id="artifact-name" className="input mono" value={name} onChange={(event) => setName(event.target.value)} /></div>
          <div className="field"><label className="field-label" htmlFor="artifact-kind">类型</label><select id="artifact-kind" className="select" value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
            <option value="markdown">Markdown</option><option value="text">文本</option><option value="json">JSON</option><option value="csv">CSV</option><option value="html">HTML</option><option value="code">代码</option>
          </select></div>
        </div>
        <div className="field"><label className="field-label" htmlFor="artifact-content">初始内容</label><textarea id="artifact-content" className="input textarea mono" rows={10} value={content} onChange={(event) => setContent(event.target.value)} /></div>
        {error && <div className="ws-error-text" role="alert">{error}</div>}
        <div className="ws-dialog-note">空产物不会进入交付。文件名必须是单层文件名，不能包含路径。</div>
      </div>
    </Dialog>
  );
}

function ContextEditorDialog({ open, onClose, workspace }: { open: boolean; onClose: () => void; workspace: Workspace }) {
  const update = useUpdateWorkspace(workspace.id);
  const [businessType, setBusinessType] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [businessId, setBusinessId] = useState('');
  const [runtimeAgent, setRuntimeAgent] = useState('');
  const [runtimeType, setRuntimeType] = useState('');
  const [agents, setAgents] = useState<WorkspaceAgent[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    const business = workspace.context.business;
    setBusinessType(business?.type ?? '');
    setBusinessName(business?.name ?? '');
    setBusinessId(business?.id ?? '');
    setRuntimeAgent(workspace.context.runtime?.agent_id ?? '');
    setRuntimeType(workspace.context.runtime?.runtime ?? '');
    setAgents(Array.isArray(workspace.context.agents) ? workspace.context.agents.map((item) => ({ ...item, capabilities: item.capabilities ?? [] })) : []);
    setError('');
  }, [open, workspace.context]);

  const addAgent = () => {
    if (agents.length >= 5) return;
    setAgents((current) => [...current, {
      id: `agent-${current.length + 1}`,
      name: current.length === 0 ? '本地生产 Agent' : '独立验证 Agent',
      role: current.length === 0 ? 'producer' : 'verifier',
      runtime: '',
      capabilities: [],
      status: 'configured',
    }]);
  };

  const save = async () => {
    setError('');
    const cleanedAgents = agents
      .filter((item) => String(item.name ?? '').trim())
      .map((item, index) => ({
        ...item,
        id: item.id || `agent-${index + 1}`,
        name: item.name.trim(),
        capabilities: item.capabilities ?? [],
      }));
    try {
      await update.mutateAsync({
        context: {
          ...workspace.context,
          business: (businessType.trim() || businessName.trim() || businessId.trim())
            ? { type: businessType.trim(), name: businessName.trim(), id: businessId.trim() }
            : null,
          runtime: (runtimeAgent.trim() || runtimeType.trim())
            ? { agent_id: runtimeAgent.trim(), runtime: runtimeType.trim() }
            : null,
          agents: cleanedAgents,
        },
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '上下文保存失败');
    }
  };

  return (
    <Dialog
      open={open}
      title="编辑工作上下文"
      kicker="本地 Agent 读取同一份结构化上下文"
      onClose={onClose}
      wide
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>取消</button>
          <button type="button" className="btn" onClick={() => void save()} disabled={update.isPending}>
            {update.isPending ? '保存中…' : '保存上下文'}
          </button>
        </>
      )}
    >
      <div className="stack">
        <div className="ws-context-section">
          <div className="ws-context-section-title">业务对象</div>
          <div className="grid-3">
            <div className="field"><label className="field-label" htmlFor="context-business-type">类型</label><input id="context-business-type" className="input" value={businessType} onChange={(event) => setBusinessType(event.target.value)} placeholder="客户 / 商品 / 订单" /></div>
            <div className="field"><label className="field-label" htmlFor="context-business-name">名称</label><input id="context-business-name" className="input" value={businessName} onChange={(event) => setBusinessName(event.target.value)} placeholder="王先生 / 12 月交付" /></div>
            <div className="field"><label className="field-label" htmlFor="context-business-id">业务标识</label><input id="context-business-id" className="input mono" value={businessId} onChange={(event) => setBusinessId(event.target.value)} placeholder="customer-wang" /></div>
          </div>
        </div>

        <div className="ws-context-section">
          <div className="ws-context-section-title">执行 Runtime</div>
          <div className="grid-2">
            <div className="field"><label className="field-label" htmlFor="context-runtime-agent">Runtime / Agent 标识</label><input id="context-runtime-agent" className="input mono" value={runtimeAgent} onChange={(event) => setRuntimeAgent(event.target.value)} placeholder="例如 local-codex" /></div>
            <div className="field"><label className="field-label" htmlFor="context-runtime-type">Runtime 类型</label><input id="context-runtime-type" className="input" value={runtimeType} onChange={(event) => setRuntimeType(event.target.value)} placeholder="例如 codex / claude / 自建 Runtime" /></div>
          </div>
        </div>

        <div className="ws-context-section">
          <div className="ws-context-section-title-row">
            <div className="ws-context-section-title">协作 Agent</div>
            <button type="button" className="ws-text-btn" onClick={addAgent} disabled={agents.length >= 5}>添加 Agent</button>
          </div>
          {agents.length === 0 && <div className="ws-dialog-note">尚未登记 Agent。这里只登记身份和 Runtime；实际执行仍在用户本地。</div>}
          {agents.map((agent, index) => (
            <div className="ws-agent-editor-row" key={`${agent.id}-${index}`}>
              <div className="grid-2">
                <div className="field"><label className="field-label">名称</label><input className="input" value={agent.name} onChange={(event) => setAgents((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} /></div>
                <div className="field"><label className="field-label">角色</label><select className="select" value={agent.role} onChange={(event) => setAgents((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, role: event.target.value as WorkspaceAgent['role'] } : item))}>
                  <option value="producer">生产 Agent</option><option value="verifier">独立验证 Agent</option><option value="manager">管理 Agent</option><option value="observer">观察 Agent</option>
                </select></div>
              </div>
              <div className="grid-2">
                <div className="field"><label className="field-label">Runtime</label><input className="input mono" value={agent.runtime} onChange={(event) => setAgents((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, runtime: event.target.value } : item))} placeholder="例如 local-codex" /></div>
                <div className="field"><label className="field-label">能力（逗号分隔）</label><input className="input mono" value={agent.capabilities.join(', ')} onChange={(event) => setAgents((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, capabilities: event.target.value.split(',').map((value) => value.trim()).filter(Boolean) } : item))} placeholder="例如 sales-brief@0.1.0，多个用逗号分隔" /></div>
              </div>
              <div className="ws-agent-editor-actions">
                <span className="ws-hint">{agent.status === 'configured' ? '已登记；运行状态需由本地 Agent 回传' : agent.status}</span>
                <button type="button" className="ws-text-btn" onClick={() => setAgents((current) => current.filter((_, itemIndex) => itemIndex !== index))}>移除</button>
              </div>
            </div>
          ))}
        </div>
        {error && <div className="ws-error-text" role="alert">{error}</div>}
        <div className="ws-dialog-note">这里保存上下文；产出由本地 Runtime 回传，由你决定是否接受。</div>
      </div>
    </Dialog>
  );
}

function AgentContextDialog({ open, onClose, workspace }: { open: boolean; onClose: () => void; workspace: Workspace }) {
  const context = useWorkspaceAgentContext(workspace.id, open);
  const [copied, setCopied] = useState(false);
  const data = context.data;
  const raw = data ? JSON.stringify(data, null, 2) : '';

  const copy = async () => {
    if (!raw) return;
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  const download = () => {
    if (!raw) return;
    const blob = new Blob([raw], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${workspace.id}-agent-context.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog
      open={open}
      title="交给本地 Agent 的上下文"
      kicker={data ? `digest ${shortHash(data.digest, 14)}` : '读取结构化上下文'}
      onClose={onClose}
      wide
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={download} disabled={!data}>下载 JSON</button>
          <button type="button" className="btn" onClick={() => void copy()} disabled={!data}>{copied ? '已复制' : '复制 JSON'}</button>
        </>
      )}
    >
      {context.isLoading && <Loading label="正在生成上下文" />}
      {context.isError && <ErrorState error={context.error} retry={() => context.refetch()} />}
      {data && (
        <div className="stack">
          <div className="ws-context-summary-grid">
            <div className="ws-context-summary-cell"><span className="ws-context-summary-label">上下文状态</span><span className="ws-context-summary-value">{data.prepared_at ? `已准备 · ${relativeTime(data.prepared_at)}` : '未标记准备就绪'}</span></div>
            <div className="ws-context-summary-cell"><span className="ws-context-summary-label">业务对象</span><span className="ws-context-summary-value">{data.business ? `${data.business.type || '未填类型'} · ${data.business.name || '未填名称'}` : '未填写'}</span></div>
            <div className="ws-context-summary-cell"><span className="ws-context-summary-label">输入</span><span className="ws-context-summary-value">{data.inputs.length} 项 · {data.artifacts.length} 个产物</span></div>
            <div className="ws-context-summary-cell"><span className="ws-context-summary-label">Agent</span><span className="ws-context-summary-value">{data.agents.length} 个登记 · {data.capabilities.length} 项能力</span></div>
          </div>

          <div className="ws-context-section">
            <div className="ws-context-section-title">Agent 登记</div>
            {data.agents.length === 0 && <div className="ws-dialog-note">没有登记 Agent；上下文仍可由你手动交给本地 Runtime。</div>}
            {data.agents.map((agent) => (
              <div className="ws-context-agent-row" key={agent.id}>
                <span className={`ws-role-badge is-${agent.role}`}>{agent.role === 'verifier' ? '验证' : agent.role === 'producer' ? '生产' : agent.role}</span>
                <span>{agent.name}</span>
                <span className="ws-hint mono">{agent.runtime || 'Runtime 未登记'}</span>
              </div>
            ))}
          </div>

          <div className="ws-context-section">
            <div className="ws-context-section-title">能力与输入</div>
            <div className="ws-context-token-list">
              {data.capabilities.map((capability) => <span className="ws-context-token" key={capability.ref}>{capability.name} <span className="mono">{capability.ref}</span></span>)}
              {data.inputs.map((input) => <span className="ws-context-token" key={input.id}>{input.name} <span className="mono">{input.kind}</span></span>)}
              {data.capabilities.length === 0 && data.inputs.length === 0 && <span className="ws-hint">没有能力或输入。</span>}
            </div>
          </div>

          <div className="ws-context-section">
            <div className="ws-context-section-title">产物索引</div>
            <div className="ws-context-artifact-list">
              {data.artifacts.map((artifact) => (
                <div className="ws-context-artifact-row" key={artifact.id}>
                  <span className="mono">{artifact.name}</span>
                  <span>{artifact.kind} · v{artifact.version}</span>
                  <span className="ws-hint">{artifact.source}{artifact.agent ? ` · ${artifact.agent}` : ''}</span>
                </div>
              ))}
              {data.artifacts.length === 0 && <div className="ws-hint">没有产物。</div>}
            </div>
          </div>

          <div className="ws-dialog-note">云端生成的只读 JSON，含输入与产物正文。</div>
          <pre className="ws-context-json-preview">{raw.length > 6000 ? `${raw.slice(0, 6000)}\n…（已截断，下载/复制获取完整 JSON）` : raw}</pre>
        </div>
      )}
    </Dialog>
  );
}

function SubmitDialog({ open, onClose, workspace }: { open: boolean; onClose: () => void; workspace: Workspace }) {
  const submit = useSubmitWorkspace(workspace.id);
  const filled = workspace.artifacts.filter((item) => String(item.content ?? '').trim().length > 0);
  const [selected, setSelected] = useState<string[]>([]);
  const [visibility, setVisibility] = useState(workspace.visibility);
  const [acceptance, setAcceptance] = useState<'not_run' | 'pass' | 'fail'>('not_run');
  const [summary, setSummary] = useState(workspace.goal.slice(0, 2000));
  const [checklistText, setChecklistText] = useState('');
  const checklist = checklistText.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  const [notes, setNotes] = useState('');
  const [acceptanceNote, setAcceptanceNote] = useState('');
  const [error, setError] = useState('');
  const [override, setOverride] = useState(false);
  const [done, setDone] = useState<{ resultId: string; runId: string } | null>(null);
  const verification = useWorkspaceVerificationState(workspace.id, selected, open && selected.length > 0);
  const verificationState = verification.data;
  const blocking = Boolean(
    verificationState
    && (verificationState.required
      ? verificationState.status !== 'pass'
      : ['fail', 'failed', 'stale'].includes(verificationState.status)),
  );

  useEffect(() => {
    if (open) {
      setSelected(filled.map((item) => item.id));
      setVisibility(workspace.visibility);
      setAcceptance('not_run');
      setSummary(workspace.goal.slice(0, 2000));
      setChecklistText('');
      setNotes(''); setAcceptanceNote(''); setError(''); setOverride(false); setDone(null);
    }
    // 每次打开时重置为当前真实状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const run = async () => {
    setError('');
    try {
      const result = await submit.mutateAsync({
        artifact_ids: selected,
        visibility,
        acceptance_status: acceptance,
        acceptance_note: acceptanceNote,
        checklist,
        summary,
        notes,
        override_verification: blocking ? override : false,
        override_note: override ? (acceptanceNote || summary) : undefined,
      });
      setDone({ resultId: result.result_id, runId: result.run_id });
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交失败');
    }
  };

  return (
    <Dialog
      open={open}
      title={done ? '交付已接收' : '提交交付'}
      kicker={done ? '云端已落盘' : '只提交你确认的产物'}
      onClose={onClose}
      footer={done ? (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>留在工作</button>
          <Link className="btn" to={`/deliveries/${encodeURIComponent(done.resultId)}`}>查看证据与接受决定</Link>
        </>
      ) : (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>取消</button>
          <button type="button" className="btn" onClick={() => void run()} disabled={submit.isPending || selected.length === 0 || checklist.length === 0 || (blocking && !override)}>
            {submit.isPending ? '提交中…' : '提交交付'}
          </button>
        </>
      )}
    >
      {done ? (
        <div className="stack">
          <div className="ws-done-box">
            <div className="ws-done-title">已写入交付中心</div>
            <div className="ws-done-run mono">{done.runId}</div>
            <div className="ws-dialog-note">核对与接受决定在交付详情里做。</div>
          </div>
          <div className="ws-dialog-note">下一步：点下方「查看证据与接受决定」，核对哈希与来源。</div>
        </div>
      ) : (
        <div className="stack">
          {filled.length === 0 && <div className="ws-error-text">还没有非空产物。先到中央编辑区写产物。</div>}
          <div className="field">
            <span className="field-label">选择要提交的产物</span>
            <div className="stack">
              {workspace.artifacts.map((item) => (
                <label key={item.id} className={`ws-check-row${selected.includes(item.id) ? ' is-selected' : ''}`}>
                  <input
                    type="checkbox"
                    checked={selected.includes(item.id)}
                    disabled={!String(item.content ?? '').trim()}
                    onChange={() => setSelected((prev) => (prev.includes(item.id) ? prev.filter((id) => id !== item.id) : [...prev, item.id]))}
                  />
                  <span className="ws-check-main"><span className="mono">{item.name}</span><span className="ws-dialog-note">{bytes(item.size)} · v{item.version}{!String(item.content ?? '').trim() ? ' · 空文件不可提交' : ''}</span></span>
                </label>
              ))}
            </div>
          </div>
          {verificationState && (verificationState.required || ['fail', 'failed', 'stale'].includes(verificationState.status)) && (
            <div className={`ws-verification-box is-${verificationState.status}`} id="submit-verification">
              <div className="ws-verification-head">
                <span>独立验证</span>
                <span className="mono">{VERIFICATION_STATUS_LABEL[verificationState.status] ?? verificationState.status}</span>
              </div>
              {verificationState.verification ? (
                <div className="ws-verification-body">
                  <div>{verificationState.verification.verifier_agent_name || verificationState.verification.verifier_agent_id} · 结论 {verificationState.verification.verdict} · {relativeTime(verificationState.verification.created_at)}</div>
                  <div className="mono ws-verification-manifest">
                    {verificationState.verification.items.map((item) => (
                      <span key={item.artifact_id} className={item.up_to_date ? 'is-ok' : 'is-stale'}>
                        {item.name} v{item.version}{item.up_to_date === false && ` → 当前 v${item.current_version ?? '?'}`}
                      </span>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="ws-verification-body">还没有覆盖这批产物的验证结论。到协作画布完成“生产 → 独立验证”。</div>
              )}
              {blocking && (
                <label className="ws-check-row ws-verification-override">
                  <input id="submit-override-verification" type="checkbox" checked={override} onChange={(event) => setOverride(event.target.checked)} />
                  <span>我明确覆盖验证门槛，自行承担这次提交的质量责任（会写入交付记录与事件日志）</span>
                </label>
              )}
              <Link className="ws-verification-link" to={`/collab?workspace=${workspace.id}`}>去协作画布处理验证 →</Link>
            </div>
          )}
          <div className="grid-2">
            <div className="field"><label className="field-label" htmlFor="submit-visibility">共享范围</label><select id="submit-visibility" className="select" value={visibility} onChange={(event) => setVisibility(event.target.value as typeof visibility)}>
              <option value="private">仅自己</option><option value="team">团队共享</option><option value="company">公司共享</option>
            </select></div>
            <div className="field"><label className="field-label" htmlFor="submit-acceptance">你的自报验收</label><select id="submit-acceptance" className="select" value={acceptance} onChange={(event) => setAcceptance(event.target.value as typeof acceptance)}>
              <option value="not_run">未运行验收</option><option value="pass">自报通过</option><option value="fail">自报失败</option>
            </select></div>
          </div>
          <div className="field"><label className="field-label" htmlFor="submit-acceptance-note">验收说明（可选）</label><input id="submit-acceptance-note" className="input" value={acceptanceNote} onChange={(event) => setAcceptanceNote(event.target.value)} placeholder="例如：已核对四个段落，但未做客户确认" /></div>
          <div className="field"><label className="field-label" htmlFor="submit-checklist">交付清单（至少 1 条，每行一条）</label><textarea id="submit-checklist" className="input textarea" rows={3} value={checklistText} onChange={(event) => setChecklistText(event.target.value)} placeholder={'每行一条，例如：\n评审意见已逐条回应\n交付内容与验收标准一致'} /><div className="ws-dialog-note">验收人会逐项勾选确认，全部确认后才能通过。</div></div>
          <div className="field"><label className="field-label" htmlFor="submit-summary">交付摘要</label><textarea id="submit-summary" className="input textarea" rows={3} value={summary} onChange={(event) => setSummary(event.target.value)} /></div>
          <div className="field"><label className="field-label" htmlFor="submit-notes">提交说明（可选）</label><textarea id="submit-notes" className="input textarea" rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} /></div>
          {error && <div className="ws-error-text" role="alert">{error}</div>}
          <div className="ws-dialog-note">提交会把产物正文写入结果目录，并生成 SHA256。</div>
        </div>
      )}
    </Dialog>
  );
}

function LinkExecutionDialog({
  open,
  onClose,
  workspace,
}: {
  open: boolean;
  onClose: () => void;
  workspace: Workspace;
}) {
  const link = useLinkExecution(workspace.id);
  const results = useResults({});
  const pendingSteps = workspace.plan.filter((step) => step.status !== 'done');
  const ownResults = useMemo(
    () => (results.data?.items ?? []).filter((item) => item.person_id === workspace.person_id),
    [results.data, workspace.person_id],
  );
  const [stepId, setStepId] = useState('');
  const [resultId, setResultId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setStepId(pendingSteps[0]?.id ?? workspace.plan[0]?.id ?? '');
      setResultId(ownResults[0]?.id ?? '');
      setNote(''); setError('');
    }
    // 打开弹窗时取当前真实状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async () => {
    setError('');
    try {
      await link.mutateAsync({ step_id: stepId, result_id: resultId, note });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '关联失败');
    }
  };

  return (
    <Dialog open={open} title="关联执行记录" kicker="真实回报" onClose={onClose} footer={(
      <>
        <button type="button" className="btn btn-quiet" onClick={onClose}>取消</button>
        <button type="button" className="btn" onClick={() => void submit()} disabled={link.isPending || !stepId || !resultId}>{link.isPending ? '关联中…' : '关联到节点'}</button>
      </>
    )}>
      <div className="stack">
        <div className="field"><label className="field-label" htmlFor="link-step">执行节点</label><select id="link-step" className="select" value={stepId} onChange={(event) => setStepId(event.target.value)}>
          {workspace.plan.map((step) => <option key={step.id} value={step.id}>{step.title} · {STEP_STATUS_LABEL[step.status]}</option>)}
        </select></div>
        <div className="field"><label className="field-label" htmlFor="link-result">你的真实交付记录</label><select id="link-result" className="select" value={resultId} onChange={(event) => setResultId(event.target.value)}>
          {ownResults.length === 0 && <option value="">还没有交付记录；先提交一次交付</option>}
          {ownResults.map((item: ResultSummary) => <option key={item.id} value={item.id}>{item.run_id} · {item.task} · {relativeTime(item.created_at)}</option>)}
        </select></div>
        <div className="field"><label className="field-label" htmlFor="link-note">关联说明</label><input id="link-note" className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：本地 Agent 起草后回传，用户已确认内容" /></div>
        {error && <div className="ws-error-text" role="alert">{error}</div>}
        <div className="ws-dialog-note">只能关联你自己提交过的执行记录；关联会导入该记录的文本产物，旧内容保留为历史版本。</div>
      </div>
    </Dialog>
  );
}

export function WorkspacePage() {
  const params = useParams<{ id: string }>();
  const workspace = useWorkspace(params.id ?? '');
  const update = useUpdateWorkspace(params.id ?? '');
  const removeInput = useRemoveWorkspaceInput(params.id ?? '');
  const message = useAddWorkspaceMessage(params.id ?? '');
  const revoke = useRevokeWorkspaceDelivery(params.id ?? '');
  const prepare = usePrepareWorkspace(params.id ?? '');
  const agent = useAgent();
  const toast = useToast();

  const [goalDraft, setGoalDraft] = useState('');
  const [requirementDraft, setRequirementDraft] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const [selectedArtifactId, setSelectedArtifactId] = useState('');
  const [inputOpen, setInputOpen] = useState(false);
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [agentContextOpen, setAgentContextOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffStep, setHandoffStep] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [panelOpen, setPanelOpen] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth > 1080));

  const data = workspace.data;
  const viewPlan = data ? planForView(data) : [];
  const handoff = useWorkspaceHandoff(params.id ?? '', handoffStep, handoffOpen);
  // 这两个查询必须在任何 early return 之前声明，避免加载态/错误态与正常态之间的 hooks 数量变化。
  const collaboration = useWorkspaceCollaboration(params.id ?? '');
  const verification = useWorkspaceVerificationState(
    params.id ?? '',
    (data?.artifacts ?? []).filter((item) => String(item.content ?? '').trim().length > 0).map((item) => item.id),
  );
  const current = data?.plan.find((step) => step.id === handoffStep) ?? null;
  const next = data ? nextStep(data) : null;
  const selectedArtifact = data?.artifacts.find((item) => item.id === selectedArtifactId) ?? data?.artifacts[0] ?? null;

  useEffect(() => {
    if (!data) return;
    setGoalDraft(data.goal);
    setRequirementDraft(String(data.context.requirement ?? ''));
    setTitleDraft(data.title);
  }, [data?.id, data?.goal, data?.context.requirement, data?.title]);

  useEffect(() => {
    if (!panelOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && window.innerWidth <= 1080) setPanelOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panelOpen]);

  useEffect(() => {
    if (!data) return;
    if (!selectedArtifactId && data.artifacts[0]) setSelectedArtifactId(data.artifacts[0].id);
    if (selectedArtifactId && !data.artifacts.some((item) => item.id === selectedArtifactId)) {
      setSelectedArtifactId(data.artifacts[0]?.id ?? '');
    }
  }, [data, selectedArtifactId]);

  if (workspace.isLoading) return <div className="ws-loading"><Loading label="正在读取工作" /></div>;
  if (workspace.isError || !data) {
    return (
      <div className="ws-loading">
        <ErrorState error={workspace.error} retry={() => workspace.refetch()} />
        <Link to="/" className="btn btn-sm">返回工作入口</Link>
      </div>
    );
  }

  const saveTitle = async () => {
    if (!titleDraft.trim() || titleDraft === data.title) return;
    try {
      await update.mutateAsync({ title: titleDraft.trim() });
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '标题保存失败', 'error');
      setTitleDraft(data.title);
    }
  };

  const saveGoal = async () => {
    if (goalDraft === data.goal) return;
    try {
      await update.mutateAsync({ goal: goalDraft });
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '目标保存失败', 'error');
    }
  };

  const saveRequirement = async () => {
    if (requirementDraft === String(data.context.requirement ?? '')) return;
    try {
      await update.mutateAsync({ context: { ...data.context, requirement: requirementDraft } });
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '要求保存失败', 'error');
    }
  };

  const toggleStatus = async () => {
    const nextStatus = data.status === 'paused' ? 'active' : 'paused';
    try {
      await update.mutateAsync({ status: nextStatus });
      toast.push(nextStatus === 'paused' ? '工作已暂停。产物与记录保留。' : '工作已恢复。');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '状态更新失败', 'error');
    }
  };

  const prepareContext = async () => {
    try {
      await prepare.mutateAsync();
      toast.push('上下文已准备就绪；本地 Agent 可读取同一份结构化上下文。', 'ok', '上下文已就绪');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '上下文准备失败', 'error');
    }
  };

  const sendNote = async () => {
    if (!note.trim()) return;
    try {
      await message.mutateAsync({ kind: 'note', content: note.trim() });
      setNote('');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '记录失败', 'error');
    }
  };

  const revokeDelivery = async (deliveryId: string, runId: string) => {
    if (!window.confirm(`撤回交付 ${runId}？共享范围会回到仅自己，工作回到待提交。`)) return;
    try {
      await revoke.mutateAsync(deliveryId);
      toast.push('交付已撤回，共享范围回到仅自己。', 'ok', '已撤回');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '撤回失败', 'error');
    }
  };

  const agentConfigured = Boolean(agent.data?.runtimes?.length);
  const activeDeliveries = data.deliveries.filter((delivery) => !delivery.revoked_at);
  const lastDelivery = activeDeliveries[activeDeliveries.length - 1] ?? null;
  const filledArtifacts = data.artifacts.filter((item) => String(item.content ?? '').trim().length > 0);
  const capability = data.context.capability;
  const capabilityInputs = data.inputs.filter((input) => input.kind === 'capability');
  const runtime = data.context.runtime;
  const business = data.context.business ?? null;
  const agents = Array.isArray(data.context.agents) ? data.context.agents : [];
  const preparedAt = String(data.context.prepared_at ?? '');
  const messages = data.messages.slice(-12);
  const ownExecutions = data.executions;
  const verificationState = verification.data;
  const onlineAgents = (collaboration.data?.agents ?? []).filter((item) => item.online);
  const latestVerification = verificationState?.verification ?? null;

  return (
    <div className={`ws${panelOpen ? '' : ' is-panel-collapsed'}`}>
      {panelOpen && <div className="ws-panel-backdrop" onClick={() => setPanelOpen(false)} aria-hidden="true" />}
      <header className="ws-head">
        <div className="ws-head-main">
          <Link to="/" className="ws-back">← 工作</Link>
          <div className="ws-title-row">
            <input
              className="ws-title-input"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.currentTarget.blur(); } }}
              aria-label="工作标题"
            />
            <StatusDot tone={data.status === 'active' ? 'running' : data.status === 'paused' || data.status === 'ready' ? 'hold' : data.status === 'submitted' ? 'done' : 'idle'} label={WORKSPACE_STATUS_LABEL[data.status] ?? data.status} />
          </div>
          <div className="ws-meta">
            <span className="mono">{data.id}</span>
            <span>更新 {relativeTime(data.updated_at)}</span>
            <span>{data.artifacts.length} 个产物</span>
            <span>{activeDeliveries.length} 次有效提交</span>
            {business && <span>{business.type || '业务对象'} · {business.name || business.id}</span>}
            {preparedAt && <span className="ws-ready-meta">上下文已准备</span>}
            {runtime && <span className="mono">{runtime.agent_id}</span>}
          </div>
        </div>
        <div className="ws-head-actions">
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setPanelOpen((open) => !open)}>
            {panelOpen ? '收起协作' : '协作面板'}
          </button>
          <Link className="btn btn-sm" to={`/collab?workspace=${data.id}`}>协作画布</Link>
          <button type="button" className="btn btn-sm" onClick={() => void toggleStatus()} disabled={update.isPending || data.status === 'submitted'}>
            {data.status === 'paused' ? '恢复工作' : data.status === 'submitted' ? '已提交' : '暂停'}
          </button>
          <button type="button" className="btn ws-submit-btn" onClick={() => setSubmitOpen(true)} disabled={filledArtifacts.length === 0}>
            {data.status === 'submitted' ? '提交新版本' : '提交交付'}
          </button>
        </div>
      </header>

      <div className="ws-grid">
        <aside className="ws-context" aria-label="工作上下文">
          <section className="ws-block ws-context-block">
            <div className="ws-block-head">
              <h2>工作上下文</h2>
              <div className="ws-head-mini-actions">
                <button type="button" className="ws-text-btn" onClick={() => setContextOpen(true)}>编辑</button>
                <button type="button" className="ws-text-btn" onClick={() => setAgentContextOpen(true)}>Agent 上下文</button>
              </div>
            </div>
            <div className={`ws-context-ready${preparedAt ? ' is-ready' : ''}`}>
              <span className={`s8-dot ${preparedAt ? 'is-configured' : 'is-unset'}`} />
              <span>{preparedAt ? `上下文已准备 · ${relativeTime(preparedAt)}` : '尚未标记准备就绪'}</span>
              {!preparedAt && data.status !== 'submitted' && (
                <button type="button" className="ws-text-btn" onClick={() => void prepareContext()} disabled={prepare.isPending}>
                  {prepare.isPending ? '准备中…' : '标记准备就绪'}
                </button>
              )}
            </div>
            {business && (
              <div className="ws-business-row">
                <span className="ws-business-type">{business.type || '业务对象'}</span>
                <span className="ws-business-name">{business.name || business.id || '未命名'}</span>
                {business.id && <span className="mono ws-business-id">{business.id}</span>}
              </div>
            )}
            {business && <div className="ws-hint">本地 Agent 按这个业务对象读取上下文。</div>}
            <div className="ws-block-head ws-block-head-sub"><h2>目标</h2><span className="ws-block-hint">失焦自动保存</span></div>
            <textarea className="ws-goal-input" rows={4} value={goalDraft} onChange={(event) => setGoalDraft(event.target.value)} onBlur={() => void saveGoal()} placeholder="这次工作要交付什么？写清对象、范围与完成标准。" />
            <div className="ws-block-head ws-block-head-sub"><h2>工作要求</h2></div>
            <textarea className="ws-req-input" rows={3} value={requirementDraft} onChange={(event) => setRequirementDraft(event.target.value)} onBlur={() => void saveRequirement()} placeholder="约束、限制、不能做什么…" />
          </section>

          <section className="ws-block">
            <div className="ws-block-head">
              <h2>输入材料</h2>
              <button type="button" className="ws-text-btn" onClick={() => setInputOpen(true)}>添加</button>
            </div>
            {data.inputs.length === 0 && (
              <div className="ws-empty-inline">还没有输入。粘贴原始记录、选一份知识，或加入交付数据。</div>
            )}
            <div className="ws-input-list">
              {data.inputs.map((input) => (
                <div className="ws-input-row" key={input.id}>
                  <span className="ws-input-kind">{INPUT_LABEL[input.kind] ?? input.kind}</span>
                  <span className="ws-input-main">
                    <span className="ws-input-name" title={input.preview}>{input.name}</span>
                    <span className="ws-input-meta">{input.has_content ? `${input.chars} 字符` : (input.detail || input.ref || '无正文')}</span>
                  </span>
                  <button type="button" className="ws-row-remove" aria-label={`移除 ${input.name}`} onClick={() => removeInput.mutate(input.id)}>×</button>
                </div>
              ))}
            </div>
          </section>

          <section className="ws-block">
            <div className="ws-block-head">
              <h2>使用能力</h2>
              <button type="button" className="ws-text-btn" onClick={() => setInputOpen(true)}>加入能力</button>
            </div>
            {capabilityInputs.length > 0 ? (
              <div className="ws-cap-chain">
                {capabilityInputs.map((item, index) => (
                  <div className="ws-cap-chain-row" key={item.id}>
                    <span className="ws-cap-chain-index mono">{index + 1}</span>
                    <span className="ws-cap-chain-main">
                      <span className="ws-cap-name">{item.name}</span>
                      <span className="mono ws-cap-version">{item.ref}</span>
                      {item.detail && <span className="ws-cap-desc">{item.detail}</span>}
                    </span>
                    {index < capabilityInputs.length - 1 && <span className="ws-cap-chain-arrow" aria-hidden="true">→</span>}
                  </div>
                ))}
                <div className="ws-hint">按加入顺序形成能力组合；每一项仍需本地 Agent 实际执行并回传产物。</div>
              </div>
            ) : capability ? (
              <div className="ws-cap">
                <div className="ws-cap-top"><span className="ws-cap-name">{capability.name}</span><span className="mono ws-cap-version">v{capability.version}</span></div>
                <div className="ws-cap-desc">{capability.description || '已选能力'}</div>
                {capability.entry_skill && <div className="ws-cap-skill">入口技能：<span className="mono">{capability.entry_skill}</span></div>}
                <Link className="ws-cap-link" to={`/capabilities/${capability.key}`}>查看能力说明与权限 →</Link>
              </div>
            ) : (
              <div className="ws-empty-inline">未选择能力。中央编辑区仍可直接写产物；需要能力时从能力发现加入。</div>
            )}
          </section>

          <section className="ws-block">
            <div className="ws-block-head">
              <h2>协作 Agent</h2>
              <button type="button" className="ws-text-btn" onClick={() => setContextOpen(true)}>登记</button>
            </div>
            {agents.length === 0 && (
              <div className="ws-empty-inline">还没有登记 Agent。</div>
            )}
            <div className="ws-agent-list">
              {agents.map((item) => (
                <div className="ws-agent-row" key={item.id}>
                  <span className={`ws-role-badge is-${item.role}`}>{item.role === 'verifier' ? '验证' : item.role === 'producer' ? '生产' : item.role === 'manager' ? '管理' : '观察'}</span>
                  <span className="ws-agent-main">
                    <span className="ws-agent-name">{item.name}</span>
                    <span className="ws-agent-meta mono">{item.runtime || 'Runtime 未登记'}{item.capabilities?.length ? ` · ${item.capabilities.join('、')}` : ''}</span>
                  </span>
                </div>
              ))}
            </div>
          </section>

          <section className="ws-block" id="ws-verification-block">
            <div className="ws-block-head">
              <h2>独立验证</h2>
              <Link className="ws-text-btn" to={`/collab?workspace=${data.id}`}>处理</Link>
            </div>
            {!verificationState || verificationState.status === 'not_required' ? (
              <div className="ws-empty-inline">未开启独立验证。登记验证 Agent 并完成一次交接后，这里显示结论与产物版本。</div>
            ) : (
              <div className={`ws-verification-status is-${verificationState.status}`}>
                <div className="ws-verification-line">
                  <span className="ws-verification-dot" />
                  <span>{VERIFICATION_STATUS_LABEL[verificationState.status] ?? verificationState.status}</span>
                  {latestVerification && <span className="mono">{latestVerification.verdict}</span>}
                </div>
                {latestVerification && (
                  <>
                    <div className="ws-hint">{latestVerification.verifier_agent_name || latestVerification.verifier_agent_id} 核对 {latestVerification.items.length} 个产物版本 · {relativeTime(latestVerification.created_at)}</div>
                    <div className="mono ws-verification-manifest">
                      {latestVerification.items.map((item) => (
                        <span key={item.artifact_id} className={item.up_to_date ? 'is-ok' : 'is-stale'}>
                          {item.name} v{item.version}{item.up_to_date === false ? ` → v${item.current_version ?? '?'}` : ''}
                        </span>
                      ))}
                    </div>
                  </>
                )}
                {verificationState.status === 'stale' && <div className="ws-hint">产物在验证后被修改；提交前需重新验证，或明确覆盖。</div>}
                {verificationState.status === 'missing' && <div className="ws-hint">已开启验证协作但还没有结论；提交会被拒绝。</div>}
              </div>
            )}
          </section>

          <section className="ws-block">
            <div className="ws-block-head">
              <h2>执行计划</h2>
              <Link className="ws-text-btn" to={`/collab?workspace=${data.id}`}>编辑</Link>
            </div>
            <div className="ws-plan-list">
              {viewPlan.map((step) => (
                <button
                  type="button"
                  key={step.id}
                  className={`ws-plan-row${next?.id === step.id ? ' is-next' : ''}`}
                  onClick={() => { setHandoffStep(step.id); setHandoffOpen(true); }}
                >
                  <span className={`ws-step-dot is-${step.status}`} />
                  <span className="ws-plan-main">
                    <span className="ws-plan-title">{step.title}</span>
                    <span className="ws-plan-meta">
                      {step.status === 'done' && !step.result_id && step.note
                        ? step.note
                        : `${STEP_STATUS_LABEL[step.status]}${step.result_id ? ' · 已关联执行' : ''}`}
                    </span>
                  </span>
                  {next?.id === step.id && <span className="ws-plan-next">下一步</span>}
                </button>
              ))}
            </div>
          </section>

          <section className="ws-block">
            <div className="ws-block-head">
              <h2>产物</h2>
              <button type="button" className="ws-text-btn" onClick={() => setArtifactOpen(true)}>新建</button>
            </div>
            {data.artifacts.length === 0 && <div className="ws-empty-inline">还没有产物。新建一个 Markdown、JSON、CSV、代码或 HTML 文件开始写。</div>}
            <div className="ws-artifact-list">
              {data.artifacts.map((artifact) => (
                <button
                  type="button"
                  key={artifact.id}
                  className={`ws-artifact-row${selectedArtifact?.id === artifact.id ? ' active' : ''}`}
                  onClick={() => setSelectedArtifactId(artifact.id)}
                >
                  <span className="mono ws-artifact-name">{artifact.name}</span>
                  <span className="ws-artifact-meta">{ARTIFACT_KIND_LABEL[artifact.kind] ?? artifact.kind} · {bytes(artifact.size)} · v{artifact.version} / {artifact.version_count}</span>
                  {(artifact.source !== 'user' || artifact.execution_id) && <span className={`ws-artifact-source is-${artifact.source}`}>{artifactSourceLabel(artifact)}</span>}
                </button>
              ))}
            </div>
          </section>

          <section className="ws-block">
            <div className="ws-block-head"><h2>交付</h2><Link className="ws-text-btn" to="/deliveries">全部</Link></div>
            {activeDeliveries.length === 0 && (
              <div className="ws-empty-inline">
                {data.deliveries.length > 0 ? '交付已撤回；修改产物后可重新提交。' : '还没有提交。提交后才会进入交付中心。'}
              </div>
            )}
            {data.deliveries.map((delivery) => (
              <div key={delivery.id} className={`ws-delivery-row${delivery.revoked_at ? ' is-revoked' : ''}`}>
                <Link className="ws-delivery-main" to={`/deliveries/${encodeURIComponent(delivery.result_id)}`}>
                  <span className="mono">{delivery.run_id}</span>
                  <span className="ws-delivery-meta">{delivery.visibility === 'private' ? '仅自己' : delivery.visibility === 'team' ? '团队' : '公司'} · {relativeTime(delivery.created_at)}</span>
                </Link>
                {delivery.revoked_at ? (
                  <span className="ws-delivery-revoked">已撤回</span>
                ) : (
                  <button type="button" className="ws-delivery-revoke" onClick={() => void revokeDelivery(delivery.id, delivery.run_id)} disabled={revoke.isPending}>撤回</button>
                )}
              </div>
            ))}
          </section>
        </aside>

        <section className="ws-main-area" aria-label="主要生产区域">
          {selectedArtifact ? (
            <>
              <div className="ws-artifact-tabs">
                {data.artifacts.map((artifact) => (
                  <button
                    key={artifact.id}
                    type="button"
                    className={`ws-artifact-tab${artifact.id === selectedArtifact.id ? ' active' : ''}`}
                    onClick={() => setSelectedArtifactId(artifact.id)}
                  >
                    <span className="mono">{artifact.name}</span>
                    {artifact.id === selectedArtifact.id && <span className="ws-artifact-tab-dot" />}
                  </button>
                ))}
                <button type="button" className="ws-artifact-tab is-add" onClick={() => setArtifactOpen(true)}>＋</button>
              </div>
              <ArtifactEditor
                key={selectedArtifact.id}
                workspaceId={data.id}
                artifact={selectedArtifact}
                onSaved={(name) => toast.push(`已保存 ${name}`, 'ok', '产物已落盘')}
              />
            </>
          ) : (
            <div className="ws-empty-artifact">
              <div className="ws-empty-artifact-title">中央生产区还没有产物</div>
              <p>新建一个产物开始写。</p>
              <div className="ws-empty-artifact-actions">
                <button type="button" className="btn" onClick={() => setArtifactOpen(true)}>新建产物</button>
                {capability && <Link className="btn btn-quiet" to={`/capabilities/${capability.key}`}>查看能力说明</Link>}
              </div>
              <div className="ws-empty-artifact-note">产物空文件不会进入交付。提交前必须由你勾选并确认。</div>
            </div>
          )}
        </section>

        <aside className="ws-inspector" aria-label="协作与执行">
          <div className="ws-inspector-head">
            <h2>协作与执行</h2>
            <button type="button" className="ws-text-btn" onClick={() => setPanelOpen(false)}>收起</button>
          </div>

          <section className="ws-inspector-block">
            <div className="ws-inspector-label">本地 Runtime</div>
            <div className="ws-agent-line">
              <span className={`s8-dot ${agentConfigured ? 'is-configured' : 'is-unset'}`} />
              <span>{runtime?.agent_id || (agentConfigured ? '已配置，未登记到工作' : '未配置')}</span>
            </div>
            <div className="ws-hint">{agent.data?.last_sync_at ? `最近主动回报 ${relativeTime(agent.data.last_sync_at)}` : '没有主动回报记录'}</div>
            {onlineAgents.length > 0 && (
              <div className="ws-hint">已上报心跳：{onlineAgents.map((item) => `${item.name}(${item.runtime})`).join('、')} · 15 分钟内可派发</div>
            )}
            {collaboration.data?.workflow?.requires_independent_verification && (
              <div className="ws-hint">独立验证已开启：提交前需要覆盖当前产物版本的通过结论。</div>
            )}

            {!runtime && agentConfigured && <div className="ws-hint">到工作设置登记 Runtime，交接任务书会写明执行位置。</div>}
          </section>

          <section className="ws-inspector-block">
            <div className="ws-inspector-label">当前进度</div>
            {next ? (
              <>
                <div className="ws-next-title">{next.title}</div>
                <div className="ws-next-status">{statusPill(next.status)}<span className="ws-hint">{next.kind}</span></div>
                <p className="ws-next-instructions">{next.instructions || '没有节点说明。到协作画布补齐。'}</p>
                <div className="ws-inspector-actions">
                  <button type="button" className="btn btn-sm" onClick={() => { setHandoffStep(next.id); setHandoffOpen(true); }}>生成交接任务书</button>
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setLinkOpen(true)}>关联执行记录</button>
                </div>
              </>
            ) : (
              <div className="ws-hint">
                {data.status === 'submitted'
                  ? `已提交；计划中还有 ${data.plan.filter((step) => step.status !== 'done').length} 个提交后检查节点待处理。到交付详情核对证据与接受决定。`
                  : '所有节点都已完成。检查产物后提交交付。'}
              </div>
            )}
          </section>

          <section className="ws-inspector-block">
            <div className="ws-inspector-label">需要你处理</div>
            <ul className="ws-actions-list">
              {filledArtifacts.length === 0 && <li>中央区还没有非空产物，先写产物。</li>}
              {activeDeliveries.length === 0 && <li>{data.deliveries.length > 0 ? '当前没有有效交付；上次已撤回，可修改后重新提交。' : '还没有提交交付。'}</li>}
              {!runtime && <li>没有登记 Runtime；本地 Agent 的执行位置不明确。</li>}
              {data.plan.some((step) => step.status === 'failed' || step.status === 'blocked') && <li>计划里有失败/阻塞节点，到协作画布处理。</li>}
              {filledArtifacts.length > 0 && activeDeliveries.length > 0 && <li>已有交付；到交付详情核对哈希、来源与业务接受。</li>}
            </ul>
          </section>

          <section className="ws-inspector-block">
            <div className="ws-inspector-label">已关联执行</div>
            {ownExecutions.length === 0 && <div className="ws-hint">还没有关联真实执行记录。完成后可把交付挂到节点。</div>}
            {ownExecutions.map((execution) => (
              <Link key={execution.id} className="ws-execution-row" to={`/deliveries/${encodeURIComponent(execution.result_id)}`}>
                <span className="mono">{execution.run_id}</span>
                <span>{execution.result.task ?? '执行记录'} · {execution.artifact_count ?? execution.result.artifact_count ?? 0} 个产物已挂到工作</span>
                <span className="ws-hint">{relativeTime(execution.created_at)}{execution.artifact_ids?.length ? ` · 导入 ${execution.artifact_ids.length} 个` : ''}</span>
              </Link>
            ))}
          </section>

          <section className="ws-inspector-block">
            <div className="ws-inspector-label">记录</div>
            <div className="ws-timeline">
              {messages.length === 0 && <div className="ws-hint">还没有记录。</div>}
              {messages.map((item) => (
                <div className={`ws-timeline-row is-${item.role}`} key={item.id}>
                  <span className="ws-timeline-dot" />
                  <div className="ws-timeline-main">
                    <div className="ws-timeline-content">{item.content}</div>
                    <div className="ws-timeline-meta">{item.role === 'user' ? '你' : '系统'} · {relativeTime(item.created_at)}</div>
                  </div>
                </div>
              ))}
            </div>
            <div className="ws-note-box">
              <textarea className="ws-note-input" rows={2} value={note} onChange={(event) => setNote(event.target.value)} placeholder="记录一条决定或备注…" />
              <button type="button" className="btn btn-sm" onClick={() => void sendNote()} disabled={message.isPending || !note.trim()}>记录</button>
            </div>
          </section>
        </aside>
      </div>

      <footer className="ws-foot">
        <div className="ws-foot-left">
          <span className={`ws-save-dot ${workspace.isFetching ? 'is-saving' : 'is-saved'}`} />
          <span>{update.isPending || workspace.isFetching ? '正在写入云端…' : '所有改动已写入云端'}</span>
          <span className="ws-foot-sep" />
          <span className="mono">{selectedArtifact?.sha256 ? `sha256 ${shortHash(selectedArtifact.sha256, 12)}` : '未生成产物'}</span>
        </div>
        <div className="ws-foot-actions">
          {lastDelivery && <Link className="btn btn-sm btn-quiet" to={`/deliveries/${encodeURIComponent(lastDelivery.result_id)}`}>查看最近交付证据</Link>}
          <button type="button" className="btn btn-sm" onClick={() => setSubmitOpen(true)} disabled={filledArtifacts.length === 0}>{data.status === 'submitted' ? '提交新版本' : '提交交付'}</button>
        </div>
      </footer>

      <AddInputDialog open={inputOpen} onClose={() => setInputOpen(false)} workspace={data} />
      <NewArtifactDialog open={artifactOpen} onClose={() => setArtifactOpen(false)} workspace={data} />
      <ContextEditorDialog open={contextOpen} onClose={() => setContextOpen(false)} workspace={data} />
      <AgentContextDialog open={agentContextOpen} onClose={() => setAgentContextOpen(false)} workspace={data} />
      <SubmitDialog open={submitOpen} onClose={() => setSubmitOpen(false)} workspace={data} />
      <LinkExecutionDialog open={linkOpen} onClose={() => setLinkOpen(false)} workspace={data} />

      <Drawer open={handoffOpen} title={current ? `交接任务书 · ${current.title}` : '工作交接任务书'} kicker="本地执行" onClose={() => setHandoffOpen(false)}>
        {handoff.isLoading && <Loading label="正在生成交接任务书" />}
        {handoff.isError && <ErrorState error={handoff.error} retry={() => handoff.refetch()} />}
        {handoff.data && (
          <div className="stack">
            <div className="ws-handoff-actions">
              <CopyButton value={handoff.data.markdown} label="复制任务书" />
              <button
                type="button"
                className="btn btn-sm btn-quiet"
                onClick={() => {
                  const blob = new Blob([handoff.data.markdown], { type: 'text/markdown;charset=utf-8' });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = `${handoff.data.step_id}-handoff.md`;
                  link.click();
                  URL.revokeObjectURL(url);
                }}
              >
                下载
              </button>
            </div>
            <pre className="ws-handoff">{handoff.data.markdown}</pre>
            <div className="ws-dialog-note">目标、输入与节点说明。</div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
