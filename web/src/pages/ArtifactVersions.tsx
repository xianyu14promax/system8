import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  useRestoreWorkspaceArtifactVersion,
  useUpdateWorkspaceArtifact,
  useWorkspace,
  useWorkspaceArtifactVersions,
  useWorkspaceCollaboration,
} from '../lib/queries';
import { ApiError } from '../lib/api';
import { CopyButton, ErrorState, Loading } from '../components/ui';
import { Markdown } from '../components/markdown';
import { diffLines, diffStat } from '../lib/diff';
import {
  ObBar,
  ObEmpty,
  ObEvidence,
  ObFacts,
  ObPill,
  ObStat,
  ObTable,
} from '../components/objectpage';
import { useToast } from '../components/toast';
import { bytes, formatDate, relativeTime, shortHash } from '../lib/format';
import type { AcceptanceStatus, WorkspaceArtifactVersion } from '../lib/types';
import '../styles/artifactversions.css';

const WORKSPACE_STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '进行中',
  paused: '已暂停',
  ready: '待提交',
  submitted: '已提交',
};

const ACCEPTANCE_LABEL: Record<AcceptanceStatus, string> = {
  pass: '通过',
  fail: '未通过',
  not_run: '未运行',
};

const ACCEPTANCE_TONE: Record<AcceptanceStatus, 'ok' | 'danger' | 'warn'> = {
  pass: 'ok',
  fail: 'danger',
  not_run: 'warn',
};

const SOURCE_LABEL: Record<string, string> = {
  user: '人工',
  agent: 'Agent',
  import: '导入',
  restore: '恢复',
};

function messageOf(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return `${err.message}（${err.status} / ${err.code}）`;
  if (err instanceof Error) return err.message;
  return fallback;
}

function sourceLabel(source: string): string {
  return SOURCE_LABEL[source] ?? source ?? '—';
}

export function ArtifactVersions() {
  const { id = '', artifactId = '' } = useParams();
  const workspace = useWorkspace(id);
  const versions = useWorkspaceArtifactVersions(id, artifactId, Boolean(id && artifactId));
  const collab = useWorkspaceCollaboration(id);
  const restore = useRestoreWorkspaceArtifactVersion(id);
  const updateArtifact = useUpdateWorkspaceArtifact(id);
  const toast = useToast();
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [compareVersionId, setCompareVersionId] = useState<string>('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const list = useMemo<WorkspaceArtifactVersion[]>(() => {
    const rows = versions.data?.versions ?? [];
    return [...rows].sort((a, b) => b.version - a.version);
  }, [versions.data]);

  const current = list.find((row) => row.is_current) ?? null;
  const selected =
    list.find((row) => row.version === selectedVersion) ?? current ?? list[0] ?? null;

  const artifact = versions.data?.artifact ?? workspace.data?.artifacts.find((item) => item.id === artifactId) ?? null;

  // 验收状态：取未撤销交付中 manifest 覆盖本产物的那条；没有交付即「未提交」。
  const acceptance = useMemo(() => {
    const deliveries = workspace.data?.deliveries ?? [];
    const active = deliveries.filter((delivery) => !delivery.revoked_at);
    const matched = active.find((delivery) =>
      (delivery.artifact_manifest ?? []).some((entry) => entry.artifact_id === artifactId),
    );
    if (!matched) return { status: null as AcceptanceStatus | null, label: '未提交', tone: 'muted' as const };
    return {
      status: matched.acceptance_status,
      label: ACCEPTANCE_LABEL[matched.acceptance_status],
      tone: ACCEPTANCE_TONE[matched.acceptance_status],
    };
  }, [workspace.data, artifactId]);

  const selectedChars = selected ? selected.content?.length ?? 0 : 0;

  const verification = useMemo(() => {
    if (!selected) return null;
    const rows = collab.data?.verifications ?? [];
    return rows.find((row) => row.manifest.some((entry) => entry.artifact_id === artifactId && entry.version === selected.version))
      ?? rows.find((row) => row.manifest.some((entry) => entry.artifact_id === artifactId))
      ?? null;
  }, [collab.data, artifactId, selected]);

  const others = list.filter((row) => row.id !== selected?.id);
  const compareId = compareVersionId || others[0]?.id || '';
  const compare = others.find((row) => row.id === compareId) ?? null;
  const compareChars = compare ? compare.content?.length ?? 0 : 0;
  const diffRows = useMemo(
    () => (compare && selected ? diffLines(compare.content ?? '', selected.content ?? '') : []),
    [compare, selected],
  );
  const diff = diffStat(diffRows);
  const changedRows = diffRows.filter((row) => row.type !== 'same').slice(0, 40);

  if (workspace.isLoading) {
    return (
      <div className="av">
        <div className="av-state"><Loading label="正在读取工作" /></div>
      </div>
    );
  }
  if (workspace.isError || !workspace.data) {
    return (
      <div className="av">
        <div className="av-state">
          <ErrorState error={workspace.error} retry={() => void workspace.refetch()} />
          <Link className="av-back" to={`/work/${id}`}>返回工作详情</Link>
        </div>
      </div>
    );
  }
  if (!artifact) {
    return (
      <div className="av">
        <div className="av-state">
          <ErrorState error={new Error('找不到这个产物')} retry={() => void versions.refetch()} />
          <Link className="av-back" to={`/work/${id}`}>返回工作详情</Link>
        </div>
      </div>
    );
  }

  const workspaceStatus = WORKSPACE_STATUS_LABEL[workspace.data.status] ?? workspace.data.status;

  const onRestore = async () => {
    if (!selected || selected.is_current) return;
    const confirmed = window.confirm(`确认把产物恢复为 v${selected.version}？当前版本内容会被这版覆盖。`);
    if (!confirmed) return;
    try {
      await restore.mutateAsync({ artifactId, version: selected.version, note: '产物版本页恢复' });
      toast.push(`已恢复到 v${selected.version}，版本清单已刷新。`, 'ok', '版本已恢复');
      setSelectedVersion(null);
      setCompareVersionId('');
    } catch (err) {
      toast.push(messageOf(err, '恢复失败'), 'error', '恢复失败');
    }
  };

  const previewIsMarkdown = artifact.kind === 'markdown';
  const canEditCurrent = Boolean(current && artifact.editable);

  const startEdit = () => {
    setSelectedVersion(null);
    setDraft(current?.content ?? '');
    setEditing(true);
  };

  const saveEdit = async () => {
    if (!draft.trim()) {
      toast.push('正文不能为空。', 'error', '还没写完');
      return;
    }
    try {
      await updateArtifact.mutateAsync({ artifactId, content: draft });
      setEditing(false);
      setSelectedVersion(null);
      setCompareVersionId('');
      toast.push('已保存为新版本；此前绑定旧版本的验证结论会自动失效。', 'ok', '正文已更新');
    } catch (err) {
      toast.push(messageOf(err, '保存失败'), 'error', '保存失败');
    }
  };

  return (
    <div className="av">
      <header className="av-head">
        <div className="av-head-main">
          <Link to={`/work/${id}`} className="av-back">← 工作详情</Link>
          <div className="av-title-row">
            <h1 className="av-title">{artifact.name}</h1>
            <span className="mono av-artifact-id" title={artifact.id}>{artifact.id}</span>
          </div>
          <div className="av-sub">
            <span>更新 {relativeTime(artifact.updated_at ?? workspace.data.updated_at)}</span>
          </div>
        </div>
        <div className="av-head-meta">
          <div className="av-meta">
            <dt>负责人</dt>
            <dd className="mono">{workspace.data.person_id || '—'}</dd>
          </div>
          <div className="av-meta">
            <dt>阶段</dt>
            <dd>{workspaceStatus}</dd>
          </div>
          <div className="av-meta">
            <dt>所属工作</dt>
            <dd><Link to={`/work/${id}`}>{workspace.data.title}</Link></dd>
          </div>
        </div>
      </header>

      <div className="av-main">
        {/* 第一层：三个大数字 + 当前版本进度 */}
        <section className="av-stats" data-testid="version-stats">
          <ObStat label="版本数" value={list.length} sub={current ? `当前 v${current.version}` : '—'} />
          <ObStat
            label="当前版本"
            value={current ? `v${current.version}` : '—'}
            sub={current ? bytes(current.size) : '—'}
          />
          <ObStat
            label="验收状态"
            value={acceptance.label}
            tone={acceptance.tone}
            sub={acceptance.status === null ? '尚未提交交付' : undefined}
          />
        </section>
        <div className="av-progress" data-testid="version-progress">
          <ObBar value={1} max={Math.max(1, list.length)} tone="brand" />
          <span>当前版本 / 共 {list.length} 版</span>
        </div>

        {/* 第二层：版本表 */}
        <section className="av-block">
          <ObTable
            testId="version-table"
            head={['版本', '状态', '时间', '来源', '谁', '执行', '大小', 'sha256']}
          >
            {list.map((row) => (
              <tr
                key={row.id}
                data-testid="version-row"
                data-version={row.version}
                className={selected?.id === row.id ? 'is-on' : ''}
                onClick={() => setSelectedVersion(row.version)}
              >
                <td className="mono">v{row.version}</td>
                <td>
                  <ObPill tone={row.is_current ? 'ok' : 'muted'}>{row.is_current ? '当前' : '历史'}</ObPill>
                  {row.source === 'restore' ? <ObPill tone="warn">恢复</ObPill> : null}
                </td>
                <td title={formatDate(row.created_at)}>{relativeTime(row.created_at)}</td>
                <td>{sourceLabel(row.source)}</td>
                <td className="mono">{row.agent || '—'}</td>
                <td className="mono">{row.execution_id || '—'}</td>
                <td className="num">{bytes(row.size)}</td>
                <td className="mono" title={row.sha256}>{shortHash(row.sha256, 12)}</td>
              </tr>
            ))}
          </ObTable>
          {list.length === 0 ? <ObEmpty>还没有版本记录。</ObEmpty> : null}
        </section>

        {/* 第三层：来源 / 结果并排 + 内容预览 */}
        <section className="av-split">
          <div className="av-pane av-pane--source">
            <h2 className="av-pane-title">来源</h2>
            <ObFacts
              cols={2}
              rows={[
                { label: '来源', value: selected ? sourceLabel(selected.source) : '—' },
                { label: 'Agent', value: selected?.agent || '—', mono: true },
                { label: '执行 ID', value: selected?.execution_id || '—', mono: true },
                { label: '创建时间', value: selected ? formatDate(selected.created_at) : '—' },
              ]}
            />
            <h2 className="av-pane-title av-pane-title--sub">谁验的</h2>
            <ObFacts
              cols={2}
              testId="verifier-facts"
              rows={[
                { label: '验收人', value: verification?.verifier_agent_name || '—' },
                {
                  label: '结论',
                  value: verification
                    ? (verification.stale ? '已过期' : ({ pass: '通过', fail: '未通过', inconclusive: '结论不明' } as Record<string, string>)[verification.verdict] ?? verification.verdict)
                    : '未验',
                },
                { label: '验收时间', value: verification ? formatDate(verification.created_at) : '—' },
                { label: '验的版本', value: verification ? `v${verification.manifest.find((entry) => entry.artifact_id === artifactId)?.version ?? '—'}` : '—', mono: true },
              ]}
            />
          </div>
          <div className="av-pane av-pane--result">
            <div className="av-pane-head">
              <h2 className="av-pane-title">结果</h2>
              <span className="av-pane-meta">
                <span className="mono">{artifact.kind}</span>
                <span className="mono">{bytes(artifact.size)}</span>
                {canEditCurrent && !editing && (
                  <button type="button" className="btn btn-sm" data-testid="artifact-edit" onClick={startEdit}>
                    编辑正文
                  </button>
                )}
              </span>
            </div>
            {editing ? (
              <div className="av-editor-wrap" data-testid="artifact-editor-wrap">
                <textarea
                  className="av-editor"
                  data-testid="artifact-editor"
                  rows={14}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder="在这里写产物正文；保存后记为下一版。"
                />
                <div className="av-editor-actions">
                  <span className="av-editor-hint">保存后生成 v{(current?.version ?? 0) + 1}，旧版仍保留可对照。</span>
                  <button type="button" className="btn btn-sm" onClick={() => setEditing(false)} disabled={updateArtifact.isPending}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="artifact-save"
                    onClick={() => void saveEdit()}
                    disabled={updateArtifact.isPending || !draft.trim()}
                  >
                    {updateArtifact.isPending ? '保存中…' : '保存为新版本'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="av-preview">
                {!selected ? (
                  <ObEmpty>这一版还没有正文。</ObEmpty>
                ) : previewIsMarkdown ? (
                  <Markdown text={selected.content ?? ''} />
                ) : (
                  <pre className="av-pre">{selected.content ?? ''}</pre>
                )}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* 第四层：右栏证据 + 恢复 + 对照 */}
      <aside className="av-aside" data-testid="evidence-panel">
        <ObEvidence
          rows={[
            { k: 'sha256 全量', v: selected?.sha256 ?? '—', mono: true },
            { k: '大小', v: selected ? bytes(selected.size) : '—' },
            { k: '字符数', v: selectedChars },
            { k: '来源', v: selected ? sourceLabel(selected.source) : '—' },
            { k: 'Agent', v: selected?.agent || '—', mono: true },
            { k: '执行 ID', v: selected?.execution_id || '—', mono: true },
            { k: '创建时间', v: selected ? formatDate(selected.created_at) : '—' },
            { k: '是否当前', v: selected ? (selected.is_current ? '是' : '否') : '—' },
          ]}
        />
        <div className="av-aside-actions">
          <button
            type="button"
            className="btn btn-sm"
            data-testid="restore-version"
            onClick={() => void onRestore()}
            disabled={!selected || selected.is_current || restore.isPending}
            title={selected?.is_current ? '当前版本无需恢复' : '把这版恢复为当前版本'}
          >
            {restore.isPending ? '恢复中…' : '恢复此版本'}
          </button>
          <CopyButton value={selected?.sha256 ?? ''} label="复制哈希" />
        </div>

        <section className="av-compare" data-testid="version-compare">
          <h2 className="av-pane-title">对照上一版</h2>
          {list.length <= 1 ? (
            <ObEmpty>没有可对照的历史版本。</ObEmpty>
          ) : (
            <>
              <select
                className="select av-compare-select"
                aria-label="选择对照版本"
                value={compareId}
                onChange={(event) => setCompareVersionId(event.target.value)}
              >
                {others.map((row) => (
                  <option key={row.id} value={row.id}>
                    v{row.version} · {relativeTime(row.created_at)}
                  </option>
                ))}
              </select>
              {compare && selected ? (
                <dl className="av-compare-rows">
                  <div className="av-compare-row">
                    <dt>本版 v{selected.version}</dt>
                    <dd className="mono" title={selected.sha256}>{shortHash(selected.sha256, 16)}</dd>
                  </div>
                  <div className="av-compare-row">
                    <dt>对照 v{compare.version}</dt>
                    <dd className="mono" title={compare.sha256}>{shortHash(compare.sha256, 16)}</dd>
                  </div>
                  <div className="av-compare-row">
                    <dt>大小差</dt>
                    <dd className="mono">
                      {compare.size - selected.size >= 0 ? `+${compare.size - selected.size}` : compare.size - selected.size} B
                      （{bytes(selected.size)} → {bytes(compare.size)}）
                    </dd>
                  </div>
                  <div className="av-compare-row">
                    <dt>字符差</dt>
                    <dd className="mono">{compareChars - selectedChars >= 0 ? `+${compareChars - selectedChars}` : compareChars - selectedChars}</dd>
                  </div>
                  <div className="av-compare-row">
                    <dt>行差异</dt>
                    <dd className="mono">+{diff.added} / −{diff.removed}</dd>
                  </div>
                </dl>
              ) : null}
              {compare && selected && changedRows.length > 0 ? (
                <details className="av-diff" data-testid="version-diff">
                  <summary>逐行差异 {changedRows.length}{diff.added + diff.removed > changedRows.length ? `（前 ${changedRows.length} 行）` : ''}</summary>
                  <div className="av-diff-body">
                    {changedRows.map((row, index) => (
                      <div key={`${row.type}-${row.oldLine}-${row.newLine}-${index}`} className={`av-diff-row is-${row.type}`}>
                        <span className="av-diff-sign">{row.type === 'add' ? '+' : '−'}</span>
                        <span className="av-diff-text">{row.text || ' '}</span>
                      </div>
                    ))}
                  </div>
                </details>
              ) : null}
            </>
          )}
        </section>

        <section className="av-evidence">        </section>
      </aside>
    </div>
  );
}
