import { Fragment, useEffect, useRef, useState, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loading, ErrorState } from '../components/ui';
import { useToast } from '../components/toast';
import { Markdown } from '../components/markdown';
import { HermesSyncDialog } from '../components/HermesSyncDialog';
import { api } from '../lib/api';
import {
  useAddChatMember,
  useAgentCatalog,
  useChatConversation,
  useChatModels,
  useCreateApproval,
  useDecideApproval,
  useDecision,
  useKnowledgeDoc,
  useKnowledgeDocuments,
  useSkills,
  useSession,
  useTeamMembers,
  useUpdateChatConversation,
  useUpdateChatMember,
  useWorkspace,
  type AgentCatalogItem,
  type ChatConversation,
  type ChatConversationSummary,
  type ChatMember,
  type ChatMessage,
  type ChatModelOption,
  type ChatPermission,
} from '../lib/queries';
import type { KnowledgeDoc, Workspace } from '../lib/types';
import { streamChatTurn, type ChatPart } from '../lib/chat-stream';
import { filterDuplicateStageTexts, formatSkillChipText, parseChatMode, partitionInputRefs, shouldShowAgentLive, shouldSuppressDeliverySummary, slashQueryOf, stripSlashToken, toolDisplayLabel } from '../lib/workbuddy-closure';
import { engineHintOf, harnessLabelOf, permissionNoteOf, resolveCliModelControl, validateHarnessModel } from '../lib/multiharness';
import {
  ActivityTimeline,
  AgentReasoning,
} from 'codex-ui-kit';
import 'codex-ui-kit/styles.css';
import '../styles/chat.css';

const TONE_COUNT = 6;

const STAGE_LABEL: Record<string, string> = {
  called: '队友 @ 接力',
  open: '群主 · 分工',
  summary: '群主 · 收口',
};

const PERMISSION_LABEL: Record<ChatPermission, string> = {
  'read-only': '只读',
  workspace: '可改工作区',
};

// 会话级工作模式下拉（与后端 CHAT_MODES 对齐）
const CHAT_MODE_OPTIONS: Array<{ key: 'craft' | 'plan' | 'ask'; label: string; hint: string }> = [
  { key: 'craft', label: '直接干', hint: '直接动手完成，能改工作区文件（权限档位内）' },
  { key: 'plan', label: '先出方案', hint: '先调研并给出方案，等你确认后才动手' },
  { key: 'ask', label: '只聊一聊', hint: '只回答问题，不读不改文件、不跑命令' },
];

type MemberLive = { running: boolean; activity: string };
type RefChip = { id: string; label: string };

function toneOf(name: string): number {
  let sum = 1;
  for (const ch of name || 'AI') sum += ch.codePointAt(0) ?? 0;
  return sum % TONE_COUNT;
}

function avatarText(name: string): string {
  const clean = (name || '').trim();
  return clean ? [...clean][0].toUpperCase() : 'AI';
}

function engineHint(name: string, harness?: string, label?: string): string {
  return engineHintOf(name, harness, label);
}

function baseName(dir: string): string {
  const parts = String(dir ?? '').split(/[\\/]/).filter(Boolean);
  return parts.pop() ?? dir;
}

function clockOf(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatRunMs(ms?: number): string {
  if (!ms || ms < 0) return '';
  if (ms < 1000) return '不到 1 秒';
  if (ms < 60000) return `${Math.round(ms / 1000)} 秒`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
}

function formatTurnDuration(ms?: number): string {
  const value = Number(ms || 0);
  if (!value || value <= 0) return '';
  if (value < 60000) return `${Math.max(1, Math.round(value / 1000))}s`;
  return `${Math.floor(value / 60000)}m${Math.round((value % 60000) / 1000)}s`;
}

function errorMessageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/* ---------- 交付卡（消息流内联） ---------- */

type InlineResultDetail = {
  artifact_manifest_sha256?: string;
  payload?: { acceptance?: { checklist?: string[] }; summary?: string; artifacts?: Array<{ name?: string; sha256?: string; size?: number }> };
};

function DeliveryCard({
  message,
  meId,
  onChanged,
  previousText = '',
  onOpenFile,
}: {
  message: ChatMessage;
  meId: string;
  onChanged: () => void;
  previousText?: string;
  onOpenFile?: (payload: { name: string; text: string; href: string; sha256?: string; size?: number }) => void;
}) {
  const meta = message.meta ?? {};
  const workspaceId = String(meta.workspace_id || message.workspace_id || '');
  const resultId = String(meta.result_id || '');
  const deliveryId = String(meta.delivery_id || '');
  const copied = meta.copied === true;
  const createdBy = String(meta.created_by || '');
  const wsQuery = useWorkspace(workspaceId);
  const ws: Workspace | undefined = wsQuery.data;
  const decisionMut = useDecision();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [rejectOpen, setRejectOpen] = useState(false);
  const [acceptOpen, setAcceptOpen] = useState(false);
  const [checked, setChecked] = useState<number[]>([]);
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<{ name: string; text: string; href: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [shareConfirm, setShareConfirm] = useState(false);
  const [expOpen, setExpOpen] = useState(false);
  const [expTitle, setExpTitle] = useState('');
  const [expLesson, setExpLesson] = useState('');
  const [expDone, setExpDone] = useState(false);

  const delivery = (ws?.deliveries ?? []).find((item) => item.id === deliveryId || (resultId && item.result_id === resultId)) ?? null;
  const decisionRaw = delivery?.decision?.decision ?? (meta.status === 'accepted' ? 'accepted' : meta.status === 'rejected' ? 'rejected' : 'pending');
  const revoked = Boolean(delivery?.revoked_at) || meta.status === 'revoked';
  const effectiveResultId = delivery?.result_id || resultId;
  const detailQuery = useQuery({
    queryKey: ['inline-result-detail', effectiveResultId],
    queryFn: ({ signal }) => api.get<InlineResultDetail>(`/api/v1/results/${encodeURIComponent(effectiveResultId)}`, signal),
    enabled: Boolean(effectiveResultId),
    staleTime: 5_000,
  });

  const files: Array<{ name: string; size?: number; sha256?: string }> = (() => {
    if (delivery?.artifact_manifest?.length) {
      return delivery.artifact_manifest.map((item) => ({ name: item.name, size: item.size, sha256: String((item as { sha256?: string }).sha256 || '') }));
    }
    return Array.isArray(meta.files) ? meta.files.map((f: { name?: string; size?: number; sha256?: string }) => ({ name: String(f?.name || ''), size: f?.size, sha256: String(f?.sha256 || '') })).filter((f: { name: string }) => f.name) : [];
  })();

  const checklist: string[] = (() => {
    if (Array.isArray(meta.checklist) && meta.checklist.length > 0) return meta.checklist.map((item: unknown) => String(item));
    const fromResult = (detailQuery.data?.payload?.acceptance?.checklist ?? []);
    return Array.isArray(fromResult) ? fromResult.map((item) => String(item)) : [];
  })();

  const isSelf = Boolean(createdBy && meId && createdBy === meId);
  const accepted = !revoked && decisionRaw === 'accepted';
  const rejected = !revoked && decisionRaw === 'rejected';
  const statusText = copied ? '原会话快照' : revoked ? '已撤回' : accepted ? '已验收通过' : rejected ? '已退回' : '待验收';
  const statusClass = copied ? 'is-copied' : revoked ? 'is-revoked' : accepted ? 'is-accepted' : rejected ? 'is-rejected' : 'is-pending';
  const rejectReason = String(delivery?.decision?.note || meta.reject_reason || '');
  // 以工作/交付记录的最新可见性为准（显式共享给团队后卡片要立即进入可验收状态），meta 只作兜底
  const visibility = String(delivery?.visibility || ws?.visibility || meta.visibility || 'private');
  const isPrivate = !copied && visibility === 'private';
  const canShare = isPrivate && (isSelf || Boolean(ws?.is_owner)) && !accepted && !rejected && !revoked;
  const decidedByName = String(meta.decided_by_name || delivery?.decision?.decided_by || '');
  const allChecked = checklist.length === 0 || checklist.every((_, index) => checked.includes(index));

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
    void queryClient.invalidateQueries({ queryKey: ['threads'] });
    void queryClient.invalidateQueries({ queryKey: ['inline-result-detail', effectiveResultId] });
    onChanged();
  };

  const doAccept = async () => {
    if (!effectiveResultId || busy || !allChecked) return;
    setBusy(true);
    try {
      await decisionMut.mutateAsync({ id: effectiveResultId, decision: 'accepted', note: '', checklist_confirmed: true });
      toast.push('已收下这份交付。', 'ok', '验收通过');
      setAcceptOpen(false);
      refresh();
    } catch (err) {
      toast.push(errorMessageOf(err, '验收未成功'), 'error', '验收失败');
    } finally {
      setBusy(false);
    }
  };

  const doReject = async () => {
    if (!effectiveResultId || busy) return;
    if (!note.trim()) return;
    setBusy(true);
    try {
      await decisionMut.mutateAsync({ id: effectiveResultId, decision: 'rejected', note: note.trim() });
      toast.push('已退回，退回理由会打回给原 Agent 继续改。', 'ok', '已退回');
      setRejectOpen(false);
      setNote('');
      refresh();
    } catch (err) {
      toast.push(errorMessageOf(err, '退回未成功'), 'error', '退回失败');
    } finally {
      setBusy(false);
    }
  };

  const shareToTeam = async () => {
    if (!workspaceId || busy) return;
    setBusy(true);
    try {
      // 复用既有工作透明度更新接口：同步工作、交付记录与结果可见范围，并写 workspace.shared 事件
      await api.put(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}`, { visibility: 'team' });
      toast.push('已共享给团队，同团队成员现在可以验收。', 'ok', '已共享给团队');
      setShareConfirm(false);
      refresh();
    } catch (err) {
      toast.push(errorMessageOf(err, '共享失败'), 'error', '共享失败');
    } finally {
      setBusy(false);
    }
  };

  const submitExperience = async () => {
    if (!effectiveResultId || busy) return;
    if (!expTitle.trim() || !expLesson.trim()) return;
    setBusy(true);
    try {
      await api.post(`/api/v1/results/${encodeURIComponent(effectiveResultId)}/experience`, {
        title: expTitle.trim(),
        lesson: expLesson.trim(),
        visibility: 'team',
      });
      setExpDone(true);
      setExpOpen(false);
      toast.push('已沉淀到资料库「经验」。', 'ok', '已登记经验');
    } catch (err) {
      toast.push(errorMessageOf(err, '登记经验失败'), 'error', '登记失败');
    } finally {
      setBusy(false);
    }
  };

  const openPreview = async (name: string, index: number) => {
    const local = (ws?.artifacts ?? []).find((a) => a.name === name);
    const href = effectiveResultId ? `/api/v1/results/${encodeURIComponent(effectiveResultId)}/artifacts/${index}` : '';
    let liveText = '';
    if (href) {
      try {
        const res = await fetch(href, { credentials: 'same-origin', headers: { 'x-system8-request': '1' } });
        if (res.ok) liveText = await res.text();
      } catch { /* 回退到本地缓存 */ }
    }
    const fallback = local && typeof local.content === 'string' && local.content.length > 0
      ? local.content
      : '正文未内嵌在当前详情中，可点击下方「下载原文件」获取云端存证文件；无权限时接口会拒绝。';
    const fileHit = files[index] || files.find((item) => item.name === name);
    let sha256 = String(fileHit?.sha256 || (local as { sha256?: string } | undefined)?.sha256 || '');
    let size = Number(fileHit?.size || (local as { size?: number } | undefined)?.size || 0);
    if ((!sha256 || !size) && effectiveResultId) {
      try {
        const detail = detailQuery.data ?? await api.get<InlineResultDetail>(`/api/v1/results/${encodeURIComponent(effectiveResultId)}`);
        const arts = Array.isArray(detail?.payload?.artifacts) ? detail.payload.artifacts : [];
        const hit = arts.find((item) => item.name === name) || arts[index];
        if (!sha256 && hit?.sha256) sha256 = String(hit.sha256);
        if (!size && hit?.size) size = Number(hit.size);
      } catch { /* 详情拿不到时保留空哈希 */ }
    }
    const payload = { name, text: liveText || fallback, href, sha256, size };
    if (onOpenFile) onOpenFile(payload);
    else setPreview(payload);
    void detailQuery.refetch();
  };

  /** 把文件正文作为「引用」送进输入框（走自定义事件，免得多层透传 props）。 */
  const quoteFile = async (name: string, index: number) => {
    const href = effectiveResultId ? `/api/v1/results/${encodeURIComponent(effectiveResultId)}/artifacts/${index}` : '';
    let text = '';
    if (href) {
      try {
        const res = await fetch(href, { credentials: 'same-origin', headers: { 'x-system8-request': '1' } });
        if (res.ok) text = await res.text();
      } catch { /* 回退到详情内嵌正文 */ }
    }
    if (!text) {
      const local = (ws?.artifacts ?? []).find((a) => a.name === name);
      if (local && typeof local.content === 'string') text = local.content;
    }
    window.dispatchEvent(new CustomEvent('s8:quote-from-file', {
      detail: { text: String(text || '').slice(0, 2000), label: name },
    }));
  };

  const verificationPhrase = (() => {
    if (accepted) return '已验收通过';
    if (meta.verification_overridden === true) return '人工覆盖放行';
    const status = String(meta.acceptance_status || 'not_run');
    if (status === 'passed' || status === 'pass') return '独立验证通过';
    if (status === 'stale') return '验证已过期';
    if (status === 'failed' || status === 'fail') return '验证未通过';
    return '未运行自动验证';
  })();
  const summaryRaw = String(meta.summary || '').trim();
  // 本机自动收集的交付：摘要固定为「本机自动收集：…」，老数据里那种被截断的半截话（≥115 字且没有句末标点）也不渲染
  const autoCollectedSummary = shouldSuppressDeliverySummary(summaryRaw);
  const summaryText = !autoCollectedSummary && summaryRaw && !(previousText && (previousText.includes(summaryRaw) || summaryRaw.includes(previousText.trim())))
    ? ([...summaryRaw].length > 60 ? `${[...summaryRaw].slice(0, 60).join('')}…` : summaryRaw)
    : '';

  const primaryName = String(files[0]?.name || meta.title || '交付成果');
  const primarySize = Number(files[0]?.size || 0);
  const sizeText = primarySize ? `${Math.max(1, Math.round(primarySize / 1024))} KB` : '';
  const extraFiles = Math.max(0, files.length - 1);

  return (
    <div className={`chat-delivery-card${copied ? ' is-copied' : ''}`} data-testid={`delivery-card-${deliveryId || resultId}`} data-delivery-id={deliveryId}>
      <button
        type="button"
        className="chat-delivery-filebar chat-delivery-open"
        data-testid="delivery-file-open"
        title={`打开 ${primaryName} 预览`}
        onClick={() => void openPreview(files[0]?.name || primaryName, 0)}
      >
        <span className="chat-delivery-file-ico" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 2.5h6l4 4v11H5z" /><path d="M11 2.5v4h4" /><path d="M7.5 11h5M7.5 14h3.5" />
          </svg>
        </span>
        <span className="chat-delivery-open-main">
          <span className="chat-delivery-open-name">{primaryName}{extraFiles > 0 ? ` 等 ${files.length} 个文件` : ''}</span>
          <span className="chat-delivery-open-meta">
            {sizeText && <span className="chat-delivery-size">{sizeText}</span>}
            <span className={`chat-delivery-status ${statusClass}`} data-testid="delivery-card-status">{statusText}</span>
            <span className="chat-delivery-verify">{verificationPhrase}</span>
          </span>
        </span>
        <span className="chat-delivery-open-arrow" aria-hidden="true">›</span>
      </button>
      {files.length > 1 && (
        <div className="chat-extra-files" data-testid="delivery-extra-files">
          {files.slice(1).map((file, idx) => (
            <button
              key={`${file.name}-${idx}`}
              type="button"
              className="chat-extra-file"
              data-testid={`delivery-file-item-${idx + 1}`}
              title={`打开 ${file.name} 预览`}
              onClick={() => void openPreview(file.name, idx + 1)}
            >
              <span className="chat-extra-file-ico" aria-hidden="true">{String(file.name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4)}</span>
              <span className="chat-extra-file-name">{file.name}</span>
            </button>
          ))}
        </div>
      )}
      {summaryText && <div className="chat-delivery-summary">{summaryText}</div>}
      {copied && <div className="chat-delivery-copied-note">仅作原会话快照展示，不能在这里验收或退回。</div>}
      {rejected && rejectReason && <div className="chat-delivery-reason" data-testid="delivery-reject-reason">退回原因：{rejectReason}{decidedByName ? ` · 由 ${decidedByName}` : ''}</div>}
      {accepted && <div className="chat-delivery-done">已验收通过{decidedByName ? ` · 由 ${decidedByName}` : ''}</div>}
      <div className="chat-delivery-actions chat-delivery-links">
        <button
          type="button"
          className="chat-link-btn"
          data-testid="delivery-quote-btn"
          title="把这份文件的正文引用到输入框，再补充你的批注"
          onClick={() => void quoteFile(files[0]?.name || primaryName, 0)}
        >
          引用文件
        </button>
        {!copied && !accepted && !rejected && !revoked && (
          isSelf || (canShare && isPrivate) ? (
            <>
              <span className="chat-delivery-selfhint" data-testid="delivery-self-hint">{isSelf ? '你提交的交付，需他人验收' : '私有交付需提交人共享给团队后才能验收'}</span>
              {canShare && (
                <span className="chat-delivery-share" data-testid="delivery-share-hint">
                  <button type="button" className="chat-link-btn" data-testid="delivery-share-btn" disabled={busy} onClick={() => setShareConfirm(true)}>共享给团队</button>
                </span>
              )}
            </>
          ) : isPrivate ? (
            <span className="chat-delivery-selfhint">私有交付需提交人共享给团队后才能验收</span>
          ) : (
            <>
              <button type="button" className="chat-link-btn chat-delivery-action" data-testid="delivery-accept-btn" disabled={busy || !effectiveResultId} onClick={() => { setAcceptOpen((prev) => !prev); setChecked([]); setRejectOpen(false); }}>收下</button>
              <button type="button" className="chat-link-btn chat-delivery-action" data-testid="delivery-reject-btn" disabled={busy || !effectiveResultId} onClick={() => { setRejectOpen((prev) => !prev); setAcceptOpen(false); }}>退回</button>
            </>
          )
        )}
      </div>
      {acceptOpen && !isSelf && allChecked !== undefined && (
        <div className="chat-delivery-acceptbox" data-testid="delivery-accept-box">
          {checklist.length > 0 ? (
            <>
              <div className="chat-subtle">逐项勾选交付清单后才能通过：</div>
              <ul className="chat-check-list">
                {checklist.map((item, index) => (
                  <li key={index}>
                    <label className="chat-check-row">
                      <input
                        type="checkbox"
                        data-testid={`delivery-check-${index}`}
                        checked={checked.includes(index)}
                        onChange={(event) => {
                          setChecked((prev) => (event.target.checked ? [...new Set([...prev, index])] : prev.filter((n) => n !== index)));
                        }}
                      />
                      <span>{item}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <div className="chat-subtle">这份交付没有附清单，可直接通过。</div>
          )}
          <div className="chat-delivery-rejectactions">
            {!allChecked && <span className="chat-delivery-selfhint" data-testid="delivery-check-hint">请先勾选清单（还差 {checklist.filter((_, i) => !checked.includes(i)).length} 项）</span>}
            <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setAcceptOpen(false)}>取消</button>
            <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" data-testid="delivery-confirm-pass" disabled={busy || !allChecked} onClick={() => void doAccept()}>
              {busy ? '提交中…' : '确认通过'}
            </button>
          </div>
        </div>
      )}
      {rejectOpen && !isSelf && !accepted && !rejected && (
        <div className="chat-delivery-rejectbox">
          <textarea
            className="chat-delivery-textarea"
            rows={2}
            data-testid="delivery-reject-note"
            value={note}
            placeholder="写清哪里不对、要改什么，退回理由会直接打回给原 Agent"
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="chat-delivery-rejectactions">
            <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setRejectOpen(false)}>取消</button>
            <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" data-testid="delivery-reject-submit" disabled={busy || !note.trim()} onClick={() => void doReject()}>
              {busy ? '处理中…' : '确认退回'}
            </button>
          </div>
        </div>
      )}
      {accepted && !copied && !expDone && (
        <div className="chat-delivery-exp">
          <button type="button" className="chat-link-btn" data-testid="delivery-exp-btn" onClick={() => { setExpTitle(String(meta.title || '交付经验')); setExpLesson(String(meta.summary || '')); setExpOpen(true); }}>登记为经验</button>
        </div>
      )}
      {expDone && <div className="chat-delivery-done" data-testid="delivery-exp-done">已登记经验</div>}
      {shareConfirm && (
        <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="共享给团队" onClick={(event) => { if (event.target === event.currentTarget) setShareConfirm(false); }}>
          <div className="wsx-dialog" data-testid="delivery-share-dialog">
            <div className="wsx-dialog-head">
              <strong>共享给团队并发起验收？</strong>
              <button type="button" className="wsx-link" onClick={() => setShareConfirm(false)}>关闭</button>
            </div>
            <p className="wsx-sub">将把这项工作的可见范围改为团队共享，同团队成员可查看工作与交付并验收。确定继续？</p>
            <div className="wsx-dialog-actions">
              <button type="button" className="wsx-btn" onClick={() => setShareConfirm(false)}>取消</button>
              <button type="button" className="wsx-btn wsx-btn--primary" data-testid="delivery-share-confirm" disabled={busy} onClick={() => void shareToTeam()}>{busy ? '处理中…' : '确定共享'}</button>
            </div>
          </div>
        </div>
      )}
      {expOpen && (
        <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="登记为经验" onClick={(event) => { if (event.target === event.currentTarget) setExpOpen(false); }}>
          <div className="wsx-dialog" data-testid="delivery-exp-dialog">
            <div className="wsx-dialog-head">
              <strong>登记为经验</strong>
              <button type="button" className="wsx-link" onClick={() => setExpOpen(false)}>关闭</button>
            </div>
            <label className="wsx-field">
              <span>经验标题</span>
              <input className="wsx-input" data-testid="delivery-exp-title" value={expTitle} onChange={(event) => setExpTitle(event.target.value)} />
            </label>
            <label className="wsx-field">
              <span>经验要点</span>
              <textarea className="wsx-textarea" rows={3} data-testid="delivery-exp-lesson" value={expLesson} onChange={(event) => setExpLesson(event.target.value)} />
            </label>
            <div className="wsx-dialog-actions">
              <button type="button" className="wsx-btn" onClick={() => setExpOpen(false)}>取消</button>
              <button type="button" className="wsx-btn wsx-btn--primary" data-testid="delivery-exp-submit" disabled={busy || !expTitle.trim() || !expLesson.trim()} onClick={() => void submitExperience()}>{busy ? '提交中…' : '登记经验（团队可见）'}</button>
            </div>
          </div>
        </div>
      )}
      {preview && (
        <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label={`预览 ${preview.name}`} onClick={(event) => { if (event.target === event.currentTarget) setPreview(null); }}>
          <div className="wsx-dialog" style={{ maxWidth: 760, width: '90vw' }} data-testid="delivery-file-preview">
            <div className="wsx-dialog-head">
              <strong>{preview.name}</strong>
              <button type="button" className="wsx-link" onClick={() => setPreview(null)}>关闭</button>
            </div>
            <pre className="wsx-event-payload" style={{ maxHeight: '55vh', overflow: 'auto', whiteSpace: 'pre-wrap' }}>{preview.text}</pre>
            <div className="wsx-dialog-actions">
              {preview.href && <a className="wsx-btn" href={`${preview.href}?download=1`}>下载原文件</a>}
              <button type="button" className="wsx-btn wsx-btn--primary" onClick={() => setPreview(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- 审批确认卡（对话流内联） ---------- */

function ApprovalCard({ message, onChanged }: { message: ChatMessage; onChanged: () => void }) {
  const meta = message.meta ?? {};
  const approvalId = String(meta.approval_id || '');
  const decide = useDecideApproval();
  const toast = useToast();
  const [reasonOpen, setReasonOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const copied = meta.copied === true;
  const status = String(meta.status || 'pending');
  const pending = !copied && status === 'pending';
  // 本机 CLI 运行中实时拦截的审批：同一个 Agent 进程正挂在工具调用上，等这一步拍板
  const runtimeOrigin = !copied && String(meta.origin || '') === 'runtime';
  const expired = !copied && status === 'expired';
  const canceled = !copied && status === 'canceled';
  const agentName = String(meta.agent_name || message.author_name || 'Agent');
  const summary = String(meta.summary || message.content || '');
  const headLabel = copied
    ? '历史审批（原会话快照）'
    : pending
      ? '等你确认'
      : status === 'approved'
        ? '已允许'
        : status === 'rejected'
          ? '已拒绝'
          : expired
            ? '已过期'
            : canceled
              ? '已取消'
              : '已归档';
  const cardTone = pending ? ' is-pending' : (status === 'rejected' || expired || canceled) ? ' is-rejected' : ' is-approved';

  const submit = async (decision: 'approve' | 'reject') => {
    if (!approvalId || busy) return;
    if (decision === 'reject' && !reason.trim()) return;
    setBusy(true);
    try {
      await decide.mutateAsync({ approvalId, decision, reason: reason.trim() });
      toast.push(
        decision === 'approve'
          ? (runtimeOrigin ? '已允许，Agent 继续执行。' : '已允许这一次，Agent 会继续执行。')
          : (runtimeOrigin ? '已拒绝，Agent 会换用不越权的方式继续。' : '已拒绝，理由会打回给 Agent 继续改。'),
        'ok',
        decision === 'approve' ? '已允许' : '已拒绝',
      );
      onChanged();
    } catch (err) {
      toast.push(errorMessageOf(err, '裁决未成功'), 'error', '操作失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`chat-approval-card${cardTone}${runtimeOrigin ? ' is-runtime' : ''}`} data-testid={`chat-approval-${approvalId}`} data-approval-id={approvalId} data-origin={runtimeOrigin ? 'runtime' : 'manual'}>
      <div className="chat-approval-head">
        <b>{headLabel}</b>
        <span className="chat-approval-agent">{agentName}</span>
        {runtimeOrigin && pending && <span className="chat-approval-origin" data-testid="approval-origin-tag">运行中的 Agent 在等这一步</span>}
      </div>
      <div className="chat-approval-summary">{summary}</div>
      {pending ? (
        <>
          <div className="chat-approval-actions">
            <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" data-testid="approval-allow-btn" disabled={busy} onClick={() => void submit('approve')}>{runtimeOrigin ? '允许' : '允许这一次'}</button>
            <button type="button" className="wsx-btn wsx-btn--sm" data-testid="approval-reject-btn" disabled={busy} onClick={() => setReasonOpen((prev) => !prev)}>拒绝</button>
          </div>
          {reasonOpen && (
            <div className="chat-approval-rejectbox">
              <textarea
                className="chat-delivery-textarea"
                rows={2}
                data-testid="approval-reject-reason"
                value={reason}
                placeholder="写一句拒绝理由，Agent 会据此改用不越权的方式继续"
                onChange={(event) => setReason(event.target.value)}
              />
              <div className="chat-approval-rejectactions">
                <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setReasonOpen(false)}>取消</button>
                <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" data-testid="approval-reject-submit" disabled={busy || !reason.trim()} onClick={() => void submit('reject')}>
                  {busy ? '处理中…' : '确认拒绝'}
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="chat-approval-result" data-testid="approval-decision-result" data-status={copied ? 'copied' : status}>
          {copied ? '仅作分支历史展示，不能在这里操作' : headLabel}
          {meta.decided_by_name ? ` · 由 ${meta.decided_by_name}` : ''}
          {(status === 'rejected' || expired || canceled) && meta.decision_reason ? ` · 理由：${meta.decision_reason}` : ''}
        </div>
      )}
    </div>
  );
}

/* ---------- Notice 行（低调灰字，可展开） ---------- */

function NoticeLine({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const text = String(message.content || '').trim();
  const long = text.length > 72 || text.includes('\n');
  return (
    <div
      className={`chat-notice-line${open ? ' is-open' : ''}`}
      data-testid="chat-notice-line"
      data-notice-kind={String(message.meta?.kind || '')}
      title={message.author_name || ''}
      onClick={() => long && setOpen((prev) => !prev)}
      role={long ? 'button' : undefined}
    >
      {text}
    </div>
  );
}

/* ---------- 消息来源（assistant 消息下的淡灰小字，点击可看原文） ---------- */

function SourceTitle({ docId, onPreview }: { docId: string; onPreview: (doc: KnowledgeDoc) => void }) {
  const doc = useKnowledgeDoc(docId);
  const title = doc.data?.title || '';
  if (!title) return null;
  return (
    <button type="button" className="chat-source-link" title={`查看《${title}》原文`} onClick={() => doc.data && onPreview(doc.data)}>
      {title}
    </button>
  );
}

function MessageSources({ meta }: { meta?: Record<string, any> }) {
  const rawIds = meta?.sources?.knowledge_doc_ids ?? meta?._context_provenance?.knowledge_doc_ids;
  const ids: string[] = Array.isArray(rawIds)
    ? [...new Set(rawIds.map((item: unknown) => String(item ?? '').trim()).filter(Boolean))].slice(0, 10)
    : [];
  const [preview, setPreview] = useState<KnowledgeDoc | null>(null);
  const queries = useQueries({
    queries: ids.map((docId) => ({
      queryKey: ['knowledge-doc', docId],
      queryFn: ({ signal }: { signal: AbortSignal }) => api.get<KnowledgeDoc>(`/api/v1/knowledge/documents/${encodeURIComponent(docId)}`, signal),
      retry: false,
    })),
  });
  const visibleIds = ids.filter((_, index) => Boolean((queries[index]?.data as KnowledgeDoc | undefined)?.title));
  if (visibleIds.length === 0) return null;
  const shown = visibleIds.slice(0, 2);
  const rest = visibleIds.length - shown.length;
  return (
    <div className="chat-msg-sources" data-testid="message-sources">
      <span>来源：</span>
      {shown.map((docId, index) => (
        <Fragment key={docId}>
          {index > 0 && <span className="chat-source-sep">·</span>}
          <SourceTitle docId={docId} onPreview={setPreview} />
        </Fragment>
      ))}
      {rest > 0 && <span className="chat-source-more">等 {visibleIds.length} 份</span>}
      {preview && (
        <div
          className="wsx-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={preview.title}
          onClick={(event) => { if (event.target === event.currentTarget) setPreview(null); }}
        >
          <div className="wsx-dialog chat-source-preview" data-testid="knowledge-source-preview">
            <div className="wsx-dialog-head">
              <strong>{preview.title}</strong>
              <button type="button" className="wsx-link" onClick={() => setPreview(null)}>关闭</button>
            </div>
            <pre className="wsx-event-payload" style={{ maxHeight: '55vh', overflow: 'auto', whiteSpace: 'pre-wrap' }}>{preview.body}</pre>
          </div>
        </div>
      )}
    </div>
  );
}

type TurnProcessItem = {
  type: 'thinking' | 'tool' | 'text';
  id: string;
  text?: string;
  tool?: string;
  label?: string;
  detail?: string;
  status?: string;
  at?: string;
};

function toolIconOf(tool?: string): ReactNode {
  const name = String(tool || '').toLowerCase();
  if (/bash|command|shell|exec|terminal/.test(name)) {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 4l4 4-4 4M9 12h4" />
      </svg>
    );
  }
  if (/search|grep|glob|find|web|query/.test(name)) {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <circle cx="7" cy="7" r="4" /><path d="M10 10l3.2 3.2" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2h5l3 3v9H4z M9 2v3h3" />
    </svg>
  );
}

/** 回合用到的 parts：按 id 去重保序。 */
function dedupeTurnParts(message: ChatMessage): TurnProcessItem[] {
  const raw = Array.isArray(message.meta?.parts) ? (message.meta.parts as TurnProcessItem[]) : [];
  const seen = new Set<string>();
  const out: TurnProcessItem[] = [];
  for (const part of raw) {
    if (!part || !part.id || seen.has(part.id)) continue;
    seen.add(part.id);
    out.push(part);
  }
  return out;
}

function activityTurnParts(message: ChatMessage): TurnProcessItem[] {
  return (Array.isArray(message.activities) ? message.activities : []).map((activity) => ({
    type: 'tool' as const,
    id: activity.id,
    tool: activity.tool,
    label: activity.label,
    detail: activity.detail,
    status: 'done',
    at: activity.at,
  }));
}

/**
 * 回合视图：把「过程」与「干净正文」拆开。
 * - 没有任何 text part（老消息、纯模型消息）：正文仍是 message.content，过程是 thinking/tool 全量。
 * - 有 text part：最后一个非空 text 是正文，其余（含中间阶段话）全部进折叠区。
 * - streaming 时最后一段可能还没落进 parts：用游标在 content 里切出正在打的部分。
 */
function buildTurnView(message: ChatMessage): { bodyText: string; processItems: TurnProcessItem[] } {
  const ordered = dedupeTurnParts(message);
  const textParts = ordered.filter((item) => item.type === 'text' && String(item.text || '').trim());
  if (textParts.length === 0) {
    const base = ordered.length > 0 ? ordered : activityTurnParts(message);
    return {
      bodyText: message.content || '',
      processItems: filterDuplicateStageTexts(base),
    };
  }
  const lastText = textParts[textParts.length - 1];
  const lastTextIdx = ordered.indexOf(lastText);
  if (message.status === 'streaming') {
    // 游标必须跳过「所有已封口的 text 段」，不能是 slice(0,-1)：
    // 否则第 1 段已封口、第 2 段正在逐字打时，游标停在 0，正文会把阶段话一起吞进去。
    let cursor = 0;
    let located = true;
    for (const part of textParts) {
      const t = String(part.text || '');
      const pos = cursor <= message.content.length ? message.content.indexOf(t, cursor) : -1;
      if (pos >= 0) cursor = pos + t.length;
      else { located = false; break; }
    }
    const tail = located ? message.content.slice(cursor).trim() : '';
    if (tail) {
      // 正在打新一段：已封口阶段话全留在过程线里，正文只放正在打的内容（零重复）
      return { bodyText: tail, processItems: filterDuplicateStageTexts(ordered) };
    }
    // 刚封完一段还没开始下一段（或在跑工具/思考）：最后一段留在正文位，并从过程区排除它（不重复）
    return { bodyText: String(lastText.text || ''), processItems: filterDuplicateStageTexts(ordered.filter((_, idx) => idx !== lastTextIdx)) };
  }
  return { bodyText: String(lastText.text || ''), processItems: filterDuplicateStageTexts(ordered.filter((_, idx) => idx !== lastTextIdx)) };
}

/**
 * 流式进行中把服务端用户消息的排队/取消状态合并进本地 live：
 * 只动 role === 'user' 的消息，绝不覆盖正在流式更新的 assistant（否则会把刚推的 parts 冲掉）。
 */
function mergeUserMessagesIntoLive(liveList: ChatMessage[], serverList: ChatMessage[]): ChatMessage[] {
  const serverUsers = new Map(serverList.filter((m) => m.role === 'user').map((m) => [m.id, m]));
  const seen = new Set<string>();
  const merged = liveList.map((item) => {
    if (item.role !== 'user') return item;
    const hit = serverUsers.get(item.id);
    seen.add(item.id);
    if (!hit) return item;
    return { ...item, status: hit.status, skipped: hit.skipped, meta: { ...(item.meta ?? {}), ...(hit.meta ?? {}) } };
  });
  const extras = serverList.filter((m) => m.role === 'user' && !seen.has(m.id) && !m.meta?.queued && !(m.status === 'canceled' && m.skipped));
  if (extras.length === 0) return merged;
  const out = [...merged];
  for (const extra of extras) {
    const idx = out.findIndex((m) => m.role === 'assistant' && String(m.created_at || '') > String(extra.created_at || ''));
    if (idx >= 0) out.splice(idx, 0, extra);
    else out.push(extra);
  }
  return out;
}

function TurnProcessBlock({ message, items, approvals = [], onApprovalChanged }: { message: ChatMessage; items?: TurnProcessItem[]; approvals?: ChatMessage[]; onApprovalChanged?: () => void }) {
  const processItems = items ?? filterDuplicateStageTexts(buildTurnView(message).processItems);
  const streaming = message.status === 'streaming';
  if (processItems.length === 0 && !streaming && approvals.length === 0) return null;
  const [open, setOpen] = useState(() => processItems.length <= 20);
  const lastItem = processItems[processItems.length - 1];
  const summary = streaming
    ? `正在执行…${lastItem?.label ? ` · ${String(lastItem.label).slice(0, 24)}` : ''}`
    : message.status === 'canceled'
      ? '已取消'
      : message.status === 'error'
        ? '执行未完成'
        : (formatTurnDuration(message.duration_ms) ? `已完成 ${formatTurnDuration(message.duration_ms)}` : '已完成');
  const approvalIdOf = (approval: ChatMessage) => String(approval.meta?.approval_id || approval.id || '');
  const toolIdOf = (approval: ChatMessage) => String(approval.meta?.tool_use_id || '');
  const toolIds = new Set(processItems.filter((item) => item.type === 'tool').map((item) => item.id));
  const approvalsByTool = new Map<string, ChatMessage[]>();
  const orphanApprovals: ChatMessage[] = [];
  for (const approval of approvals) {
    const toolId = toolIdOf(approval);
    if (toolId && toolIds.has(toolId)) {
      const list = approvalsByTool.get(toolId) ?? [];
      list.push(approval);
      approvalsByTool.set(toolId, list);
    } else {
      orphanApprovals.push(approval);
    }
  }
  const renderApproval = (approval: ChatMessage) => {
    const approvalId = approvalIdOf(approval);
    return (
      <div key={approval.id} className="s8-turn-inline-approval" data-testid="chat-approval-block" data-approval-id={approvalId}>
        <ApprovalCard message={approval} onChanged={onApprovalChanged || (() => {})} />
      </div>
    );
  };
  return (
    <ActivityTimeline
      className="s8-turn-timeline"
      data-testid="chat-turn-timeline"
      summary={summary}
      open={open}
      onOpenChange={setOpen}
      showToggle={processItems.length > 0 || approvals.length > 0}
    >
      <div className="s8-turn-parts">
        {processItems.map((item) => (
          item.type === 'thinking' ? (
            <AgentReasoning key={item.id} status={streaming ? 'running' : 'completed'} label="深度思考" defaultOpen={false}>
              <div className="s8-thinking-text">{item.text || ''}</div>
            </AgentReasoning>
          ) : item.type === 'text' ? (
            <div key={item.id} className="s8-part-text" data-testid="chat-part-text">{item.text || ''}</div>
          ) : (
            <Fragment key={item.id}>
              <div className="s8-part-tool" data-testid="chat-part-tool" title={item.detail || item.label || item.tool || undefined}>
                <span className="s8-part-tool-icon" aria-hidden="true">{toolIconOf(item.tool)}</span>
                <span className="s8-part-tool-label">{toolDisplayLabel(item)}</span>
              </div>
              {approvalsByTool.get(item.id)?.map(renderApproval)}
            </Fragment>
          )
        ))}
        {orphanApprovals.map(renderApproval)}
      </div>
    </ActivityTimeline>
  );
}

function UserRefChip({ item }: { item: { id?: string; label?: string; title?: string; name?: string } }) {
  const rawId = String(item.id || '');
  const isKnowledge = rawId.startsWith('knowledge:');
  const doc = useKnowledgeDoc(isKnowledge ? rawId.slice('knowledge:'.length) : '');
  const label = isKnowledge
    ? (doc.data?.title || item.label || item.title || item.name || '知识库资料')
    : String(item.label || item.title || item.name || rawId || '资料');
  return (
    <span className="chat-msg-ref-chip">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 2h5l3 3v9H4z" /><path d="M9 2v3h3" />
      </svg>
      <span className="chat-msg-ref-label">{label}</span>
    </span>
  );
}

/* ---------- 统一会话组件 ---------- */

export function ChatThread({
  id,
  embedded = false,
  headerExtra,
  headerLead,
  onDirectChat,
  onOpenProcess,
  onOpenFilePreview,
}: {
  id: string;
  embedded?: boolean;
  headerExtra?: ReactNode;
  headerLead?: ReactNode;
  onDirectChat?: (member: ChatMember) => void;
  onOpenProcess?: (message: ChatMessage) => void;
  onOpenFilePreview?: (payload: { name: string; text: string; href: string; sha256?: string; size?: number }) => void;
}) {
  void onOpenProcess;
  const detail = useChatConversation(id, { refetchInterval: 2500 });
  const session = useSession();
  const meId = session.data?.identity.id ?? '';
  const meName = session.data?.identity.name ?? '';
  const models = useChatModels();
  const catalog = useAgentCatalog(false);
  const updateConversation = useUpdateChatConversation(id);
  const addMember = useAddChatMember(id);
  const updateMember = useUpdateChatMember(id);
  const createApproval = useCreateApproval(id);
  const [searchParams, setSearchParams] = useSearchParams();
  const toast = useToast();
  const queryClient = useQueryClient();

  const [live, setLive] = useState<ChatMessage[] | null>(null);
  const liveRef = useRef<ChatMessage[] | null>(null);
  const [liveMembers, setLiveMembers] = useState<Record<string, MemberLive>>({});
  const [busy, setBusy] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const modelQueueRef = useRef<Promise<void>>(Promise.resolve());
  const modelPendingRef = useRef(0);
  const [customModelDraft, setCustomModelDraft] = useState<Record<string, string>>({});
  const [stopping, setStopping] = useState(false);
  const [draft, setDraft] = useState('');
  const [pendingRefs, setPendingRefs] = useState<RefChip[]>([]);
  const [quoteDrafts, setQuoteDrafts] = useState<Array<{ id: string; text: string; label: string; note: string }>>([]);
  const [selToolbar, setSelToolbar] = useState<{ x: number; y: number; text: string } | null>(null);
  const [atOpen, setAtOpen] = useState(false);
  const [atTab, setAtTab] = useState<'members' | 'materials'>('members');
  const [atCatalogOn, setAtCatalogOn] = useState(false);
  const [harnessWorkdir, setHarnessWorkdir] = useState<Record<string, string>>({});
  const [hermesOpen, setHermesOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const lastScrollKeyRef = useRef('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const autoFocusedEmptyRef = useRef('');
  const sendRef = useRef<((text: string) => void) | null>(null);
  const autoSendRef = useRef(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const composingRef = useRef(false);
  const [inspectorTab, setInspectorTab] = useState<'members' | 'process'>('members');
  const [processId, setProcessId] = useState('');
  const [saveTarget, setSaveTarget] = useState<ChatMessage | null>(null);
  const [saveName, setSaveName] = useState('');
  const [saveSummary, setSaveSummary] = useState('由模型回复整理提交');
  const [savingDelivery, setSavingDelivery] = useState(false);
  const [participantOpen, setParticipantOpen] = useState(false);
  const [participantId, setParticipantId] = useState('');
  const [addingParticipant, setAddingParticipant] = useState(false);
  const [memberDialogOpen, setMemberDialogOpen] = useState(false);
  const [memberPick, setMemberPick] = useState('');
  const [memberBusy, setMemberBusy] = useState(false);
  const [atQuery, setAtQuery] = useState('');
  const openDeliveryParam = searchParams.get('open_delivery') || '';
  const teamMembersQuery = useQuery({
    queryKey: ['chat-participant-candidates', id],
    queryFn: ({ signal }) => api.get<{ items: Array<{ account: string; name: string; team?: string }> }>('/api/v1/team/members', signal),
    enabled: participantOpen || memberDialogOpen,
  });
  const knowledgeDocsQuery = useKnowledgeDocuments('');
  const skillsQuery = useSkills();
  // 多 AI 成员时权限档位共用一条串行队列：同一时间只飞一个更新请求
  const [permBusy, setPermBusy] = useState(false);
  const permQueueRef = useRef<Promise<void>>(Promise.resolve());
  const permPendingRef = useRef(0);
  useEffect(() => {
    if (!openDeliveryParam) return;
    const timer = window.setTimeout(() => {
      const el = document.querySelector(`[data-delivery-id="${openDeliveryParam}"]`);
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        el.classList.add('is-focus');
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [openDeliveryParam, detail.data?.messages?.length, id]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 180)}px`;
  }, [draft, id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    lastScrollKeyRef.current = '';
  }, [id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const list = live ?? detail.data?.messages ?? [];
    const last = list[list.length - 1];
    const key = `${list.length}:${last?.id || ''}:${last?.content.length ?? 0}:${last?.status ?? ''}:${busy ? 'busy' : 'idle'}`;
    const keyChanged = key !== lastScrollKeyRef.current;
    lastScrollKeyRef.current = key;
    if (keyChanged || nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [live, detail.data?.messages, busy]);

  useEffect(() => {
    if (detail.data && !busy) {
      liveRef.current = detail.data.messages;
      setLive(detail.data.messages);
      return;
    }
    // 流式进行中：只合并用户消息的排队/取消状态，绝不覆盖正在流式更新的 assistant
    if (detail.data && busy && liveRef.current) {
      const merged = mergeUserMessagesIntoLive(liveRef.current, detail.data.messages);
      liveRef.current = merged;
      setLive(merged);
    }
  }, [detail.data, busy]);

  useEffect(() => {
    setDraft('');
    setPendingRefs([]);
    setLiveMembers({});
    liveRef.current = null;
    setLive(null);
    autoSendRef.current = false;
    setAtOpen(false);
    setInspectorTab('members');
    setProcessId('');
  }, [id]);

  /* 从任务首页的输入框直接开聊：消息带在 ?send= 里，进来后自动发出。 */
  useEffect(() => {
    if (autoSendRef.current || !detail.data || !sendRef.current) return;
    const text = searchParams.get('send')?.trim();
    if (!text) return;
    autoSendRef.current = true;
    const next = new URLSearchParams(searchParams);
    next.delete('send');
    setSearchParams(next, { replace: true });
    sendRef.current(text);
  }, [detail.data, searchParams, setSearchParams]);

  const addQuote = (text: string, label: string) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    const chars = [...label];
    const shortLabel = chars.length > 24 ? `${chars.slice(0, 24).join('')}…` : label;
    setQuoteDrafts((prev) => {
      if (prev.length >= 5) {
        toast.push('最多同时引用 5 段，先删掉一段再添加。', 'error', '引用已满');
        return prev;
      }
      return [...prev, {
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        text: clean.slice(0, 2000),
        label: shortLabel,
        note: '',
      }];
    });
  };

  // 交付卡「引用文件」走自定义事件进来，避免多层透传 props
  useEffect(() => {
    const onQuoteFile = (event: Event) => {
      const detailEvent = event as CustomEvent<{ text?: string; label?: string }>;
      const text = String(detailEvent.detail?.text || '').trim();
      if (!text) {
        toast.push('这个文件没有可引用的正文。', 'error', '引用失败');
        return;
      }
      addQuote(text, String(detailEvent.detail?.label || '交付文件'));
      textareaRef.current?.focus();
    };
    window.addEventListener('s8:quote-from-file', onQuoteFile as EventListener);
    return () => window.removeEventListener('s8:quote-from-file', onQuoteFile as EventListener);
  }, []);

  // 划选浮窗：点别处或按 Esc 收起
  useEffect(() => {
    if (!selToolbar) return;
    const onDown = (event: MouseEvent) => {
      const el = event.target as HTMLElement | null;
      if (el?.closest('[data-testid="quote-toolbar"]')) return;
      setSelToolbar(null);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setSelToolbar(null); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [selToolbar]);

  const conversation = detail.data;
  const workspaceQuery = useWorkspace(conversation?.workspace_id || '');
  const messages = live ?? conversation?.messages ?? [];
  // 切到空草稿会话（新建 / 复用空会话）时，数据就绪后把焦点交给输入框，避免路由切换把早先的 focus 冲掉
  useEffect(() => {
    if (!id || !conversation || autoFocusedEmptyRef.current === id) return;
    if ((conversation.messages || []).length > 0 || busy) return;
    autoFocusedEmptyRef.current = id;
    const timer = window.setTimeout(() => {
      const el = textareaRef.current;
      if (el && document.activeElement !== el) el.focus();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [id, conversation, busy]);
  // 排队中的用户消息只出现在输入框上方的队列条；被取消排队的也不留在消息流里（DB 记录仍保留）
  const visibleMessages = messages.filter((m) => !(m.role === 'user' && (Boolean(m.meta?.queued) || (m.status === 'canceled' && m.skipped))));
  // 运行中权限审批不另起一条独立消息：能匹配到工具调用就嵌进那次改文件的 assistant 回合里。
  const assistantMessages = visibleMessages.filter((msg) => msg.role === 'assistant');
  const embeddedApprovalIds = new Set<string>();
  const approvalsByAssistant = new Map<string, ChatMessage[]>();
  for (const notice of visibleMessages) {
    if (notice.role !== 'notice' || notice.meta?.kind !== 'approval' || String(notice.meta?.origin || '') !== 'runtime') continue;
    const toolUseId = String(notice.meta?.tool_use_id || '');
    let owner: ChatMessage | undefined;
    if (toolUseId) {
      owner = assistantMessages.find((msg) => {
        const parts = Array.isArray(msg.meta?.parts) ? (msg.meta.parts as Array<{ type?: string; id?: string }>) : [];
        return parts.some((part) => part?.type === 'tool' && String(part.id || '') === toolUseId);
      });
    }
    if (!owner) {
      // 兜底：按时间归到包含它的最近一个未闭合回合（消息按时间升序，前面的 user / 其他 notice 视为回合边界）
      const noticeAt = String(notice.created_at || '');
      const candidates = assistantMessages.filter((msg) => {
        const startedAt = String(msg.created_at || '');
        if (!startedAt || !noticeAt || startedAt > noticeAt) return false;
        return !visibleMessages.some((other) => {
          if (other.id === msg.id || other.id === notice.id) return false;
          if (other.role !== 'user' && other.role !== 'notice') return false;
          const at = String(other.created_at || '');
          return at > startedAt && at <= noticeAt;
        });
      });
      owner = candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
    }
    if (!owner) continue;
    embeddedApprovalIds.add(notice.id);
    const list = approvalsByAssistant.get(owner.id) ?? [];
    list.push(notice);
    approvalsByAssistant.set(owner.id, list);
  }

  if (detail.isLoading) return <div className="chat-state"><Loading /></div>;
  if (detail.isError) return <div className="chat-state"><ErrorState error={detail.error} retry={() => void detail.refetch()} /></div>;
  if (!conversation) return <div className="chat-state"><ErrorState error={new Error('对话不存在')} /></div>;

  const members: ChatMember[] = conversation.members.map((member) => {
    const liveState = liveMembers[member.id];
    const srvLive = (conversation.live_members ?? []).find((item) => item.member_id === member.id);
    if (liveState) return { ...member, running: liveState.running, current_activity: liveState.activity };
    if (srvLive) return { ...member, running: srvLive.running, current_activity: srvLive.activity };
    return member;
  });
  const membersById = new Map(members.map((member) => [member.id, member]));
  const hasMembers = members.length > 0;
  const soleMember = members.length === 1 ? members[0] : null;
  // 运行中审批挂起时顶栏必须立刻显示「等你回」：流里已收到待拍板卡，不必等会话轮询下一拍
  const hasPendingApproval = (conversation.approvals ?? []).some((item) => String((item as { status?: string }).status || '') === 'pending')
    || visibleMessages.some((msg) => msg.meta?.kind === 'approval' && String(msg.meta?.status || '') === 'pending');
  const stateLabel = hasPendingApproval ? '等你回' : (conversation.session_state_label || '闲着');
  const stateKey = hasPendingApproval ? 'needs_input' : (conversation.session_state || 'idle');
  const availableModels = models.data?.items ?? [];
  const modelOptions = conversation.model && !availableModels.some((item) => item.key === conversation.model)
    ? [{ key: conversation.model, model: conversation.model, provider_name: conversation.model_label, label: conversation.model_label || conversation.model, provider_id: '', provider_enabled: true, provider_has_key: true } as ChatModelOption, ...availableModels]
    : availableModels;
  const singleModelMember = members.length === 1 && members[0].kind === 'model' ? members[0] : null;
  const currentModel = singleModelMember?.model || conversation.model;
  const queueItems = conversation?.queue ?? [];
  // 服务端真实执行状态：computeSessionState 在 activeExecutors 或 pendingUserMessages 非空时返回 'working'。
  // 本地 busy 只代表「这次 SSE 读取有没有结束」，不能单独决定停止键是否存在。
  const serverWorking = conversation?.session_state === 'working';
  const memberRunning = Object.values(liveMembers || {}).some((m) => Boolean(m?.running));
  const isRunning = busy || serverWorking || memberRunning;

  const markLiveCanceled = (ids: string[]) => {
    if (!liveRef.current) return;
    const set = new Set(ids);
    const next = liveRef.current.map((item) => (set.has(item.id) ? { ...item, status: 'canceled' as ChatMessage['status'], skipped: true } : item));
    liveRef.current = next;
    setLive(next);
  };

  const cancelQueued = async (messageId: string) => {
    try {
      await api.del(`/api/v1/chat/conversations/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}`);
      markLiveCanceled([messageId]);
      toast.push('已取消这条排队消息，不会执行。', 'ok', '已取消');
    } catch (error) {
      toast.push((error as { message?: string })?.message || '取消失败', 'error', '取消失败');
    }
    void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
  };

  const clearQueue = async () => {
    const ids = queueItems.map((item) => item.message_id);
    try {
      await api.post(`/api/v1/chat/conversations/${encodeURIComponent(id)}/queue/clear`, {});
      markLiveCanceled(ids);
      toast.push('排队已清空。', 'ok', '已清空');
    } catch (error) {
      toast.push((error as { message?: string })?.message || '清空失败', 'error', '清空失败');
    }
    void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
  };

  const handleBodyMouseUp = (event: ReactMouseEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    const txt = sel ? sel.toString().trim() : '';
    if (!sel || !txt || txt.length < 2 || !event.currentTarget.contains(sel.anchorNode)) {
      setSelToolbar(null);
      return;
    }
    setSelToolbar({
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 210)),
      y: Math.max(8, event.clientY - 44),
      text: txt.slice(0, 2000),
    });
  };

  const send = async (override?: string, keepRefs = false) => {
    const content = (override ?? draft).trim();
    if (!content) return;
    // 从输入框发送（keepRefs=true）保留本轮 @ 引用的资料 / 斜杠技能；从 ?send= 自动代发不带引用
    const chosenRefs = override && !keepRefs ? [] : pendingRefs.map((ref) => ref.id);
    const { inputRefs: refs, skillRefs } = partitionInputRefs(chosenRefs);
    const quotesPayload = quoteDrafts.map(({ text, note, label }) => ({ text, note, label }));
    if (isRunning) {
      // AI 正在执行：走 JSON 入队（stream:false），过程由当前 SSE 流与轮询带回，不再开第二条流。
      // 成功时不弹 toast——排队条多出一行本身就是反馈，弹窗会挡住取消按钮。
      setDraft('');
      setPendingRefs([]);
      setQuoteDrafts([]);
      setAtOpen(false);
      try {
        await api.post<{ message: unknown; queued: boolean }>(
          `/api/v1/chat/conversations/${encodeURIComponent(id)}/messages`,
          { content, input_refs: refs, skill_refs: skillRefs.length ? skillRefs : undefined, quotes: quotesPayload.length ? quotesPayload : undefined, stream: false },
        );
        void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
      } catch (error) {
        setDraft(content);
        toast.push((error as { message?: string })?.message || '排队发送失败', 'error', '发送失败');
      }
      return;
    }
    setDraft('');
    setPendingRefs([]);
    setQuoteDrafts([]);
    setAtOpen(false);
    setBusy(true);
    nearBottomRef.current = true;
    const wokeNone = members.length > 1 && !members.some((member) => content.includes(`@${member.name}`));
    const cacheKey = ['chat', 'conversation', id];
    const baseline = liveRef.current ?? conversation.messages;
    const writeLive = (update: (prev: ChatMessage[]) => ChatMessage[]) => {
      const next = update(liveRef.current ?? conversation.messages);
      liveRef.current = next;
      setLive(next);
    };
    const updateMemberLive = (memberId: string, running: boolean, activity: string) => {
      if (!memberId) return;
      setLiveMembers((prev) => ({ ...prev, [memberId]: { running, activity } }));
    };
    liveRef.current = [...baseline];
    setLive([...baseline]);
    try {
      await streamChatTurn(id, { content, input_refs: refs, skill_refs: skillRefs.length ? skillRefs : undefined, quotes: quotesPayload.length ? quotesPayload : undefined }, {
        onConversationUpdated: (patch) => {
          if (!patch.chat_mode) return;
          queryClient.setQueryData<ChatConversation>(cacheKey, (prev) => (prev ? { ...prev, chat_mode: patch.chat_mode, ...(patch.chat_mode_label ? { chat_mode_label: patch.chat_mode_label } : {}), ...(patch.title ? { title: patch.title } : {}) } : prev));
        },
        onUserMessage: (message, title) => {
          writeLive((prev) => [...prev, message]);
          queryClient.setQueryData<ChatConversation>(cacheKey, (prev) => (prev ? { ...prev, title } : prev));
          // 首句自动改名后，左栏会话列表要立刻跟上，不等 5 秒轮询
          if (conversation.workspace_id) void queryClient.invalidateQueries({ queryKey: ['workspace-chats', conversation.workspace_id] });
          void queryClient.invalidateQueries({ queryKey: ['threads'] });
        },
        onMessageStart: (message) => {
          writeLive((prev) => (
            prev.some((item) => item.id === message.id)
              ? prev.map((item) => (item.id === message.id ? message : item))
              : [...prev, message]
          ));
        },
        onDelta: (messageId, delta) => {
          writeLive((prev) => prev.map((item) => (item.id === messageId ? { ...item, content: item.content + delta } : item)));
        },
        onActivity: (messageId, activity) => {
          writeLive((prev) => prev.map((item) => {
            if (item.id !== messageId) return item;
            const current = item.activities ?? [];
            if (current.some((entry) => entry.id === activity.id)) return item;
            return { ...item, activities: [...current, activity] };
          }));
        },
        onPart: (messageId, part) => {
          writeLive((prev) => prev.map((item) => {
            if (item.id !== messageId) return item;
            const meta = item.meta ?? {};
            const current = Array.isArray(meta.parts) ? (meta.parts as ChatPart[]) : [];
            const index = current.findIndex((entry) => entry.id === part.id);
            const nextParts = index >= 0
              ? current.map((entry, idx) => (idx === index ? { ...entry, ...part } : entry))
              : [...current, part];
            return { ...item, meta: { ...meta, parts: nextParts } };
          }));
        },
        onMemberStatus: (memberId, running, activity) => {
          updateMemberLive(memberId, running, activity);
        },
        onMessageDone: (message) => {
          writeLive((prev) => (
            prev.some((item) => item.id === message.id)
              ? prev.map((item) => (item.id === message.id ? message : item))
              : [...prev, message]
          ));
        },
        onTurnDone: (summary) => {
          queryClient.setQueryData<{ items: ChatConversationSummary[] }>(['chat', 'conversations'], (prev) => {
            if (!prev) return prev;
            const rest = prev.items.filter((item) => item.id !== summary.id);
            return {
              items: [summary, ...rest].sort((a, b) => String(b.last_message_at || b.updated_at).localeCompare(String(a.last_message_at || a.updated_at))),
            };
          });
          void queryClient.invalidateQueries({ queryKey: ['threads'] });
        },
        onQueueUpdated: () => {
          // 入队 / 出队 / 取消都立刻刷新队列条，不等 2.5s 轮询
          void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
        },
      });
      if (wokeNone) toast.push('没有 @ 任何 Agent，这条消息只留在会话里当上下文。', 'ok', '已记录');
      queryClient.setQueryData<ChatConversation>(cacheKey, (prev) => {
        const base = prev ?? conversation;
        return { ...base, messages: liveRef.current ?? base.messages };
      });
    } catch (error) {
      const err = error as { message?: string };
      setDraft(content);
      liveRef.current = null;
      setLive(null);
      toast.push(err?.message || '发送失败', 'error', '发送失败');
    } finally {
      setBusy(false);
      setLiveMembers({});
      // 流结束（正常 turn_done 或中途断开）都退回渲染服务端消息，
      // 避免 live 里残留半截 streaming 与服务端打架；服务端还在跑时 isRunning 仍是 true。
      liveRef.current = null;
      setLive(null);
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
    }
  };

  sendRef.current = (text: string) => { void send(text); };

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await api.post(`/api/v1/chat/conversations/${encodeURIComponent(id)}/stop`, {});
      setBusy(false);
      setLiveMembers({});
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
    } catch {
      /* 停止失败时 SSE 结束也会刷新状态 */
    } finally {
      setStopping(false);
    }
  };

  const copyMessage = async (message: ChatMessage) => {
    try {
      await navigator.clipboard.writeText(message.content);
      toast.push('已复制这条回复。', 'ok', '已复制');
    } catch {
      toast.push('复制失败，请手动选中文本复制。', 'error', '复制失败');
    }
  };

  const switchModel = async (model: string) => {
    if (model === currentModel) return;
    try {
      await updateConversation.mutateAsync({ model });
      toast.push('后面的回复会用新模型，前面记录保留。', 'ok', '模型已切换');
    } catch (error) {
      toast.push(errorMessageOf(error, '切换失败'), 'error', '切换失败');
    }
  };

  // 多成员权限档位：排队串行更新，避免两个 PATCH 同时在飞
  const changePermission = (member: ChatMember, permission: ChatPermission) => {
    if (member.permission === permission) return;
    permPendingRef.current += 1;
    setPermBusy(true);
    permQueueRef.current = permQueueRef.current.catch(() => undefined).then(async () => {
      try {
        await updateMember.mutateAsync({ memberId: member.id, permission });
        toast.push(`${member.name} 的权限已切换为 ${PERMISSION_LABEL[permission]}。`, 'ok', '权限已更新');
      } catch (error) {
        toast.push(errorMessageOf(error, '权限更新失败'), 'error', '更新失败');
      }
    }).finally(() => {
      permPendingRef.current -= 1;
      if (permPendingRef.current <= 0) setPermBusy(false);
    });
  };

  const changeChatMode = async (nextMode: 'craft' | 'plan' | 'ask') => {
    if (nextMode === currentChatMode || updateConversation.isPending) return;
    try {
      await updateConversation.mutateAsync({ chat_mode: nextMode });
      toast.push(`已切到「${CHAT_MODE_OPTIONS.find((item) => item.key === nextMode)?.label || nextMode}」模式，从下一条消息起生效。`, 'ok', '模式已切换');
    } catch (error) {
      toast.push(errorMessageOf(error, '切换模式失败'), 'error', '切换失败');
    }
  };

  const changeCliModel = (member: ChatMember, nextModel: string) => {
    const modelVal = String(nextModel ?? '').trim();
    if (modelVal && !validateHarnessModel(member.harness, modelVal)) {
      toast.push('模型名不能包含空格或特殊符号', 'error', '模型名不合法');
      return;
    }
    if (String(member.model || '') === modelVal) return;
    modelPendingRef.current += 1;
    setModelBusy(true);
    modelQueueRef.current = modelQueueRef.current.catch(() => undefined).then(async () => {
      try {
        await updateMember.mutateAsync({ memberId: member.id, model: modelVal });
        toast.push('后面的回复会用新模型，前面记录保留。', 'ok', '模型已切换');
      } catch (error) {
        toast.push(errorMessageOf(error, '切换失败'), 'error', '切换失败');
      }
    }).finally(() => {
      modelPendingRef.current -= 1;
      if (modelPendingRef.current <= 0) setModelBusy(false);
    });
  };

  const insertMention = (name: string) => {
    setDraft((prev) => {
      const needsSpace = prev.length > 0 && !/\s$/.test(prev);
      return `${prev}${needsSpace ? ' ' : ''}@${name} `;
    });
    textareaRef.current?.focus();
  };

  const openAtPanel = (tab: 'members' | 'materials' = 'members') => {
    setAtTab(tab);
    setAtOpen((prev) => (atTab === tab ? !prev : true));
    if (tab === 'members') setAtCatalogOn(false);
  };

  const addCatalogItem = async (item: AgentCatalogItem) => {
    try {
      if (item.kind === 'cli' && !item.bot_id && item.usable === false) {
        toast.push(item.note || '该引擎启动未就绪，先修复本机安装。', 'error', '启动未就绪');
        return;
      }
      if (item.kind === 'cli' && item.bot_id) {
        await addMember.mutateAsync({ bot_id: item.bot_id });
      } else if (item.kind === 'cli' && item.harness) {
        const workdir = String(harnessWorkdir[item.catalog_id] || '').trim();
        if (!workdir) {
          toast.push('先填一个白名单内的工作目录再加入。', 'error', '还差工作目录');
          return;
        }
        await addMember.mutateAsync({ harness: item.harness, name: item.name, workdir, permission: item.permission || 'read-only' });
      } else if (item.kind === 'model' && item.model) {
        await addMember.mutateAsync({ model: item.model, name: item.name });
      } else {
        toast.push('这类成员暂时不能直接加入会话。', 'error', '不可加入');
        return;
      }
      insertMention(item.name);
      setAtOpen(false);
      setAtCatalogOn(false);
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
      toast.push(`${item.name} 已加入会话。`, 'ok', '已加入');
    } catch (error) {
      toast.push(errorMessageOf(error, '加入失败'), 'error', '加入失败');
    }
  };

  const toggleRef = (ref: RefChip) => {
    setPendingRefs((prev) => (prev.some((item) => item.id === ref.id) ? prev.filter((item) => item.id !== ref.id) : [...prev, ref]));
  };

  const requestApprovalFor = async (message: ChatMessage) => {
    const member = membersById.get(message.member_id ?? '');
    try {
      await createApproval.mutateAsync({
        summary: message.error || '这一步需要更高权限',
        member_id: member?.id,
        agent_name: member?.name,
        action_kind: 'permission',
        suggested_permission: 'workspace',
      });
      toast.push('已发出放行申请，在对话流里等你确认。', 'ok', '已申请放行');
    } catch (error) {
      toast.push(errorMessageOf(error, '申请放行失败'), 'error', '申请失败');
    }
    void detail.refetch();
  };

  const selectedProcess = messages.find((item) => item.id === processId && item.role === 'assistant') ?? null;
  const processIndex = selectedProcess ? messages.findIndex((item) => item.id === selectedProcess.id) : -1;
  const processPrompt = processIndex > 0
    ? [...messages.slice(0, processIndex)].reverse().find((item) => item.role === 'user') ?? null
    : null;

  const myParticipant = Array.isArray(conversation.participants) && conversation.participants.some((p) => p.person_id === meId);
  const canAddParticipant = conversation.participant_only === 1 && (Boolean(myParticipant) || conversation.person_id === meId);

  const openSaveDelivery = (message: ChatMessage) => {
    const seq = messages.filter((m) => m.role === 'notice' && m.meta?.kind === 'delivery' && m.meta?.copied !== true).length + 1;
    const base = String(conversation.title || '模型回复').replace(/[\\/:*?"<>|]/g, '_').slice(0, 30) || '模型回复';
    setSaveName(`${base}-${seq}.md`);
    setSaveSummary('由模型回复整理提交');
    setSaveTarget(message);
  };

  const submitSaveDelivery = async () => {
    if (!saveTarget || savingDelivery) return;
    setSavingDelivery(true);
    try {
      const res = await api.post<{ delivery_id: string; result_id: string; chat_id: string; workspace_id?: string }>(
        `/api/v1/chat/conversations/${encodeURIComponent(id)}/deliveries/from-message`,
        { message_id: saveTarget.id, file_name: saveName.trim(), summary: saveSummary.trim() },
      );
      toast.push(String(saveName).trim().endsWith('.md') ? '已提交为交付，等待同事验收（私有交付需共享给团队才能验收）。' : '已提交为交付，等待同事验收。', 'ok', '已存为交付');
      setSaveTarget(null);
      setSaveName('');
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
      void queryClient.invalidateQueries({ queryKey: ['workspace', res.workspace_id || conversation.workspace_id || ''] });
      window.setTimeout(() => { void detail.refetch(); }, 350);
    } catch (error) {
      toast.push(errorMessageOf(error, '存为交付失败'), 'error', '提交失败');
    } finally {
      setSavingDelivery(false);
    }
  };

  const addParticipant = async () => {
    if (!participantId || addingParticipant) return;
    setAddingParticipant(true);
    try {
      await api.post(`/api/v1/chat/conversations/${encodeURIComponent(id)}/participants`, { person_id: participantId });
      const who = (teamMembersQuery.data?.items ?? []).find((m) => m.account === participantId);
      toast.push(`${who?.name || participantId} 已加入这条私密会话。`, 'ok', '已添加同事');
      setParticipantOpen(false);
      setParticipantId('');
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
    } catch (error) {
      toast.push(errorMessageOf(error, '添加同事失败'), 'error', '添加失败');
    } finally {
      setAddingParticipant(false);
    }
  };

  const refreshParticipantCache = (updated: ChatConversation) => {
    queryClient.setQueryData<ChatConversation>(['chat', 'conversation', id], updated);
    void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', id] });
    void queryClient.invalidateQueries({ queryKey: ['workspace-chats'] });
    void queryClient.invalidateQueries({ queryKey: ['threads'] });
  };

  const addConversationParticipant = async (personId: string) => {
    if (!personId || memberBusy) return;
    setMemberBusy(true);
    try {
      const updated = await api.post<ChatConversation>(`/api/v1/chat/conversations/${encodeURIComponent(id)}/participants`, { person_id: personId });
      const who = (teamMembersQuery.data?.items ?? []).find((item) => item.account === personId);
      toast.push(`${who?.name || personId} 已加入这条私密会话。`, 'ok', '已添加同事');
      setMemberPick('');
      refreshParticipantCache(updated);
    } catch (error) {
      toast.push(errorMessageOf(error, '添加同事失败'), 'error', '添加失败');
    } finally {
      setMemberBusy(false);
    }
  };

  const removeConversationParticipant = async (personId: string) => {
    if (!personId || memberBusy) return;
    setMemberBusy(true);
    try {
      const updated = await api.del<ChatConversation>(`/api/v1/chat/conversations/${encodeURIComponent(id)}/participants/${encodeURIComponent(personId)}`);
      toast.push('已移出这条会话的参与者。', 'ok', '已移除');
      refreshParticipantCache(updated);
    } catch (error) {
      toast.push(errorMessageOf(error, '移除失败'), 'error', '移除失败');
    } finally {
      setMemberBusy(false);
    }
  };

  const participantCandidates = (teamMembersQuery.data?.items ?? []).filter((m) => !(conversation.participants ?? []).some((p) => p.person_id === m.account));
  const memberCandidates = (teamMembersQuery.data?.items ?? []).filter((m) => m.account !== conversation.person_id && !(conversation.participants ?? []).some((p) => p.person_id === m.account));
  const creatorName = (teamMembersQuery.data?.items ?? []).find((m) => m.account === conversation.person_id)?.name
    || (conversation.person_id === meId ? (meName || conversation.person_id) : conversation.person_id);
  const otherParticipants = (conversation.participants ?? []).filter((p) => p.person_id !== conversation.person_id);
  const wsVisibility = workspaceQuery.data?.visibility || '';
  const visibilityText = conversation.participant_only === 1
    ? '仅参与者可见'
    : (wsVisibility === 'team' || wsVisibility === 'company' ? '团队可见' : '私有');
  const catalogItems = catalog.data?.items ?? [];
  const memberNamesLower = new Set(members.map((member) => member.name.toLowerCase()));
  const addableCatalog = catalogItems.filter((item) => !memberNamesLower.has(item.name.toLowerCase()));
  const atKnowledgeList = (knowledgeDocsQuery.data?.items ?? [])
    .filter((doc) => !atQuery.trim() || String(doc.title || '').toLowerCase().includes(atQuery.trim().toLowerCase()))
    .slice(0, 20);
  const renderDraft = (value: string) => {
    setDraft(value);
    if (/(^|\s)@[^\s@]*$/.test(value)) {
      setAtOpen(true);
      setAtTab('members');
    }
  };

  const showInspector = !embedded && hasMembers && inspectorOpen;
  const modelSelectOn = (soleMember && soleMember.kind === 'model' && modelOptions.length > 0) || (!hasMembers && modelOptions.length > 0);
  const modelSelectValue = soleMember && soleMember.kind === 'model' ? currentModel : conversation.model;
  const cliModelSelectOn = Boolean(soleMember && soleMember.kind === 'cli');
  const cliModelControl = soleMember && soleMember.kind === 'cli'
    ? resolveCliModelControl(soleMember, detail.data)
    : { options: [], defaultModel: '', supportsCustom: false, current: '' };
  const cliModelChoices = cliModelControl.options;
  const cliModelSupportsCustom = cliModelControl.supportsCustom;
  const customModelOf = (member: ChatMember) => customModelDraft[member.id] ?? String(member.model || '');
  // 工作模式（会话级）：旧数据没有 chat_mode 时按「直接干」处理
  const currentChatMode = parseChatMode(conversation.chat_mode);
  // 输入框 placeholder 保持原样，不随模式塞说明文字（模式语义由左下下拉的 title/选项承载）
  const chatModePlaceholder = '今天帮你做些什么？@ 添加资料或成员';
  // 权限档位：所有本机 CLI 成员都给各自的权限下拉（多成员逐个铺开）
  const cliMembers = members.filter((member) => member.kind === 'cli');
  // 斜杠面板：输入框里以 / 开头（或空白后跟 /）唤起，列可见技能 + 知识资料
  const slashParsed = slashQueryOf(draft);
  const slashQueryText = slashParsed ?? '';
  const slashOpen = slashParsed !== null && !atOpen;
  const slashKeyword = slashQueryText.trim().toLowerCase();
  const slashSkills = (skillsQuery.data?.items ?? [])
    .filter((skill) => !slashKeyword || `${skill.title || ''} ${skill.name || ''} ${skill.pack || ''} ${skill.description || ''}`.toLowerCase().includes(slashKeyword))
    .slice(0, 8);
  const slashDocs = (knowledgeDocsQuery.data?.items ?? [])
    .filter((doc) => !slashKeyword || String(doc.title || '').toLowerCase().includes(slashKeyword))
    .slice(0, 8);
  const applySlashRef = (ref: RefChip) => {
    setDraft((prev) => stripSlashToken(prev));
    toggleRef(ref);
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };
  return (
    <div
      className={`chat-thread${!embedded && hasMembers ? ' has-inspector' : ''}${showInspector ? ' is-inspector-open' : ''}${embedded ? ' is-embedded' : ''}`}
      data-testid={embedded ? 'embedded-chat-thread' : 'chat-thread'}
      data-session-state={stateKey}
    >
      <div className="chat-conversation-pane">
        <header className="chat-head">
          <div className="chat-head-main">
            <div className="chat-head-row chat-head-row--unify">
              <div className="chat-title-cluster">
                {headerLead}
                <h1 data-testid="chat-title">{conversation.title || '新会话'}</h1>
                <span className={`chat-state chat-state--${stateKey}`} data-testid="chat-session-state">{stateLabel}</span>
                {conversation.participant_only === 1 ? (
                  <span className="chat-participants-only" data-testid="chat-participant-only-tag">仅参与者可见</span>
                ) : (
                  <span className="chat-visibility" data-testid="chat-visibility">{visibilityText}</span>
                )}
              </div>
              <div className="chat-head-actions">
                <button
                  type="button"
                  className="chat-head-icon-btn"
                  data-testid="session-members-btn"
                  aria-label="成员"
                  title="成员"
                  aria-haspopup="dialog"
                  onClick={() => { setMemberDialogOpen(true); setMemberPick(''); }}
                >
                  <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="8" cy="7" r="3" /><path d="M2.5 16.5c.6-2.8 2.8-4.3 5.5-4.3s4.9 1.5 5.5 4.3" /><path d="M14 5.2a2.6 2.6 0 010 4.6M15.4 12.6c1.2.5 2 1.5 2.3 3.2" />
                  </svg>
                  <span className="sr-only">成员</span>
                </button>
                {headerExtra}
                {!embedded && hasMembers && (
                  <button
                    type="button"
                    className={`chat-inspector-toggle${inspectorOpen ? ' is-on' : ''}`}
                    data-testid="chat-inspector-toggle"
                    aria-pressed={inspectorOpen}
                    onClick={() => setInspectorOpen((prev) => !prev)}
                  >
                    {inspectorOpen ? '收起信息' : '会话信息'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </header>

        <div
          className="chat-scroll"
          data-testid="chat-messages"
          ref={scrollRef}
          onScroll={() => {
            const el = scrollRef.current;
            if (!el) return;
            nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          }}
        >
          <div className="chat-turn-column">
            {visibleMessages.length === 0 && (
              <div className="chat-empty-hint">输入第一条消息开始对话</div>
            )}
            {visibleMessages.map((message, index) => {
              if (message.role === 'user') {
                const refs = Array.isArray(message.meta?.refs) ? message.meta.refs as Array<{ id?: string; label?: string; title?: string; name?: string }> : [];
                const skills = Array.isArray(message.meta?.skills) ? message.meta.skills as Array<{ id?: string; name?: string; title?: string }> : [];
                const quotes = Array.isArray(message.meta?.quotes) ? message.meta.quotes as Array<{ text?: string; note?: string; label?: string }> : [];
                return (
                  <div key={message.id} className="chat-user-turn" data-testid="chat-msg-user">
                    <div className="chat-user-bubble" title={message.created_at || undefined}>
                      {skills.length > 0 && (
                        <div className="chat-ref-list chat-msg-ref-chips" data-testid="chat-msg-skills">
                          {skills.map((skill, idx) => {
                            const rawName = String(skill.name || skill.title || '').trim();
                            const text = formatSkillChipText(rawName);
                            return <span key={skill.id || idx} className="chat-ref-chip chat-skill-chip" data-testid={`chat-msg-skill-${idx}`}>{text}</span>;
                          })}
                        </div>
                      )}
                      {refs.length > 0 && (
                        <div className="chat-ref-list chat-msg-ref-chips" data-testid="chat-msg-refs">
                          {refs.map((ref, idx) => <UserRefChip key={ref.id || idx} item={ref} />)}
                        </div>
                      )}
                      {quotes.length > 0 && (
                        <div className="chat-msg-quotes" data-testid="chat-msg-quotes">
                          {quotes.map((quote, idx) => {
                            const text = String(quote.text || '');
                            const shown = [...text].slice(0, 40).join('');
                            return (
                              <div key={idx} className="chat-msg-quote-block" title={text}>
                                <div className="chat-msg-quote-text">“{shown}{[...text].length > 40 ? '…' : ''}”</div>
                                {quote.note && <div className="chat-msg-quote-note">批注：{quote.note}</div>}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <div className="chat-user-text">{message.content}</div>
                    </div>
                    {message.status === 'canceled' && message.skipped && (
                      <div className="chat-user-canceled" data-testid="chat-msg-canceled-hint">已取消排队（不会执行）</div>
                    )}
                  </div>
                );
              }
              if (message.role === 'notice') {
                const kind = String(message.meta?.kind || '');
                if (kind === 'approval') {
                  if (embeddedApprovalIds.has(message.id)) return null;
                  return <div key={message.id} className="chat-notice-block" data-testid="chat-approval-block"><ApprovalCard message={message} onChanged={() => void detail.refetch()} /></div>;
                }
                if (kind === 'delivery') {
                  const previousText = [...messages.slice(0, index)].reverse().find((item) => item.role === 'assistant' && item.content)?.content || '';
                  return (
                    <div key={message.id} className="chat-notice-block chat-delivery-block" data-testid="chat-delivery-block">
                      <DeliveryCard
                        message={message}
                        meId={meId}
                        previousText={previousText}
                        onOpenFile={onOpenFilePreview}
                        onChanged={() => void detail.refetch()}
                      />
                    </div>
                  );
                }
                return <NoticeLine key={message.id} message={message} />;
              }
              const tone = toneOf(message.author_name || message.model_label || 'AI');
              if (message.skipped) {
                return (
                  <div key={message.id} className="s8-skip-row" data-testid="chat-msg-skipped">
                    <span className={`chat-avatar chat-avatar--sm chat-tone--${tone}`} aria-hidden="true">{avatarText(message.author_name)}</span>
                    <span className="chat-skip-text">
                      <b>{message.author_name}</b>
                      {message.stage === 'called' ? ' 被点名补充，' : ' '}
                      这次没有补充，略过
                    </span>
                  </div>
                );
              }
              const stageLabel = STAGE_LABEL[message.stage ?? ''];
              const activities = message.activities ?? [];
              const liveActivity = message.status === 'streaming'
                ? (activities[activities.length - 1]?.label || membersById.get(message.member_id ?? '')?.current_activity || '正在工作…')
                : '';
              const engineTag = engineHint(message.author_name || '', message.harness, message.harness_label);
              const clock = clockOf(message.created_at);
              const errorCode = String(message.meta?.error_code || '');
              const gentle = message.status === 'error' && ['LOCAL_RUNTIME_DISABLED', 'AGENT_WORKDIR_FORBIDDEN', 'PERMISSION_REQUIRED'].includes(errorCode);
              const view = buildTurnView(message);
              const turnApprovals = approvalsByAssistant.get(message.id) ?? [];
              const pendingTurnApprovals = turnApprovals.filter((approval) => String(approval.meta?.status || 'pending') === 'pending');
              const decidedTurnApprovals = turnApprovals.filter((approval) => String(approval.meta?.status || 'pending') !== 'pending');
              return (
                <article
                  key={message.id}
                  className={`s8-turn chat-msg chat-msg--assistant${message.status === 'error' ? ' is-error' : ''}${message.status === 'canceled' ? ' is-canceled' : ''}`}
                  data-testid={`chat-msg-${message.id}`}
                  data-status={message.status}
                  data-turn-approvals={turnApprovals.length}
                >
                  <div className="s8-turn-head">
                    <span className="s8-turn-avatar" aria-hidden="true">
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="2.5" y="3.5" width="11" height="9" rx="2" /><path d="M5.5 7.2h5M5.5 9.6h3" />
                      </svg>
                    </span>
                    <span className="chat-author">{message.author_name || message.model_label || 'AI'}</span>
                    {stageLabel && <span className={`chat-stage chat-stage--${message.stage} s8-stage-text`} data-testid="chat-stage-badge">{stageLabel}</span>}
                    {engineTag && <span className="s8-turn-engine">{engineTag}</span>}
                  </div>
                  <TurnProcessBlock message={message} items={view.processItems} approvals={decidedTurnApprovals} onApprovalChanged={() => void detail.refetch()} />
                  {pendingTurnApprovals.map((approval) => {
                    const approvalId = String(approval.meta?.approval_id || approval.id || '');
                    return (
                      <div key={approval.id} className="chat-notice-block s8-turn-approval-live" data-testid="chat-approval-block" data-approval-id={approvalId}>
                        <ApprovalCard message={approval} onChanged={() => void detail.refetch()} />
                      </div>
                    );
                  })}
                  {shouldShowAgentLive({ status: message.status, bodyText: view.bodyText, processItemCount: view.processItems.length, pendingApprovalCount: pendingTurnApprovals.length }) && (
                    <div className="chat-agent-live" data-testid="chat-agent-live">
                      <span className="chat-live-dot" aria-hidden="true" />
                      <span>{liveActivity}</span>
                    </div>
                  )}
                  {view.bodyText && (
                    <div className="chat-md s8-turn-body" onMouseUp={handleBodyMouseUp}>
                      <Markdown text={view.bodyText} />
                    </div>
                  )}
                  {message.status !== 'streaming' && <MessageSources meta={message.meta} />}
                  {message.status === 'error' && (gentle ? (
                    <div className="chat-gentle-error" data-testid="chat-gentle-error" data-error-code={errorCode}>
                      <b>暂时没法这样干</b>
                      <p>{message.error || '这一步没有跑起来。'}</p>
                      <div className="chat-gentle-actions">
                        {conversation.workspace_id && (
                          <button type="button" className="wsx-btn wsx-btn--sm" data-testid="chat-mcp-hint-btn" onClick={() => setHermesOpen(true)}>复制本地 MCP 接入配置</button>
                        )}
                        {message.member_id && (
                          <button type="button" className="wsx-btn wsx-btn--sm" data-testid="chat-request-approval-btn" onClick={() => void requestApprovalFor(message)}>申请放行（允许这一次）</button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="chat-msg-error" role="alert" data-testid="chat-msg-error">
                      {message.error || '执行失败'}
                      {message.member_id && (
                        <button type="button" className="chat-link-btn" data-testid="chat-request-approval-btn" onClick={() => void requestApprovalFor(message)}>申请放行（允许这一次）</button>
                      )}
                    </div>
                  ))}
                  {message.status === 'canceled' && (
                    <div className="chat-msg-canceled" data-testid="chat-msg-canceled">已停止，这条回复没有跑完。</div>
                  )}
                  <div className="s8-turn-actions">
                    {(message.status === 'done' || message.status === 'canceled') && message.content && (
                      <button type="button" className="s8-turn-action" onClick={() => void copyMessage(message)} aria-label={`复制 ${message.author_name || 'AI'} 的回复`}>复制</button>
                    )}
                    {message.status === 'done' && message.content && (
                      <button type="button" className="s8-turn-action" data-testid="save-delivery-btn" onClick={() => openSaveDelivery(message)}>存为交付</button>
                    )}
                    {clock && <span className="s8-turn-time">{clock}</span>}
                  </div>
                </article>
              );
            })}
          </div>
        </div>

        <div className="chat-composer-wrap">
          {selToolbar && (
            <div
              className="chat-quote-toolbar"
              data-testid="quote-toolbar"
              style={{ left: selToolbar.x, top: selToolbar.y }}
            >
              <button
                type="button"
                className="chat-quote-tool"
                data-testid="quote-add-btn"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  addQuote(selToolbar.text, selToolbar.text.slice(0, 24));
                  window.getSelection()?.removeAllRanges();
                  setSelToolbar(null);
                  textareaRef.current?.focus();
                }}
              >
                添加到对话
              </button>
              <button
                type="button"
                className="chat-quote-tool"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  void navigator.clipboard?.writeText(selToolbar.text);
                  setSelToolbar(null);
                }}
              >
                复制
              </button>
            </div>
          )}
          {queueItems.length > 0 && (
            <div className="chat-queue-bar" data-testid="chat-queue-bar">
              <div className="chat-queue-head">
                <span className="chat-queue-title">排队中（{queueItems.length}）· 本轮完成后自动处理</span>
                <button type="button" className="chat-queue-clear" data-testid="chat-queue-clear" onClick={() => void clearQueue()}>清空</button>
              </div>
              {queueItems.map((item, index) => (
                <div key={item.message_id} className="chat-queue-item" data-testid={`chat-queue-item-${item.message_id}`}>
                  <span className="chat-queue-index" aria-hidden="true">{index + 1}</span>
                  <span className="chat-queue-text" title={item.content}>{item.content}</span>
                  <button type="button" className="chat-queue-cancel" data-testid={`chat-queue-cancel-${item.message_id}`} onClick={() => void cancelQueued(item.message_id)}>取消</button>
                </div>
              ))}
            </div>
          )}
          {slashOpen && (
            <div className="chat-at-panel chat-slash-panel" data-testid="chat-slash-panel">
              <div className="chat-at-tabs">
                <span className="chat-at-tab is-on">/{slashQueryText}</span>
                <span className="chat-at-meta chat-slash-hint">选技能或资料，跟着这条消息一起发给 Agent</span>
                <button
                  type="button"
                  className="chat-at-close"
                  aria-label="收起"
                  data-testid="chat-slash-close"
                  onClick={() => { setDraft((prev) => stripSlashToken(prev)); textareaRef.current?.focus(); }}
                >×</button>
              </div>
              <div className="chat-at-body">
                <div className="chat-at-group-title"><span>技能</span></div>
                {skillsQuery.isLoading && <span className="chat-at-empty">正在读取可用技能…</span>}
                {!skillsQuery.isLoading && slashSkills.length === 0 && <span className="chat-at-empty">没有匹配的可用技能</span>}
                {slashSkills.map((skill) => {
                  const ref = { id: `skill:${skill.pack}/${skill.name}`, label: `技能 · ${skill.title || skill.name}` };
                  const on = pendingRefs.some((item) => item.id === ref.id);
                  return (
                    <button
                      key={ref.id}
                      type="button"
                      className={`chat-at-item${on ? ' is-on' : ''}`}
                      data-testid={`chat-slash-skill-${skill.pack}-${skill.name}`}
                      onClick={() => applySlashRef(ref)}
                    >
                      <span className="chat-at-name">{skill.title || skill.name}</span>
                      <span className="chat-at-meta">{on ? '已引用' : `${skill.pack || '技能'}${skill.description ? ` · ${skill.description}` : ''}`}</span>
                    </button>
                  );
                })}
                <div className="chat-at-group-title"><span>知识资料</span></div>
                {knowledgeDocsQuery.isLoading && <span className="chat-at-empty">正在读取知识资料…</span>}
                {!knowledgeDocsQuery.isLoading && slashDocs.length === 0 && <span className="chat-at-empty">没有匹配的知识资料</span>}
                {slashDocs.map((doc) => {
                  const ref = { id: `knowledge:${doc.doc_id}`, label: doc.title };
                  const on = pendingRefs.some((item) => item.id === ref.id);
                  return (
                    <button
                      key={ref.id}
                      type="button"
                      className={`chat-at-item${on ? ' is-on' : ''}`}
                      data-testid={`chat-slash-doc-${doc.doc_id}`}
                      onClick={() => applySlashRef(ref)}
                    >
                      <span className="chat-at-name">{doc.title}</span>
                      <span className="chat-at-meta">{on ? '已引用' : (doc.collection || '知识')}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {atOpen && (
            <div className="chat-at-panel" data-testid="chat-at-panel">
              <div className="chat-at-tabs">
                <button type="button" className={`chat-at-tab${atTab === 'members' ? ' is-on' : ''}`} data-testid="chat-at-tab-members" onClick={() => setAtTab('members')}>成员</button>
                <button type="button" className={`chat-at-tab${atTab === 'materials' ? ' is-on' : ''}`} data-testid="chat-at-tab-materials" onClick={() => setAtTab('materials')}>资料</button>
                <button type="button" className="chat-at-close" aria-label="收起" onClick={() => setAtOpen(false)}>×</button>
              </div>
              {atTab === 'members' ? (
                <div className="chat-at-body">
                  {members.map((member) => (
                    <button
                      key={member.id}
                      type="button"
                      className="chat-at-item"
                      data-testid={`chat-at-member-${member.name}`}
                      onClick={() => { insertMention(member.name); setAtOpen(false); }}
                    >
                      <span className={`chat-dot chat-tone--${toneOf(member.name)}`} aria-hidden="true" />
                      <span className="chat-at-name">@{member.name}</span>
                      <span className="chat-at-meta">{member.kind === 'cli' ? `${harnessLabelOf(member.harness, member.harness_label)} · ${PERMISSION_LABEL[member.permission]}` : member.kind === 'model' ? `模型 · ${member.model}` : '外部成员'}</span>
                    </button>
                  ))}
                  {members.length === 0 && <span className="chat-at-empty">会话里还没有成员，从下面目录拉一位进来。</span>}
                  <div className="chat-at-group-title">
                    <span>拉 Agent 进来</span>
                    <button type="button" className="chat-link-btn" data-testid="chat-at-toggle-catalog" onClick={() => { setAtCatalogOn((prev) => !prev); void catalog.refetch(); }}>{atCatalogOn ? '收起目录' : '展开目录'}</button>
                  </div>
                  {atCatalogOn && addableCatalog.map((item) => {
                    const notReady = item.kind === 'cli' && !item.bot_id && item.usable === false;
                    return (
                      <div key={item.catalog_id} className="chat-at-catalog-row">
                        <button
                          type="button"
                          className={`chat-at-item${notReady ? ' is-disabled' : ''}`}
                          data-testid={`chat-at-catalog-${item.name}`}
                          disabled={notReady}
                          title={notReady ? (item.note || '启动未就绪') : undefined}
                          onClick={() => { if (notReady) return; if (item.kind !== 'cli' || item.bot_id) void addCatalogItem(item); }}
                        >
                          <span className={`chat-dot chat-tone--${toneOf(item.name)}`} aria-hidden="true" />
                          <span className="chat-at-name">{item.name}{notReady ? '（启动未就绪）' : ''}</span>
                          <span className="chat-at-meta">{notReady ? (item.note || '启动未就绪，暂不能加入') : (item.description || item.kind)}</span>
                        </button>
                        {item.kind === 'cli' && !item.bot_id && !notReady && (
                          <div className="chat-at-workdir-row">
                            <input
                              className="chat-at-workdir"
                              data-testid={`chat-at-workdir-${item.name}`}
                              placeholder="白名单内的工作目录"
                              value={harnessWorkdir[item.catalog_id] || ''}
                              onChange={(event) => setHarnessWorkdir((prev) => ({ ...prev, [item.catalog_id]: event.target.value }))}
                            />
                            <button type="button" className="wsx-btn wsx-btn--sm" data-testid={`chat-at-add-${item.name}`} onClick={() => void addCatalogItem(item)}>加入</button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {atCatalogOn && addableCatalog.length === 0 && <span className="chat-at-empty">目录里暂时没有可拉进来的 Agent，请到「连接 → 模型 / 本机客户端」配置。</span>}
                </div>
              ) : (
                <div className="chat-at-body">
                  <input
                    className="chat-at-search"
                    data-testid="chat-at-knowledge-search"
                    placeholder="搜索知识资料"
                    value={atQuery}
                    onChange={(event) => setAtQuery(event.target.value)}
                  />
                  <div className="chat-at-group-title"><span>知识库</span></div>
                  {knowledgeDocsQuery.isLoading && <span className="chat-at-empty">正在读取知识资料…</span>}
                  {!knowledgeDocsQuery.isLoading && atKnowledgeList.length === 0 && (
                    <span className="chat-at-empty">还没有可引用的知识资料</span>
                  )}
                  {atKnowledgeList.map((doc) => {
                    const ref = { id: `knowledge:${doc.doc_id}`, label: doc.title };
                    const on = pendingRefs.some((item) => item.id === ref.id);
                    return (
                      <button
                        key={ref.id}
                        type="button"
                        className={`chat-at-item${on ? ' is-on' : ''}`}
                        data-testid={`chat-at-knowledge-${doc.doc_id}`}
                        onClick={() => toggleRef(ref)}
                      >
                        <span className="chat-at-name">{doc.title}</span>
                        <span className="chat-at-meta">{on ? '已引用' : (doc.collection || '知识')}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          <div className="chat-composer-box">
            {pendingRefs.length > 0 && (
              <div className="chat-ref-chip-row">
                {pendingRefs.map((ref) => (
                  <span key={ref.id} className="chat-ref-chip" data-testid={`chat-ref-chip-${ref.id}`}>
                    {ref.label}
                    <button type="button" aria-label={`移除 ${ref.label}`} onClick={() => toggleRef(ref)}>×</button>
                  </span>
                ))}
              </div>
            )}
            {quoteDrafts.length > 0 && (
              <div className="chat-quote-drafts" data-testid="chat-quote-drafts">
                {quoteDrafts.map((quote) => (
                  <div key={quote.id} className="chat-quote-draft" data-testid={`chat-quote-card-${quote.id}`}>
                    <span className="chat-quote-draft-ico" aria-hidden="true">
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M6 3H3.5v3M10 3h2.5v3M6 13H3.5v-3M10 13h2.5v-3" />
                      </svg>
                    </span>
                    <span className="chat-quote-draft-label" title={quote.text}>{quote.label}</span>
                    <input
                      type="text"
                      className="chat-quote-note-input"
                      data-testid={`chat-quote-note-${quote.id}`}
                      placeholder="添加批注（选填）"
                      value={quote.note}
                      onChange={(event) => setQuoteDrafts((prev) => prev.map((item) => (item.id === quote.id ? { ...item, note: event.target.value } : item)))}
                    />
                    <button
                      type="button"
                      className="chat-quote-remove"
                      data-testid={`chat-quote-remove-${quote.id}`}
                      aria-label="移除这条引用"
                      onClick={() => setQuoteDrafts((prev) => prev.filter((item) => item.id !== quote.id))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              className="chat-composer-input"
              data-testid="chat-input"
              title="Enter 发送 · Shift+Enter 换行"
              rows={1}
              value={draft}
              placeholder={chatModePlaceholder}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }}
              onChange={(event) => renderDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && (slashOpen || atOpen)) {
                  event.preventDefault();
                  if (slashOpen) {
                    setDraft((prev) => stripSlashToken(prev));
                  }
                  if (atOpen) setAtOpen(false);
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey) {
                  if (event.nativeEvent.isComposing || composingRef.current) { event.preventDefault(); return; }
                  event.preventDefault();
                  void send(draft, true);
                }
              }}
            />
            {busy && queueItems.length === 0 && (
              <div className="chat-queue-hint">执行中按 Enter 发送将加入排队</div>
            )}
            <div className="chat-composer-bar">
              <div className="chat-composer-tools">
                <label className="chat-inline-select chat-mode-select" data-testid="chat-mode-wrap" title="这个会话怎么干：直接干 / 先出方案 / 只聊一聊">
                  <span className="sr-only">工作模式</span>
                  <select
                    data-testid="chat-mode-switch"
                    value={currentChatMode}
                    onChange={(event) => void changeChatMode(event.target.value as 'craft' | 'plan' | 'ask')}
                    disabled={busy || updateConversation.isPending}
                  >
                    {CHAT_MODE_OPTIONS.map((option) => (
                      <option key={option.key} value={option.key} title={option.hint}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className={`chat-bar-btn chat-at-plus${atOpen ? ' is-on' : ''}`}
                  data-testid="chat-at"
                  aria-label="添加引用"
                  title="添加成员或引用资料"
                  onClick={() => openAtPanel('members')}
                >
                  <span aria-hidden="true">＋</span>
                  <span className="sr-only">添加引用</span>
                </button>
                {cliMembers.length > 0 && cliMembers.map((member) => (
                  <label key={member.id} className="chat-inline-select chat-perm-select" data-testid={`chat-permission-wrap-${member.name}`}>
                    <span className="sr-only">{cliMembers.length > 1 ? `权限档位 · ${member.name}` : '权限档位'}</span>
                    {cliMembers.length > 1 && <span className="chat-perm-name" aria-hidden="true">{member.name}</span>}
                    <select
                      data-testid={cliMembers.length === 1 ? 'chat-permission-switch' : `chat-permission-switch-${member.name}`}
                      value={member.permission}
                      title={`${member.name} 的权限档位：只读 / 可改工作区`}
                      onChange={(event) => changePermission(member, event.target.value as ChatPermission)}
                      disabled={busy || permBusy}
                    >
                      <option value="read-only">只读</option>
                      <option value="workspace">可改工作区</option>
                    </select>
                  </label>
                ))}
              </div>
              <div className="chat-composer-right">
                {modelSelectOn ? (
                  <label className="chat-inline-select chat-model-select">
                    <span className="sr-only">当前模型</span>
                    <select
                      data-testid="chat-model-switch"
                      value={modelSelectValue}
                      onChange={(event) => void switchModel(event.target.value)}
                      disabled={busy || updateConversation.isPending}
                    >
                      {!modelSelectValue && <option value="" disabled>选择模型后发送</option>}
                      {modelOptions.map((option) => (
                        <option key={option.key} value={option.key}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                ) : cliModelSelectOn && soleMember ? (
                  <span className="chat-model-control">
                    <label className="chat-inline-select chat-model-select chat-model-select--cli">
                      <span className="sr-only">当前模型</span>
                      <select
                        data-testid="chat-model-switch"
                        value={soleMember.model || ''}
                        disabled={busy || modelBusy || updateMember.isPending}
                        onChange={(event) => void changeCliModel(soleMember, event.target.value)}
                      >
                        <option value="">默认（跟随引擎配置）</option>
                        {cliModelChoices.map((option) => (
                          <option key={option.key} value={option.key}>{option.label}</option>
                        ))}
                        {soleMember.model && !cliModelChoices.some((option) => option.key === soleMember.model) && (
                          <option value={soleMember.model}>{soleMember.model}</option>
                        )}
                      </select>
                    </label>
                    {cliModelSupportsCustom && (
                      <input
                        className="chat-insp-select chat-model-custom"
                        data-testid="chat-model-custom"
                        value={customModelOf(soleMember)}
                        placeholder="或输入模型 ID"
                        title={`${harnessLabelOf(soleMember.harness, soleMember.harness_label)} 模型 ID，失焦或回车保存`}
                        onChange={(event) => setCustomModelDraft((prev) => ({ ...prev, [soleMember.id]: event.target.value }))}
                        onBlur={(event) => {
                          const next = event.target.value.trim();
                          if (validateHarnessModel(soleMember.harness, next) === false) {
                            toast.push('模型名不能包含空格或特殊符号', 'error', '模型名不合法');
                            return;
                          }
                          if (next && next !== String(soleMember.model || '')) void changeCliModel(soleMember, next);
                        }}
                        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
                      />
                    )}
                  </span>
                ) : null}
                {isRunning ? (
                  <button type="button" className="chat-send is-stop s8-send-circle" data-testid="chat-stop" aria-label="停止" disabled={stopping} onClick={() => void stop()}>
                    <span className="s8-stop-square" aria-hidden="true" />
                    <span className="sr-only">停止</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="chat-send s8-send-circle"
                    data-testid="chat-send"
                    aria-label="发送"
                    disabled={!draft.trim()}
                    onClick={() => { void send(draft, true); textareaRef.current?.focus(); }}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
                    <span className="sr-only">发送</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      {showInspector && (
        <aside className="chat-inspector" data-testid="chat-inspector" aria-label="会话信息">
          <div className="chat-inspector-head">
            <div className="chat-inspector-tabs" role="tablist" aria-label="会话信息">
              <button type="button" role="tab" aria-selected={inspectorTab === 'members'} className={`chat-inspector-tab${inspectorTab === 'members' ? ' is-on' : ''}`} data-testid="inspector-tab-members" onClick={() => setInspectorTab('members')}>
                成员 <span>{members.length}</span>
              </button>
              <button type="button" role="tab" aria-selected={inspectorTab === 'process'} className={`chat-inspector-tab${inspectorTab === 'process' ? ' is-on' : ''}`} data-testid="inspector-tab-process" onClick={() => setInspectorTab('process')}>
                过程
              </button>
            </div>
            <button type="button" className="chat-inspector-close" aria-label="收起会话信息" onClick={() => setInspectorOpen(false)}>×</button>
          </div>
          <div className="chat-inspector-body">
            {inspectorTab === 'members' ? (
              <div className="chat-insp-members" data-testid="room-members-panel">
                {members.map((member) => (
                  <div key={member.id} className={`chat-insp-member${member.running ? ' is-running' : ''}`} data-testid={`inspector-member-${member.id}`}>
                    <button type="button" className="chat-insp-main-btn" title={`@${member.name}${member.workdir ? ` · ${member.workdir}` : ''}`} onClick={() => insertMention(member.name)}>
                      <span className={`chat-avatar chat-avatar--sm chat-tone--${toneOf(member.name)}`} aria-hidden="true">{avatarText(member.name)}</span>
                      <span className="chat-insp-main">
                        <span className="chat-insp-top">
                          <b>{member.name}</b>
                          {member.kind === 'cli' && <em className={`chat-perm chat-perm--${member.permission}`}>{member.permission === 'workspace' ? '可写' : '只读'}</em>}
                          {member.kind === 'model' && <em className="chat-perm chat-perm--model">模型</em>}
                          {member.kind === 'mcp' && <em className="chat-perm chat-perm--mcp">外部</em>}
                        </span>
                        <span className="chat-insp-meta">
                          {[member.kind === 'cli' ? harnessLabelOf(member.harness, member.harness_label) : member.kind === 'model' ? (member.model_label || member.model) : 'MCP 外部成员', baseName(member.workdir)].filter(Boolean).join(' · ')}
                        </span>
                        {member.running && (
                          <span className="chat-insp-live"><i aria-hidden="true" />{member.current_activity || '正在工作'}</span>
                        )}
                      </span>
                      <span className="chat-insp-at" aria-hidden="true">@</span>
                    </button>
                    {(member.kind === 'cli' || onDirectChat) && (
                      <div className="chat-insp-actions">
                        {member.kind === 'cli' && (
                          <select
                            className="chat-insp-select"
                            data-testid={`inspector-perm-${member.name}`}
                            value={member.permission}
                            title={`${member.name} 的权限档位`}
                            onChange={(event) => changePermission(member, event.target.value as ChatPermission)}
                            disabled={busy || permBusy}
                          >
                            <option value="read-only">只读</option>
                            <option value="workspace">可改工作区</option>
                          </select>
                        )}
                        {member.kind === 'cli' && (() => {
                          const mc = resolveCliModelControl(member, detail.data);
                          return (
                            <>
                              <select
                                className="chat-insp-select"
                                data-testid={`inspector-model-${member.name}`}
                                value={member.model || ''}
                                title={`${member.name} 的模型（${harnessLabelOf(member.harness, member.harness_label)}）`}
                                disabled={busy || modelBusy || updateMember.isPending}
                                onChange={(event) => void changeCliModel(member, event.target.value)}
                              >
                                <option value="">默认（跟随引擎配置）</option>
                                {mc.options.map((option) => (
                                  <option key={option.key} value={option.key}>{option.label}</option>
                                ))}
                                {member.model && !mc.options.some((option) => option.key === member.model) && (
                                  <option value={member.model}>{member.model}</option>
                                )}
                              </select>
                              {mc.supportsCustom && (
                                <input
                                  className="chat-insp-select chat-model-custom"
                                  data-testid={`inspector-model-custom-${member.name}`}
                                  value={customModelOf(member)}
                                  placeholder="或输入模型 ID"
                                  title="输入模型 ID，失焦或回车保存"
                                  onChange={(event) => setCustomModelDraft((prev) => ({ ...prev, [member.id]: event.target.value }))}
                                  onBlur={(event) => {
                                    const next = event.target.value.trim();
                                    if (validateHarnessModel(member.harness, next) === false) {
                                      toast.push('模型名不能包含空格或特殊符号', 'error', '模型名不合法');
                                      return;
                                    }
                                    if (next && next !== String(member.model || '')) void changeCliModel(member, next);
                                  }}
                                  onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
                                />
                              )}
                              <span className="chat-members-meta chat-perm-note">{permissionNoteOf(member.harness, member.permission)}</span>
                            </>
                          );
                        })()}
                        {onDirectChat && member.kind !== 'mcp' && (
                          <button type="button" className="chat-link-btn" data-testid={`inspector-direct-${member.name}`} onClick={() => onDirectChat(member)}>单独聊</button>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : selectedProcess ? (
              <div className="chat-process" data-testid="process-panel">
                <div className="chat-process-head">
                  <div className="chat-process-who">
                    <span className={`chat-avatar chat-avatar--sm chat-tone--${toneOf(selectedProcess.author_name || selectedProcess.model_label || 'AI')}`} aria-hidden="true">{avatarText(selectedProcess.author_name)}</span>
                    <div>
                      <b>{selectedProcess.author_name || selectedProcess.model_label}</b>
                      <span>{[engineHint(selectedProcess.author_name || '', selectedProcess.harness, selectedProcess.harness_label), selectedProcess.stage === 'called' ? '队友 @ 接力' : selectedProcess.stage ? '群主' : ''].filter(Boolean).join(' · ') || '成员'}</span>
                    </div>
                  </div>
                  <span className={`chat-status chat-status--${selectedProcess.status}`} data-testid="process-status">
                    {selectedProcess.status === 'done' ? '完成' : selectedProcess.status === 'canceled' ? '已停止' : selectedProcess.status === 'error' ? '失败' : '运行中'}
                  </span>
                </div>
                <dl className="chat-process-facts">
                  <div><dt>步骤</dt><dd>{(selectedProcess.activities ?? []).length} 步</dd></div>
                  {formatRunMs(selectedProcess.duration_ms) && (<div><dt>用时</dt><dd>{formatRunMs(selectedProcess.duration_ms)}</dd></div>)}
                  {clockOf(selectedProcess.created_at) && (<div><dt>开始</dt><dd>{clockOf(selectedProcess.created_at)}</dd></div>)}
                </dl>
                {processPrompt && (
                  <div className="chat-process-ask">
                    <span>任务</span>
                    <p title={processPrompt.content}>{processPrompt.content}</p>
                  </div>
                )}
                <div className="chat-process-label">过程</div>
                {(selectedProcess.activities ?? []).length > 0 ? (
                  <ol className="chat-process-steps">
                    {(selectedProcess.activities ?? []).map((activity) => (
                      <li key={activity.id}><span className="chat-process-dot" aria-hidden="true" /><span>{activity.label}</span></li>
                    ))}
                  </ol>
                ) : (
                  <p className="chat-inspector-empty">这条回复没有记录步骤。</p>
                )}
                {selectedProcess.status === 'error' && selectedProcess.error && (
                  <div className="chat-process-error">{selectedProcess.error}</div>
                )}
              </div>
            ) : (
              <div className="chat-inspector-empty" data-testid="process-empty">点一条回复下的「过程」，这里会展开每一步。</div>
            )}
          </div>
        </aside>
      )}
      {hermesOpen && conversation.workspace_id && (
        <HermesSyncDialog workspaceId={conversation.workspace_id} onClose={() => setHermesOpen(false)} />
      )}
      {saveTarget && (
        <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="存为交付" onClick={(event) => { if (event.target === event.currentTarget) setSaveTarget(null); }}>
          <div className="wsx-dialog" data-testid="save-delivery-dialog">
            <div className="wsx-dialog-head">
              <strong>把这条回复存为正式交付</strong>
              <button type="button" className="wsx-link" onClick={() => setSaveTarget(null)}>关闭</button>
            </div>
            <p className="wsx-sub">将把回复正文原样写成一个真实文件并生成带 SHA256 清单的交付卡，等待同事验收。</p>
            <label className="wsx-field">
              <span>文件名</span>
              <input className="wsx-input" data-testid="save-delivery-name" value={saveName} onChange={(event) => setSaveName(event.target.value)} />
            </label>
            <label className="wsx-field">
              <span>交付说明（可选）</span>
              <input className="wsx-input" data-testid="save-delivery-summary" value={saveSummary} onChange={(event) => setSaveSummary(event.target.value)} />
            </label>
            <div className="wsx-dialog-actions">
              <button type="button" className="wsx-btn" onClick={() => setSaveTarget(null)}>取消</button>
              <button type="button" className="wsx-btn wsx-btn--primary" data-testid="save-delivery-submit" disabled={savingDelivery || !saveName.trim()} onClick={() => void submitSaveDelivery()}>{savingDelivery ? '提交中…' : '提交验收'}</button>
            </div>
          </div>
        </div>
      )}
      {participantOpen && (
        <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="添加同事" onClick={(event) => { if (event.target === event.currentTarget) setParticipantOpen(false); }}>
          <div className="wsx-dialog" data-testid="add-participant-dialog">
            <div className="wsx-dialog-head">
              <strong>添加同事进这条私密会话</strong>
              <button type="button" className="wsx-link" onClick={() => setParticipantOpen(false)}>关闭</button>
            </div>
            <p className="wsx-sub">只有被加入的同事能看到这条会话与里面的消息；会话仍只对参与者可见。</p>
            <label className="wsx-field">
              <span>选择同事</span>
              <select className="wsx-select" data-testid="add-participant-select" value={participantId} onChange={(event) => setParticipantId(event.target.value)}>
                <option value="">{teamMembersQuery.isLoading ? '读取中…' : participantCandidates.length ? '请选择…' : '没有可加入的同事'}</option>
                {participantCandidates.map((m) => <option key={m.account} value={m.account}>{m.name}{m.team ? `（${m.team}）` : ''}</option>)}
              </select>
            </label>
            <div className="wsx-dialog-actions">
              <button type="button" className="wsx-btn" onClick={() => setParticipantOpen(false)}>取消</button>
              <button type="button" className="wsx-btn wsx-btn--primary" data-testid="add-participant-submit" disabled={!participantId || addingParticipant} onClick={() => void addParticipant()}>{addingParticipant ? '添加中…' : '加入会话'}</button>
            </div>
          </div>
        </div>
      )}
      {memberDialogOpen && (
        <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="会话成员" onClick={(event) => { if (event.target === event.currentTarget) setMemberDialogOpen(false); }}>
          <div className="wsx-dialog chat-members-dialog" data-testid="session-members-dialog">
            <div className="wsx-dialog-head">
              <strong>成员</strong>
              <button type="button" className="wsx-link" onClick={() => setMemberDialogOpen(false)}>关闭</button>
            </div>
            <div className="chat-members-vis" data-testid="session-members-visibility">{visibilityText}</div>
            {conversation.participant_only === 1 && <div className="chat-members-note">仅参与者可查看与发言</div>}
            {canAddParticipant && (
              <button
                type="button"
                className="wsx-link chat-members-addlink"
                data-testid="chat-add-participant-btn"
                onClick={() => { setMemberDialogOpen(false); setParticipantOpen(true); }}
              >
                添加同事
              </button>
            )}
            <div className="chat-members-section">参与者</div>
            <ul className="chat-members-list">
              <li data-testid="session-member-creator">
                <span className="chat-members-name">{creatorName}</span>
                <span className="chat-members-tag">创建者</span>
              </li>
              {otherParticipants.map((person) => (
                <li key={person.person_id} data-testid={`session-member-${person.person_id}`}>
                  <span className="chat-members-name">{person.name}</span>
                  {(meId === conversation.person_id || meId === person.person_id) && (
                    <button
                      type="button"
                      className="chat-link-btn"
                      data-testid={`session-member-remove-${person.person_id}`}
                      disabled={memberBusy}
                      onClick={() => void removeConversationParticipant(person.person_id)}
                    >
                      移除
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {memberCandidates.length > 0 && (
              <div className="chat-members-add">
                <select
                  className="wsx-select"
                  aria-label="选择要加入的同事"
                  data-testid="member-add-select"
                  value={memberPick}
                  onChange={(event) => setMemberPick(event.target.value)}
                >
                  <option value="">{teamMembersQuery.isLoading ? '读取成员…' : '添加同事'}</option>
                  {memberCandidates.map((m) => <option key={m.account} value={m.account}>{m.name}</option>)}
                </select>
                <button
                  type="button"
                  className="wsx-btn wsx-btn--sm wsx-btn--primary"
                  data-testid="member-add-btn"
                  disabled={!memberPick || memberBusy}
                  onClick={() => void addConversationParticipant(memberPick)}
                >
                  添加
                </button>
              </div>
            )}
            <div className="chat-members-section">AI 成员</div>
            <ul className="chat-members-list">
              {members.map((member) => (
                <li key={member.id} data-testid={`session-ai-member-${member.id}`}>
                  <span className="chat-members-name">{member.name}</span>
                  <span className="chat-members-meta">
                    {member.kind === 'cli'
                      ? `本机 CLI · ${member.permission === 'workspace' ? '工作区可写' : '只读'}`
                      : member.kind === 'model'
                        ? '模型 · 只读'
                        : '外部 MCP'}
                  </span>
                </li>
              ))}
              {members.length === 0 && <li className="chat-members-empty">还没有 AI 成员</li>}
            </ul>
            {conversation.workspace_id && (
              <button
                type="button"
                className="wsx-link chat-members-hook"
                data-testid="work-local-ai-btn"
                onClick={() => { setMemberDialogOpen(false); setHermesOpen(true); }}
              >
                接入外部 Agent 领活
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- 会话成员与过程面板（供右侧唯一抽屉复用） ---------- */

export function ChatAssistantPanel({ conversationId, processMessage, onDirectChat }: { conversationId: string; processMessage?: ChatMessage | null; onDirectChat?: (member: ChatMember) => void }) {
  const detail = useChatConversation(conversationId, { refetchInterval: 4000 });
  const session = useSession();
  const team = useTeamMembers();
  const [tab, setTab] = useState<'members' | 'process'>('members');
  useEffect(() => {
    if (processMessage) setTab('process');
  }, [processMessage]);
  const conversation = detail.data;
  const members = conversation?.members ?? [];
  const participants = conversation?.participants ?? [];
  const meId = session.data?.identity.id ?? '';
  const creatorName = (team.data?.items ?? []).find((m) => m.account === conversation?.person_id)?.name
    || (conversation?.person_id === meId ? (session.data?.identity.name || conversation?.person_id || '') : (conversation?.person_id || ''));
  const activeMessage = processMessage || null;
  const updateMember = useUpdateChatMember(conversationId);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [permBusy, setPermBusy] = useState(false);
  const permQueueRef = useRef<Promise<void>>(Promise.resolve());
  const permPendingRef = useRef(0);
  const changePermission = (member: ChatMember, permission: ChatPermission) => {
    if (member.permission === permission) return;
    permPendingRef.current += 1;
    setPermBusy(true);
    permQueueRef.current = permQueueRef.current.catch(() => undefined).then(async () => {
      try {
        await updateMember.mutateAsync({ memberId: member.id, permission });
        toast.push(`${member.name} 的权限已切换为 ${PERMISSION_LABEL[permission]}。`, 'ok', '权限已更新');
        void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', conversationId] });
      } catch (error) {
        toast.push(errorMessageOf(error, '权限更新失败'), 'error', '更新失败');
      }
    }).finally(() => {
      permPendingRef.current -= 1;
      if (permPendingRef.current <= 0) setPermBusy(false);
    });
  };
  const [modelBusy, setModelBusy] = useState(false);
  const modelQueueRef = useRef<Promise<void>>(Promise.resolve());
  const modelPendingRef = useRef(0);
  const [customModelDraft, setCustomModelDraft] = useState<Record<string, string>>({});
  const customModelOf = (member: ChatMember) => customModelDraft[member.id] ?? String(member.model || '');
  const changeCliModel = (member: ChatMember, nextModel: string) => {
    const modelVal = String(nextModel ?? '').trim();
    if (modelVal && !validateHarnessModel(member.harness, modelVal)) {
      toast.push('模型名不能包含空格或特殊符号', 'error', '模型名不合法');
      return;
    }
    if (String(member.model || '') === modelVal) return;
    modelPendingRef.current += 1;
    setModelBusy(true);
    modelQueueRef.current = modelQueueRef.current.catch(() => undefined).then(async () => {
      try {
        await updateMember.mutateAsync({ memberId: member.id, model: modelVal });
        toast.push('后面的回复会用新模型，前面记录保留。', 'ok', '模型已切换');
        void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', conversationId] });
      } catch (error) {
        toast.push(errorMessageOf(error, '切换失败'), 'error', '切换失败');
      }
    }).finally(() => {
      modelPendingRef.current -= 1;
      if (modelPendingRef.current <= 0) setModelBusy(false);
    });
  };
  return (
    <div className="wsx-assist-panel" data-testid="assistant-panel">
      <div className="wsx-assist-tabs" role="tablist" aria-label="成员与过程">
        <button type="button" role="tab" aria-selected={tab === 'members'} className={`wsx-assist-tab${tab === 'members' ? ' is-on' : ''}`} data-testid="inspector-tab-members" onClick={() => setTab('members')}>
          成员 {members.length}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'process'} className={`wsx-assist-tab${tab === 'process' ? ' is-on' : ''}`} data-testid="inspector-tab-process" onClick={() => setTab('process')}>
          过程
        </button>
      </div>
      {tab === 'members' ? (
        <div className="wsx-assist-body">
          <div className="wsx-drawer-sec-title">参与者</div>
          <ul className="chat-members-list">
            <li data-testid="inspector-participant-creator">
              <span className="chat-members-name">{creatorName || '—'}</span>
              <span className="chat-members-tag">创建者</span>
            </li>
            {participants.filter((p) => p.person_id !== conversation?.person_id).map((p) => (
              <li key={p.person_id}><span className="chat-members-name">{p.name}</span></li>
            ))}
          </ul>
          <div className="wsx-drawer-sec-title">AI 成员</div>
          <ul className="chat-members-list">
            {members.map((member) => (
              <li key={member.id} data-testid={`inspector-member-${member.id}`}>
                <span className="chat-members-name">{member.name}{member.running ? ' · 正在工作' : ''}</span>
                <span className="chat-members-meta">
                  {member.kind === 'cli'
                    ? `${harnessLabelOf(member.harness, member.harness_label)} · ${member.permission === 'workspace' ? '工作区可写' : '只读'}`
                    : member.kind === 'model' ? '模型 · 只读' : '外部 MCP'}
                </span>
                {member.kind === 'cli' && (
                  <select
                    className="chat-insp-select"
                    data-testid={`inspector-perm-${member.name}`}
                    value={member.permission}
                    title={`${member.name} 的权限档位`}
                    onChange={(event) => changePermission(member, event.target.value as ChatPermission)}
                    disabled={permBusy}
                  >
                    <option value="read-only">只读</option>
                    <option value="workspace">可改工作区</option>
                  </select>
                )}
                {member.kind === 'cli' && (() => {
                  const mc = resolveCliModelControl(member, detail.data);
                  return (
                    <>
                      <select
                        className="chat-insp-select"
                        data-testid={`inspector-model-${member.name}`}
                        value={member.model || ''}
                        title={`${member.name} 的模型（${harnessLabelOf(member.harness, member.harness_label)}）`}
                        disabled={modelBusy || updateMember.isPending}
                        onChange={(event) => void changeCliModel(member, event.target.value)}
                      >
                        <option value="">默认（跟随引擎配置）</option>
                        {mc.options.map((option) => (
                          <option key={option.key} value={option.key}>{option.label}</option>
                        ))}
                        {member.model && !mc.options.some((option) => option.key === member.model) && (
                          <option value={member.model}>{member.model}</option>
                        )}
                      </select>
                      {mc.supportsCustom && (
                        <input
                          className="chat-insp-select chat-model-custom"
                          data-testid={`inspector-model-custom-${member.name}`}
                          value={customModelOf(member)}
                          placeholder="或输入模型 ID"
                          title="输入模型 ID，失焦或回车保存"
                          onChange={(event) => setCustomModelDraft((prev) => ({ ...prev, [member.id]: event.target.value }))}
                          onBlur={(event) => {
                            const next = event.target.value.trim();
                            if (validateHarnessModel(member.harness, next) === false) {
                              toast.push('模型名不能包含空格或特殊符号', 'error', '模型名不合法');
                              return;
                            }
                            if (next && next !== String(member.model || '')) void changeCliModel(member, next);
                          }}
                          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
                        />
                      )}
                      <span className="chat-members-meta chat-perm-note">{permissionNoteOf(member.harness, member.permission)}</span>
                    </>
                  );
                })()}
                {onDirectChat && member.kind !== 'mcp' && (
                  <button type="button" className="chat-link-btn" data-testid={`inspector-direct-${member.name}`} onClick={() => onDirectChat(member)}>单独聊</button>
                )}
              </li>
            ))}
            {members.length === 0 && <li className="chat-members-empty">还没有 AI 成员</li>}
          </ul>
        </div>
      ) : activeMessage ? (
        <div className="chat-process" data-testid="process-panel">
          <div className="chat-process-head">
            <div className="chat-process-who">
              <span className={`chat-avatar chat-avatar--sm chat-tone--${toneOf(activeMessage.author_name || activeMessage.model_label || 'AI')}`} aria-hidden="true">{avatarText(activeMessage.author_name)}</span>
              <div>
                <b>{activeMessage.author_name || activeMessage.model_label}</b>
                <span>{[engineHint(activeMessage.author_name || '', activeMessage.harness, activeMessage.harness_label), activeMessage.stage === 'called' ? '队友 @ 接力' : activeMessage.stage ? '群主' : ''].filter(Boolean).join(' · ') || '成员'}</span>
              </div>
            </div>
            <span className={`chat-status chat-status--${activeMessage.status}`} data-testid="process-status">
              {activeMessage.status === 'done' ? '完成' : activeMessage.status === 'canceled' ? '已停止' : activeMessage.status === 'error' ? '失败' : '运行中'}
            </span>
          </div>
          <dl className="chat-process-facts">
            <div><dt>步骤</dt><dd>{(activeMessage.activities ?? []).length} 步</dd></div>
            {formatRunMs(activeMessage.duration_ms) && (<div><dt>用时</dt><dd>{formatRunMs(activeMessage.duration_ms)}</dd></div>)}
            {clockOf(activeMessage.created_at) && (<div><dt>开始</dt><dd>{clockOf(activeMessage.created_at)}</dd></div>)}
          </dl>
          <div className="chat-process-label">过程</div>
          {(activeMessage.activities ?? []).length > 0 ? (
            <ol className="chat-process-steps">
              {(activeMessage.activities ?? []).map((activity) => (
                <li key={activity.id}><span className="chat-process-dot" aria-hidden="true" /><span>{activity.label}</span></li>
              ))}
            </ol>
          ) : (
            <p className="chat-inspector-empty">这条回复没有记录步骤。</p>
          )}
          {activeMessage.status === 'error' && activeMessage.error && <div className="chat-process-error">{activeMessage.error}</div>}
        </div>
      ) : (
        <div className="wsx-assist-body">
          <div className="chat-inspector-empty" data-testid="process-empty">点一条回复下的「过程」，这里会展开每一步。</div>
        </div>
      )}
    </div>
  );
}
