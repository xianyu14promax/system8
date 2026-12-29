import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Pill } from '../../components/ui';
import {
  useDraft,
  useUpdateDraft,
  useValidateDraft,
  usePublishDraft,
} from '../../lib/queries';
import { ApiError } from '../../lib/api';
import { useToast } from '../../components/toast';
import { formatDate, validationLevelLabel, draftStatusLabel } from '../../lib/format';
import type { PublisherFile, ValidationResult } from '../../lib/types';

function errorTitle(error: unknown): string {
  return error instanceof ApiError ? `${error.status} / ${error.code}` : 'REQUEST_FAILED';
}

function pathIsInvalid(path: string): boolean {
  const rel = path.trim();
  return !rel
    || rel.includes('..')
    || rel.includes('\\')
    || rel.startsWith('/')
    || rel.startsWith('./')
    || rel.startsWith('../')
    || rel === 'manifest.json'
    || rel.startsWith('versions/')
    || rel.includes(':');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function DraftEditor() {
  const { id = '' } = useParams();
  const toast = useToast();
  const draft = useDraft(id);
  const update = useUpdateDraft(id);
  const validate = useValidateDraft(id);
  const publish = usePublishDraft(id);

  const [version, setVersion] = useState('');
  const [note, setNote] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('');
  const [publisher, setPublisher] = useState('');
  const [visibility, setVisibility] = useState('company');
  const [team, setTeam] = useState('');
  const [entrySkill, setEntrySkill] = useState('');
  const [manifestText, setManifestText] = useState('{}');
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [files, setFiles] = useState<PublisherFile[]>([]);
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [ackWarnings, setAckWarnings] = useState(false);
  const [publishResult, setPublishResult] = useState<{ version: string; content_hash: string; target: string; published_at: string } | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const inited = useRef(false);

  const data = draft.data;
  const readOnly = Boolean(data && data.status !== 'draft');

  useEffect(() => {
    if (!data || inited.current) return;
    inited.current = true;
    const manifest = asRecord(data.manifest);
    setVersion(data.version);
    setNote(typeof manifest.release_notes === 'string' ? manifest.release_notes : data.note);
    setDescription(typeof manifest.description === 'string' ? manifest.description : '');
    setCategory(typeof manifest.category === 'string' ? manifest.category : '');
    setPublisher(typeof manifest.publisher === 'string' ? manifest.publisher : '');
    setVisibility(typeof manifest.visibility === 'string' ? manifest.visibility : 'company');
    setTeam(typeof manifest.team === 'string' ? manifest.team : '');
    setEntrySkill(typeof manifest.entry_skill === 'string' ? manifest.entry_skill : '');
    setManifestText(JSON.stringify(manifest, null, 2));
    setFiles(data.files.map((file) => ({ ...file })));
    setValidation(data.validation);
  }, [data]);

  const parseManifestText = (text: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setManifestError('清单文件必须是 JSON 对象，不能是数组或标量。');
        return null;
      }
      setManifestError(null);
      return parsed as Record<string, unknown>;
    } catch (error) {
      setManifestError(`JSON 解析失败：${error instanceof Error ? error.message : '语法错误'}。修正前不能保存或发布。`);
      return null;
    }
  };

  const setManifestField = (key: string, value: unknown) => {
    const parsed = parseManifestText(manifestText);
    if (!parsed) return;
    parsed[key] = value;
    setManifestText(JSON.stringify(parsed, null, 2));
  };

  const buildManifest = (): Record<string, unknown> | null => {
    if (advanced) return parseManifestText(manifestText);
    const parsed = parseManifestText(manifestText) ?? {};
    parsed.description = description;
    parsed.category = category;
    parsed.publisher = publisher;
    parsed.visibility = visibility;
    if (visibility === 'team') parsed.team = team;
    else delete parsed.team;
    parsed.entry_skill = entrySkill;
    parsed.release_notes = note;
    return parsed;
  };

  const saveDraft = async () => {
    setSaveError(null);
    const manifest = buildManifest();
    if (!manifest) {
      setSaveError('清单文件存在解析错误，请先修正。');
      return;
    }
    const invalidPath = files.find((file) => pathIsInvalid(file.path));
    if (invalidPath) {
      setSaveError(`文件路径不合法：${invalidPath.path}（禁止 ..、反斜杠、绝对路径、manifest.json 与 versions/ 前缀）。`);
      return;
    }
    try {
      const saved = await update.mutateAsync({ version: version.trim(), manifest, files, note });
      setValidation(saved.validation);
      toast.push('草稿已保存。', 'ok', '保存成功');
    } catch (error) {
      setSaveError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '保存草稿失败');
    }
  };

  const runValidate = async () => {
    setSaveError(null);
    const manifest = buildManifest();
    if (!manifest) {
      setSaveError('清单文件存在解析错误，请先修正后再校验。');
      return;
    }
    // 先落盘当前编辑，再请后端基于草稿内容校验。
    try {
      await update.mutateAsync({ version: version.trim(), manifest, files, note });
    } catch (error) {
      setSaveError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '保存草稿失败，无法校验');
      return;
    }
    try {
      const result = await validate.mutateAsync();
      setValidation(result);
      toast.push(`校验结果：${({ PASS: '通过', WARNING: '警告', FAIL: '未通过' } as Record<string, string>)[result.result] ?? result.result}（通过 ${result.summary.pass} / 警告 ${result.summary.warning} / 未通过 ${result.summary.fail}）`, result.result === 'FAIL' ? 'error' : 'ok', '校验完成');
    } catch (error) {
      setSaveError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '校验请求失败');
    }
  };

  const failCount = validation?.summary.fail ?? 0;
  const warnCount = validation?.summary.warning ?? 0;
  const canPublish = !readOnly && failCount === 0 && !manifestError && (warnCount === 0 || ackWarnings);

  const doPublish = async () => {
    setSaveError(null);
    try {
      const result = await publish.mutateAsync(ackWarnings);
      setPublishResult({ version: result.version, content_hash: result.content_hash, target: result.target, published_at: result.published_at });
      toast.push(`v${result.version} 已发布并写入磁盘。`, 'ok', '发布成功');
    } catch (error) {
      setSaveError(error instanceof ApiError ? `${error.status} / ${error.code}：${error.message}` : '发布失败');
    }
  };

  const patchFile = (index: number, patch: Partial<PublisherFile>) => {
    setFiles((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  if (draft.isLoading) return <div className="page"><Loading label="读取草稿" /></div>;
  if (draft.isError) return <div className="page"><ErrorState error={draft.error} retry={() => draft.refetch()} /></div>;
  if (!data) {
    return <div className="page"><ErrorState error={new ApiError(404, 'DRAFT_NOT_FOUND', '草稿不存在或无权读取')} /></div>;
  }

  return (
    <>
      <PageHead
        crumb={[
          { label: 'System 8' },
          { label: '发布者工作台', to: '/publisher' },
          { label: data.capability_key, to: `/publisher/${data.capability_key}` },
          { label: `草稿 ${data.version}` },
        ]}
        title={`草稿 · ${data.capability_key}@${version}`}
        lede={readOnly ? '该草稿已发布或已丢弃，禁止再编辑；后续修改必须新建更高版本草稿。' : '校验通过后才能发布。'}        actions={<Link className="btn btn-quiet" to={`/publisher/${data.capability_key}`}>返回详情</Link>}
      />

      {readOnly && (
        <Section index="00" title="只读状态">
          <div className="notice accent">
            草稿状态为「{draftStatusLabel[data.status] ?? data.status}」，所有字段已锁定。已发布版本不可覆盖；如需修改，请在能力详情页新建更高版本草稿。
          </div>
        </Section>
      )}

      {publishResult && (
        <Section index="00" title="发布结果">
          <div className="card">
            <div className="card-head"><span className="card-title">v{publishResult.version} 发布成功</span><Pill status="pass" label="已写入磁盘" /></div>
            <div className="stack">
              <div className="row-between small"><span className="muted">内容哈希</span><span className="mono" title={publishResult.content_hash}>{publishResult.content_hash}</span></div>
              <div className="row-between small"><span className="muted">写盘路径</span><span className="mono">{publishResult.target}</span></div>
              <div className="row-between small"><span className="muted">发布时间</span><span className="mono">{formatDate(publishResult.published_at)}</span></div>
            </div>
          </div>
        </Section>
      )}

      <div className="split">
        <div className="stack-lg">
      <Section index="01" title="基本信息">
        <div className="search-line" style={{ gridTemplateColumns: '160px 1fr 160px 160px' }}>
          <div className="field">
            <label className="field-label" htmlFor="draft-version">版本 *</label>
            <input id="draft-version" className="input mono" value={version} disabled={readOnly} onChange={(e) => setVersion(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="draft-desc">description</label>
            <input id="draft-desc" className="input" value={description} disabled={readOnly} onChange={(e) => { setDescription(e.target.value); setManifestField('description', e.target.value); }} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="draft-category">category</label>
            <input id="draft-category" className="input" value={category} disabled={readOnly} onChange={(e) => { setCategory(e.target.value); setManifestField('category', e.target.value); }} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="draft-publisher">publisher</label>
            <input id="draft-publisher" className="input" value={publisher} disabled={readOnly} onChange={(e) => { setPublisher(e.target.value); setManifestField('publisher', e.target.value); }} />
          </div>
        </div>
        <div className="search-line" style={{ gridTemplateColumns: '160px 160px 160px 1fr', marginTop: 12 }}>
          <div className="field">
            <label className="field-label" htmlFor="draft-visibility">visibility</label>
            <select id="draft-visibility" className="select" value={visibility} disabled={readOnly} onChange={(e) => { setVisibility(e.target.value); setManifestField('visibility', e.target.value); }}>
              {['company', 'team', 'person'].map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="draft-team">team</label>
            <input id="draft-team" className="input" value={team} disabled={readOnly || visibility !== 'team'} onChange={(e) => { setTeam(e.target.value); setManifestField('team', e.target.value); }} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="draft-entry">entry_skill</label>
            <input id="draft-entry" className="input mono" value={entrySkill} disabled={readOnly} onChange={(e) => { setEntrySkill(e.target.value); setManifestField('entry_skill', e.target.value); }} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="draft-notes">release_notes 发布说明</label>
            <input id="draft-notes" className="input" value={note} disabled={readOnly} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
      </Section>

      <Section index="02" title="清单文件（高级模式）" note="高级模式可直接编辑 JSON">
        <label className="check">
          <input type="checkbox" checked={advanced} onChange={(e) => setAdvanced(e.target.checked)} disabled={readOnly} />
          <span>进入高级 JSON 编辑模式</span>
        </label>
        <textarea
          className="textarea mono"
          style={{ minHeight: 180, marginTop: 10 }}
          value={manifestText}
          readOnly={readOnly}
          onChange={(e) => {
            setManifestText(e.target.value);
            parseManifestText(e.target.value);
          }}
        />
        {manifestError && (
          <div className="error-box" role="alert" style={{ marginTop: 10 }}>
            <div className="error-title">清单文件解析失败</div>
            <div className="error-body">{manifestError}</div>
          </div>
        )}
      </Section>

        </div>
        <div className="stack-lg">
      <Section index="03" title="文件列表" className="editor-files" note={`${files.length} 个 · 保存时全量替换`}>
        <div className="stack-lg">
          {files.map((file, index) => (
            <div className="card" key={index}>
              <div className="card-head">
                <span className="card-title mono">{file.path || '未命名文件'}</span>
                <button type="button" className="btn btn-sm btn-quiet" disabled={readOnly} onClick={() => setFiles((rows) => rows.filter((_, i) => i !== index))}>移除文件</button>
              </div>
              <div className="field" style={{ marginTop: 8 }}>
                <label className="field-label">路径 path</label>
                <input
                  className="input mono"
                  value={file.path}
                  disabled={readOnly}
                  onChange={(e) => patchFile(index, { path: e.target.value })}
                  placeholder="如 skills/dispatch/SKILL.md"
                />
              </div>
              <div className="field" style={{ marginTop: 10 }}>
                <label className="field-label">内容 content</label>
                <textarea className="textarea mono" style={{ minHeight: 84 }} value={file.content} readOnly={readOnly} onChange={(e) => patchFile(index, { content: e.target.value })} />
              </div>
            </div>
          ))}
          <div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={readOnly}
              onClick={() => setFiles((rows) => [...rows, { path: '', content: '' }])}
            >添加文件</button>
          </div>
        </div>
      </Section>

      <Section index="04" title="校验结果" className="editor-validate">
        {!validation && <div className="notice">尚未校验。点击「校验清单」开始检查。</div>}
        {validation && (
          <div className="stack-lg">
            <div className="row wrap" style={{ gap: 10 }}>
              <Pill status={validation.result === 'FAIL' ? 'fail' : validation.result === 'WARNING' ? 'warn' : 'pass'} label={`总览：${({ PASS: '通过', WARNING: '警告', FAIL: '未通过' } as Record<string, string>)[validation.result] ?? validation.result}`} />
              <span className="small muted">通过 {validation.summary.pass} · 警告 {validation.summary.warning} · 未通过 {validation.summary.fail}</span>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>级别</th><th>代码</th><th>说明</th></tr></thead>
                <tbody>
                  {validation.checks.map((check, index) => (
                    <tr key={`${check.code}-${index}`}>
                      <td><Pill status={check.level === 'FAIL' ? 'fail' : check.level === 'WARNING' ? 'warn' : 'pass'} label={validationLevelLabel[check.level]} /></td>
                      <td className="mono small">{check.code}</td>
                      <td className="small soft">{check.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Section>

      {saveError && (
        <div className="error-box" role="alert" style={{ marginTop: 16 }}>
          <div className="error-title">操作失败 · {errorTitle(saveError)}</div>
          <div className="error-body">{saveError}</div>
        </div>
      )}

      <div className="editor-actions">
        <Section index="05" title="操作">
          <div className="stack">
            <div className="row wrap" style={{ gap: 10 }}>
              <button type="button" className="btn" disabled={readOnly || update.isPending} onClick={saveDraft}>
                {update.isPending ? '保存中…' : '保存草稿'}
              </button>
              <button type="button" className="btn" disabled={readOnly || validate.isPending} onClick={runValidate}>
                {validate.isPending ? '校验中…' : '校验清单'}
              </button>
              {failCount > 0 && (
                <div className="notice" style={{ borderColor: 'var(--fail)' }}>
                  存在 {failCount} 条 FAIL，发布按钮已禁用；请先按上表修正后重新校验。
                </div>
              )}
              {warnCount > 0 && failCount === 0 && (
                <label className="check">
                  <input type="checkbox" checked={ackWarnings} onChange={(e) => setAckWarnings(e.target.checked)} disabled={readOnly} />
                  <span>我确认接受 {warnCount} 条警告，已知悉风险后继续发布。</span>
                </label>
              )}
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canPublish || publish.isPending}
                onClick={doPublish}
                title={failCount > 0 ? '存在 FAIL，不能发布' : warnCount > 0 && !ackWarnings ? '需要勾选接受警告' : undefined}
              >
                {publish.isPending ? '发布中…' : '发布'}
              </button>
            </div>
            {validation?.result === 'WARNING' && failCount === 0 && !ackWarnings && (
              <div className="notice">校验存在警告；未勾选确认将无法发布。</div>
            )}
          </div>
        </Section>
      </div>
        </div>
      </div>
    </>
  );
}
