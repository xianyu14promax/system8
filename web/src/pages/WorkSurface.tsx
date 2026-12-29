import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DeliveryDetail } from './DeliveryDetail';
import { ChatAssistantPanel, ChatThread } from './Chat';
import { SessionRail } from '../components/SessionRail';
import { Markdown } from '../components/markdown';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  useAddWorkspaceArtifact,
  useAddWorkspaceMessage,
  useCreateAssignment,
  useCreateHandoff,
  useCreateWorkspace,
  useDecideHandoff,
  useDispatchGate,
  useDispatchRun,
  useDiscoverCapabilities,
  useHandoffRun,
  useKnowledgeDocuments,
  usePauseRun,
  usePrepareWorkspace,
  useResendCommand,
  useRestoreWorkspaceArtifactVersion,
  useResumeRun,
  useSession,
  useSubmitWorkspace,
  useSyncWorkspaceHermes,
  useThreads,
  type ChatMessage,
  type TaskThreadItem,
  useUpdateAssignment,
  useUpdateWorkspace,
  useWorkspace,
  useWorkspaceArtifactVersions,
  useWorkspaceHermes,
  useWorkspaceChats,
  useCreateWorkspaceChat,
  useCreateChatConversation,
  useForkChatConversation,
  useWorkspaceAssignments,
  useWorkspaceCollaboration,
  useWorkspaceEvents,
  useWorkspaceHandoffs,
  useWorkspaceMembers,
} from '../lib/queries';
import type {
  CapDiscoveryItem,
  CollabAgent,
  CollabCommand,
  CollabNode,
  CollabRun,
  KnowledgeDocMeta,
  Workspace,
  WorkspaceArtifact,
  WorkspaceEventItem,
  WorkspaceExecution,
  WorkspaceStep,
} from '../lib/types';
import { ApiError, api } from '../lib/api';
import { ErrorState, Loading } from '../components/ui';
import { useToast } from '../components/toast';
import { acceptanceLabel, bytes, formatDate, plainText, relativeTime, shortHash, visibilityLabel } from '../lib/format';
import { ObBlock, ObEmpty, ObFacts, ObPill, ObTable } from '../components/objectpage';
import { RegisterAgentForm } from './CollabSurface';
import { normalizePane, type PaneKey } from '../lib/work-pane';
import { isEmptyDraftChat } from '../lib/workbuddy-closure';
import { HermesSyncDialog } from '../components/HermesSyncDialog';

/* ---------- 语义标签 ---------- */

type Tone = 'ok' | 'warn' | 'danger' | 'muted' | 'brand';
type Label = { label: string; tone: Tone };

const STEP_STATUS: Record<string, Label> = {
  pending: { label: '待执行', tone: 'muted' },
  running: { label: '执行中', tone: 'brand' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  blocked: { label: '阻塞', tone: 'warn' },
};

const RUN_STATUS: Record<string, Label> = {
  queued: { label: '待接收', tone: 'muted' },
  running: { label: '执行中', tone: 'brand' },
  paused: { label: '已暂停', tone: 'warn' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'muted' },
};

const COMMAND_STATUS: Record<string, Label> = {
  pending: { label: '待下发', tone: 'warn' },
  delivered: { label: '已送达', tone: 'brand' },
  acked: { label: '已确认', tone: 'ok' },
  expired: { label: '已过期', tone: 'muted' },
  failed: { label: '下发失败', tone: 'danger' },
};

const STEP_KIND: Record<string, string> = {
  input: '输入',
  compose: '执行',
  review: '验证',
  handoff: '交接',
  manual: '人工',
};

const SOURCE_LABEL: Record<string, string> = {
  agent: 'Agent 回报',
  user: '用户上传',
  workspace: '工作提交',
  upload: '上传',
  import: '批量导入',
};

const ROLE: Record<string, string> = {
  producer: '生产',
  verifier: '验证',
  manager: '管理',
  observer: '观察',
};

const COMMAND_TYPE: Record<string, string> = {
  'task.assign': '派发任务',
  'artifact.verify': '验证产物',
  'run.pause': '暂停运行',
  'run.resume': '恢复运行',
  'collaboration.accept': '接受交接',
};

const EVENT_LABEL: Record<string, string> = {
  'hermes.tool': '运行工具',
  'agent.registered': 'Agent 登记',
  'agent.policy_changed': '派发策略变更',
  'agent.revoked': 'Agent 撤销',
  'agent.heartbeat': 'Agent 心跳',
  'run.dispatched': '运行已派发',
  'run.paused': '运行已暂停',
  'run.resumed': '运行已恢复',
  'run.completed': '运行完成',
  'run.failed': '运行失败',
  'handoff.offered': '交接已发起',
  'handoff.accepted': '交接已接受',
  'handoff.created': '交接已发起',
  'handoff.rejected': '交接被打回',
  'handoff.decided': '交接已判定',
  'member.added': '成员加入',
  'member.removed': '成员移除',
  'assignment.created': '分工已派出',
  'assignment.assigned': '分工已改派',
  'assignment.updated': '分工已更新',
  'assignment.submitted': '分工已提交',
  'assignment.accepted': '分工已验收',
  'assignment.rejected': '分工被打回',
  'command.acked': '指令已确认',
  'command.resent': '指令已重发',
  'verification.completed': '独立验证完成',
  'delivery.submitted': '交付已提交',
  'delivery.revoked': '交付已撤销',
  'delivery.accepted': '验收通过',
  'delivery.rejected': '验收打回',
  'delivery.pending': '验收退回待定',
  'workspace.closed': '工作已归档',
  'workspace.reopened': '工作重新打开',
  'workspace.shared': '共享范围变更',
  'workspace.created': '工作创建',
  'workspace.updated': '工作更新',
  'workspace.artifact.added': '产物更新',
  'artifact.registered': '产物已登记',
  'artifact.restored': '产物恢复',
};

const INPUT_KIND: Record<string, string> = {
  note: '说明',
  file: '文件',
  knowledge: '知识',
  capability: '能力',
  data: '数据',
};

const ARTIFACT_KIND_LABEL: Record<string, string> = {
  markdown: 'Markdown',
  text: '纯文本',
  json: 'JSON',
  csv: '表格 CSV',
  code: '代码',
  html: 'HTML',
};

const ASSIGNMENT_STATUS: Record<string, Label> = {
  open: { label: '待开始', tone: 'muted' },
  working: { label: '在做', tone: 'brand' },
  submitted: { label: '已交 · 等接收', tone: 'warn' },
  accepted: { label: '已接收', tone: 'ok' },
  rejected: { label: '已打回', tone: 'danger' },
};

const HANDOFF_STATUS: Record<string, Label> = {
  pending: { label: '待接收', tone: 'warn' },
  accepted: { label: '已接收', tone: 'ok' },
  rejected: { label: '已打回', tone: 'danger' },
};

const MEMBER_ROLE: Record<string, string> = {
  owner: '创建者',
  contributor: '参与人',
  reviewer: '评审人',
  observer: '观察者',
};

function contributorOf(artifact: WorkspaceArtifact, me?: string): string {
  if (artifact.source === 'agent') return artifact.agent || 'Agent';
  // 用户上传的产物写真实姓名，不写「我」——别人看同一份工作面时也能知道是谁交的。
  if (artifact.source === 'user') return me?.trim() || '我';
  if (artifact.source === 'import') return '导入';
  if (artifact.source === 'restore') return '恢复';
  return artifact.source || '—';
}

function labelOf(map: Record<string, Label>, key: string | undefined | null): Label {
  if (!key) return { label: '未知', tone: 'muted' };
  return map[key] ?? { label: key, tone: 'muted' };
}

function messageOf(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return `${err.message}（${err.status} / ${err.code}）`;
  if (err instanceof Error) return err.message;
  return fallback;
}

function elapsed(from?: string | null, to?: string | null): string {
  if (!from) return '未开始';
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : Date.now();
  if (Number.isNaN(start) || Number.isNaN(end)) return '—';
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
}

type ContextPreviewData = {
  capability: null | { key: string; name: string; version: string; instructions: string; checklist: string; skill_excerpt: string; has_content: boolean; truncated: boolean; error?: string };
  knowledge: Array<{ doc_id: string; title: string; snippet: string }>;
  experiences: Array<{ id: string; title: string; summary: string }>;
  memory: { injected: boolean; count: number; reason: string };
  inputs: Array<{ id: string; name: string; kind: string }>;
  business?: Array<{ kind: string; id: string; title?: string; text: string; missing?: boolean }>;
  prompt_preview?: string;
  recent_runs: Array<{ id: string; status: string }>;
  provenance: { capability_ref?: string; knowledge_doc_ids?: string[]; experience_ids?: string[]; memory_excluded_by_policy?: boolean };
};

/* ---------- 主工作面 ---------- */

export function WorkSurface() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();

  const workspace = useWorkspace(id);
  const session = useSession();
  const collab = useWorkspaceCollaboration(id);
  const events = useWorkspaceEvents(id);
  const members = useWorkspaceMembers(id);
  const assignments = useWorkspaceAssignments(id);
  const handoffs = useWorkspaceHandoffs(id);
  const createAssignment = useCreateAssignment(id);
  const updateAssignment = useUpdateAssignment(id);
  const createHandoff = useCreateHandoff();
  const decideHandoff = useDecideHandoff();

  const [rosterOpen, setRosterOpen] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [dispatchStepId, setDispatchStepId] = useState<string | null>(null);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [search, setSearch] = useSearchParams();
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftKind] = useState<'note' | 'decision' | 'handoff'>('note');
  const [hermesOpen, setHermesOpen] = useState(false);
  const [handoffTarget, setHandoffTarget] = useState('');
  const [asgOpen, setAsgOpen] = useState(false);
  const [asgDraft, setAsgDraft] = useState({ title: '', assignee_id: '', requirement: '', due_at: '' });
  const [hofOpen, setHofOpen] = useState(false);
  const [hofDraft, setHofDraft] = useState({ artifactId: '', versionId: '', to_person: '', note: '', assignmentId: '' });
  const [hofReject, setHofReject] = useState<{ id: string; reason: string } | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [sideSection, setSideSection] = useState<PaneKey | 'overview'>('overview');
  const [drawerTab, setDrawerTab] = useState<'delivery' | 'info' | 'members'>('delivery');
  const [drawerPreview, setDrawerPreview] = useState<{ name: string; text: string; href: string; sha256?: string; size?: number } | null>(null);
  const [drawerProcess, setDrawerProcess] = useState<ChatMessage | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => typeof window === 'undefined' || window.innerWidth >= 1100);
  const threadsQuery = useThreads();
  useEffect(() => {
    document.body.classList.add('s8-session-view');
    return () => document.body.classList.remove('s8-session-view');
  }, []);
  // 点交付卡/产物文件：直接在当前抽屉顶部预览正文（哈希折叠）；在「成员与过程」页签时切回「交付与验收」，
  // 在「详情与来源」的子页时回到概览，不再强制把用户踢去别的页签。
  const openDrawerFile = (payload: { name: string; text: string; href: string; sha256?: string; size?: number }) => {
    setDrawerPreview(payload);
    setDrawerTab((prev) => (prev === 'members' ? 'delivery' : prev));
    setSideSection((prev) => (prev !== 'overview' && prev !== 'work' ? 'overview' : prev));
    setDetailOpen(true);
  };
  const openDrawerProcess = (message: ChatMessage) => {
    setDrawerProcess(message);
    setDrawerTab('members');
    setDetailOpen(true);
  };
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(max-width: 1099px)');
    const onChange = () => setSidebarOpen(!media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  const [attachInputOpen, setAttachInputOpen] = useState(false);
  const [inputName, setInputName] = useState('');
  const [inputContent, setInputContent] = useState('');
  const [dispatchTargetId, setDispatchTargetId] = useState('');
  const queryClient = useQueryClient();
  const chatsQuery = useWorkspaceChats(id);
  const createWsChat = useCreateWorkspaceChat(id);
  const createPlainChat = useCreateChatConversation();
  const forkChat = useForkChatConversation();
  // ?chat= 指向不在当前列表里的会话时向详情接口核实真实权限，绝不静默回退主讨论后把 ?send= 发错地方
  const chatParamRaw = search.get('chat') || '';
  const chatsLoaded = !chatsQuery.isLoading;
  const chatInList = (chatsQuery.data?.items ?? []).some((item) => item.chat_id === chatParamRaw);
  const chatParamCheck = useQuery({
    queryKey: ['work-chat-param', id, chatParamRaw],
    queryFn: ({ signal }) => api.get<{ id: string; workspace_id?: string; title?: string }>(`/api/v1/chat/conversations/${encodeURIComponent(chatParamRaw)}`, signal),
    enabled: chatsLoaded && Boolean(chatParamRaw) && !chatInList,
    retry: false,
  });
  const artifactVersions = useWorkspaceArtifactVersions(id, hofDraft.artifactId || null, Boolean(hofDraft.artifactId));

  const updateWorkspace = useUpdateWorkspace(id);
  const hermesLink = useWorkspaceHermes(id);
  const syncHermes = useSyncWorkspaceHermes(id);
  const hermesBusyRef = useRef(false);
  const prepareWorkspace = usePrepareWorkspace(id);
  const addMessage = useAddWorkspaceMessage(id);
  const pauseRun = usePauseRun(id);
  const resumeRun = useResumeRun(id);
  const handoffRun = useHandoffRun(id);
  const resendCommand = useResendCommand(id);

  const ws = workspace.data;
  const contextPreview = useQuery({
    queryKey: ['workspace-context-preview', id],
    queryFn: ({ signal }) => api.get<ContextPreviewData>(`/api/v1/workspaces/${encodeURIComponent(id)}/context-preview`, signal),
    enabled: Boolean(id && ws?.id),
    staleTime: 10_000,
  });
  /* 唯一工作面：永远落在 work / inputs / deliveries / plan 四个主值之一。 */
  const pane: PaneKey = search.get('tab') ? normalizePane(search.get('tab')) : 'work';
  const patchPane = (key: string) => {
    const params = new URLSearchParams(search);
    params.delete('assignment');
    params.delete('section');
    params.set('tab', normalizePane(key));
    setSearch(params, { replace: true });
  };

  useEffect(() => {
    if (pane !== 'work') {
      setSideSection(pane);
      setDrawerTab(pane === 'deliveries' ? 'delivery' : 'info');
      setDetailOpen(true);
    }
  }, [pane]);  const rawTab = search.get('tab');
  const sectionParam = search.get('section') || '';
  useEffect(() => {
    if (rawTab && rawTab !== normalizePane(rawTab)) {
      const params = new URLSearchParams(search);
      params.set('tab', normalizePane(rawTab));
      if (['assignments', 'handoffs', 'executions', 'collab'].includes(rawTab) && !params.get('section')) {
        params.set('section', rawTab === 'collab' ? 'executions' : rawTab);
      }
      setSearch(params, { replace: true });
    }
  }, [rawTab, search, setSearch]);
  useEffect(() => {
    if (pane !== 'plan') return;
    const targetId = sectionParam ? `section-${sectionParam}` : (search.get('assignment') ? 'section-handoffs' : '');
    if (targetId) {
      window.setTimeout(() => document.getElementById(targetId)?.scrollIntoView({ block: 'start' }), 60);
    }
  }, [pane, sectionParam, search]);

  const steps = useMemo(() => ws?.plan ?? [], [ws]);
  const doneCount = steps.filter((step) => step.status === 'done').length;
  const nextStep = !ws || ws.status === 'submitted' || ws.status === 'closed'
    ? null
    : steps.find((step) => step.status !== 'done') ?? null;

  const agents = collab.data?.agents ?? [];
  const runs = collab.data?.runs ?? [];
  const memberRows = members.data?.items ?? [];
  const assignmentRows = assignments.data?.items ?? [];
  const handoffRows = handoffs.data?.items ?? [];
  const me = session.data?.identity.id ?? '';
  const people = useMemo(() => {
    const roster = memberRows.map((member) => ({ id: member.person_id, name: member.name, role: member.role }));
    if (ws?.person_id && !roster.some((person) => person.id === ws.person_id)) {
      roster.unshift({ id: ws.person_id, name: ws.person_name || ws.person_id, role: 'owner' });
    }
    return roster;
  }, [memberRows, ws?.person_id, ws?.person_name]);
  const nodes = collab.data?.nodes ?? [];
  const pendingCommands = collab.data?.pending_commands ?? [];
  const selectedRun = runs.find((run) => run.id === selectedRunId) ?? null;
  const dispatchStep = steps.find((step) => step.id === dispatchStepId) ?? null;

  // 从「派给我的 / 交结果」进来时，直接把交接表单展开，并关联对应分工、预填产物与接收人。
  const assignmentParam = search.get('assignment') || '';
  useEffect(() => {
    if (!assignmentParam || pane !== 'plan' || !ws || !assignmentRows.length) return;
    const target = assignmentRows.find((item) => item.id === assignmentParam && item.assignee_id === me);
    if (!target) return;
    setHofOpen(true);
    setHofDraft((prev) => {
      if (prev.assignmentId === target.id) return prev;
      return {
        ...prev,
        assignmentId: target.id,
        artifactId: prev.artifactId || ws.artifacts[0]?.id || '',
        to_person: prev.to_person || (ws.person_id && ws.person_id !== me ? ws.person_id : ''),
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignmentParam, pane, ws?.id, assignmentRows.length, me]);

  const executionRows = useMemo(() => {
    const rows: Array<{ run?: CollabRun; node?: CollabNode; execution?: WorkspaceExecution }> = [];
    const seen = new Set(runs.map((run) => run.id));
    for (const run of runs) rows.push({ run, node: nodes.find((node) => node.run_id === run.id) });
    for (const execution of ws?.executions ?? []) {
      if (!seen.has(execution.run_id)) rows.push({ execution });
    }
    return rows;
  }, [runs, nodes, ws?.executions]);

  const timelineItems = useMemo(
    () => [...(events.data?.items ?? [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)),
    [events.data],
  );

  const rosterRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (rosterOpen) rosterRef.current?.scrollIntoView({ block: 'nearest' });
  }, [rosterOpen]);
  useEffect(() => {
    if (!hermesLink.data?.linked || hermesLink.data.auto_sync === false) return;
    const timer = window.setInterval(() => {
      if (hermesBusyRef.current || document.hidden) return;
      hermesBusyRef.current = true;
      syncHermes.mutate({}, { onSettled: () => { hermesBusyRef.current = false; } });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hermesLink.data?.linked, hermesLink.data?.auto_sync, hermesLink.data?.client, hermesLink.data?.session_id, id]);

  const act = async (run: () => Promise<unknown>, title: string, body: string) => {
    try {
      await run();
      toast.push(body, 'ok', title);
    } catch (err) {
      toast.push(messageOf(err, '操作失败'), 'error', '操作失败');
    }
  };

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content) return;
    try {
      await addMessage.mutateAsync({ kind: draftKind, content });
      setDraft('');
      toast.push('工作批注已保存（仅作团队备注，不进入对话模型历史）', 'ok', '批注已保存');
    } catch (err) {
      toast.push(messageOf(err, '写入失败'), 'error', '写入失败');
    }
  };

  const addInputNote = async () => {
    if (!inputContent.trim() || !ws) return;
    try {
      await api.post(`/api/v1/workspaces/${encodeURIComponent(ws.id)}/inputs`, {
        kind: 'note',
        name: inputName.trim() || '补充说明',
        content: inputContent.trim(),
      });
      setInputName('');
      setInputContent('');
      await workspace.refetch();
      void queryClient.invalidateQueries({ queryKey: ['workspace-context-preview', id] });
      toast.push('输入材料已添加并重新装配上下文', 'ok', '已添加');
    } catch (err) {
      toast.push(messageOf(err, '添加输入失败'), 'error', '添加失败');
    }
  };

  const workspaceChats = chatsQuery.data?.items ?? [];
  const chatParam = chatParamRaw;
  let activeChatId = '';
  let chatParamError = '';
  let chatPending = false;
  let activeWorkspaceChat: (typeof workspaceChats)[number] | null = null;
  if (chatParam) {
    if (!chatsLoaded) {
      chatPending = true;
    } else if (chatInList) {
      activeWorkspaceChat = workspaceChats.find((item) => item.chat_id === chatParam) || null;
      activeChatId = chatParam;
    } else if (chatParamCheck.isLoading) {
      chatPending = true;
    } else if (chatParamCheck.data && (!chatParamCheck.data.workspace_id || chatParamCheck.data.workspace_id === id)) {
      // 会话有效且属于当前工作，只是列表缓存还没带上；直接使用该 chat
      activeChatId = chatParam;
    } else {
      chatParamError = '这条会话不存在或无权访问';
    }
  } else {
    activeWorkspaceChat = workspaceChats.find((item) => item.relation === 'main') || workspaceChats[0] || null;
    activeChatId = activeWorkspaceChat?.chat_id || ws?.conversation_id || '';
  }
  const openChat = (chatId: string) => {
    const params = new URLSearchParams(search);
    params.set('chat', chatId);
    params.delete('send');
    setSearch(params, { replace: true });
    if (typeof window !== 'undefined' && window.innerWidth < 1100) setSidebarOpen(false);
  };
  const openOtherThread = (item: TaskThreadItem) => {
    const chatId = item.chat_id || item.conversation_id || item.id;
    if (item.workspace_id && item.workspace_id === id) {
      openChat(chatId);
      return;
    }
    if (item.workspace_id) {
      navigate(`/tasks/${encodeURIComponent(item.workspace_id)}?chat=${encodeURIComponent(chatId)}`);
    } else {
      navigate(`/tasks/${encodeURIComponent(chatId)}`);
    }
    if (typeof window !== 'undefined' && window.innerWidth < 1100) setSidebarOpen(false);
  };
  const memberSpecOf = (member: { kind?: string; bot_id?: string; name: string; harness?: string; workdir?: string; permission?: string; prompt?: string; model?: string }) => {
    if (member.kind === 'model' && member.model) return { model: member.model, name: member.name, prompt: member.prompt || '' };
    if (member.bot_id) return { bot_id: member.bot_id };
    if (member.kind === 'cli' && member.harness) return { harness: member.harness, name: member.name, workdir: member.workdir || '', permission: member.permission === 'workspace' ? 'workspace' : 'read-only', prompt: member.prompt || '' };
    return { kind: member.kind || 'mcp', name: member.name };
  };
  const handleNewChat = async () => {
    if (createWsChat.isPending || createPlainChat.isPending) return;
    const focusInput = () => {
      window.setTimeout(() => {
        document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')?.focus();
      }, 300);
    };
    try {
      const threadChatId = (item: TaskThreadItem) => String(item.chat_id || item.conversation_id || item.id || '');
      const threadItems = threadsQuery.data?.items ?? [];
      // 防刷：当前会话本身就是没说过话的空会话 → 不新建、不切走，只聚焦输入框
      const activeThread = activeChatId ? threadItems.find((item) => threadChatId(item) === activeChatId) : null;
      const activeIsEmpty = Boolean(
        (activeWorkspaceChat && isEmptyDraftChat(activeWorkspaceChat))
        || (activeThread && isEmptyDraftChat(activeThread)),
      );
      if (activeChatId && activeIsEmpty) {
        document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')?.focus();
        return;
      }
      // 列表里已有别的空会话 → 直接切过去，不再堆第二个「新会话」
      const seen = new Set<string>();
      let emptyChatId = '';
      let emptyThread: TaskThreadItem | null = null;
      for (const item of workspaceChats) {
        seen.add(item.chat_id);
        if (item.chat_id !== activeChatId && isEmptyDraftChat(item)) {
          emptyChatId = item.chat_id;
          break;
        }
      }
      if (!emptyChatId) {
        for (const item of threadItems) {
          const cid = threadChatId(item);
          if (!cid || cid === activeChatId || seen.has(cid)) continue;
          if (isEmptyDraftChat(item)) {
            emptyChatId = cid;
            emptyThread = item;
            break;
          }
        }
      }
      if (emptyChatId) {
        if (emptyThread && emptyThread.workspace_id && emptyThread.workspace_id !== id) {
          navigate(`/tasks/${encodeURIComponent(emptyThread.workspace_id)}?chat=${encodeURIComponent(emptyChatId)}`);
          focusInput();
        } else {
          openChat(emptyChatId);
          focusInput();
        }
        return;
      }
      let members: Array<Record<string, unknown>> = [];
      if (activeChatId) {
        try {
          const current = await api.get<{ members: Array<{ kind?: string; bot_id?: string; name: string; harness?: string; workdir?: string; permission?: string; prompt?: string; model?: string }> }>(`/api/v1/chat/conversations/${encodeURIComponent(activeChatId)}`);
          members = (current.members || []).map((member) => memberSpecOf(member) as unknown as Record<string, unknown>);
        } catch {
          members = [];
        }
      }
      // 纯会话（thread_kind=chat）：新建会话仍是纯会话（不挂到当前工作当分支），建完直接进新会话页
      if (ws?.thread_kind === 'chat') {
        const created = await createPlainChat.mutateAsync({
          mode: members.length > 1 ? 'group' : 'single',
          title: '新会话',
          chat_mode: 'craft',
          ...(members.length ? { members: members as never } : {}),
        });
        navigate(`/tasks/${encodeURIComponent(created.id)}`);
        window.setTimeout(() => {
          document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')?.focus();
        }, 300);
        return;
      }
      // 标题必须落在后端 DEFAULT_TITLES 里（「新会话」），首句话发出后才会自动改名
      const created = await createWsChat.mutateAsync({
        relation: 'branch',
        title: '新会话',
        parent_chat_id: '',
        ...(members.length ? { members: members as never } : {}),
      });
      openChat(created.chat_id || created.id);
      window.setTimeout(() => {
        document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')?.focus();
      }, 300);
    } catch (err) {
      toast.push(messageOf(err, '新建会话失败'), 'error', '新建失败');
    }
  };
  const spawnBranchChat = async () => {
    try {
      let members: Array<Record<string, unknown>> = [];
      if (activeChatId) {
        const current = await api.get<{ members: Array<{ kind?: string; bot_id?: string; name: string; harness?: string; workdir?: string; permission?: string; prompt?: string; model?: string }> }>(`/api/v1/chat/conversations/${encodeURIComponent(activeChatId)}`);
        members = (current.members || []).map((member) => memberSpecOf(member) as unknown as Record<string, unknown>);
      }
      const created = await createWsChat.mutateAsync({
        relation: 'branch',
        title: `${ws?.title || '工作'} · 分支`,
        parent_chat_id: activeWorkspaceChat?.relation === 'main' ? activeWorkspaceChat.chat_id : '',
        members: members as never,
      });
      toast.push('已派生并行分支会话，主会话不被打断。', 'ok', '已派生');
      openChat(created.chat_id || created.id);
    } catch (err) {
      toast.push(messageOf(err, '派生分支失败'), 'error', '派生失败');
    }
  };
  const forkCurrentChat = async () => {
    if (!activeChatId) return;
    try {
      const created = await forkChat.mutateAsync(activeChatId);
      toast.push('已分叉当前会话，历史记录已复制到新分支。', 'ok', '已分叉');
      openChat(created.id);
    } catch (err) {
      toast.push(messageOf(err, '分叉失败'), 'error', '分叉失败');
    }
  };
  const directChatWith = async (member: { kind?: string; bot_id?: string; name: string; harness?: string; workdir?: string; permission?: string; prompt?: string; model?: string }) => {
    try {
      const created = await createWsChat.mutateAsync({
        relation: 'agent_direct',
        title: `与 ${member.name} 单独聊`,
        parent_chat_id: activeWorkspaceChat?.chat_id || '',
        members: [memberSpecOf(member) as never],
      });
      toast.push(`已开出与 ${member.name} 的单独会话。`, 'ok', '单独聊');
      openChat(created.chat_id || created.id);
    } catch (err) {
      toast.push(messageOf(err, '单独聊会话创建失败'), 'error', '创建失败');
    }
  };

  const submitAssignment = async (event: FormEvent) => {
    event.preventDefault();
    if (!asgDraft.title.trim() || !asgDraft.assignee_id) return;
    try {
      await createAssignment.mutateAsync({
        title: asgDraft.title.trim(),
        assignee_id: asgDraft.assignee_id,
        requirement: asgDraft.requirement.trim(),
        due_at: asgDraft.due_at,
      });
      setAsgDraft({ title: '', assignee_id: '', requirement: '', due_at: '' });
      setAsgOpen(false);
      toast.push('分工项已派出', 'ok', '已派一项');
    } catch (err) {
      toast.push(messageOf(err, '派不出去'), 'error', '派不出去');
    }
  };

  const submitHandoff = async (event: FormEvent) => {
    event.preventDefault();
    if (!hofDraft.versionId || !hofDraft.to_person) return;
    try {
      await createHandoff.mutateAsync({
        workspace_id: id,
        to_person: hofDraft.to_person,
        artifact_version_id: hofDraft.versionId,
        assignment_id: hofDraft.assignmentId || undefined,
        note: hofDraft.note.trim(),
      });
      setHofDraft({ artifactId: '', versionId: '', to_person: '', note: '', assignmentId: '' });
      setHofOpen(false);
      if (search.has('assignment')) {
        const params = new URLSearchParams(search);
        params.delete('assignment');
        setSearch(params, { replace: true });
      }
      toast.push(hofDraft.assignmentId ? '结果已交出，分工变成「已提交」，等对方确认' : '交接单已发出，等对方接收', 'ok', '已发起交接');
    } catch (err) {
      toast.push(messageOf(err, '交不出去'), 'error', '交不出去');
    }
  };

  if (workspace.isLoading) {
    return (
      <div className="wsx">
        <div className="wsx-state">
          <Loading label="正在读取工作" />
        </div>
      </div>
    );
  }

  if (workspace.isError || !ws) {
    return (
      <div className="wsx">
        <div className="wsx-state">
          <ErrorState error={workspace.error} retry={() => void workspace.refetch()} />
        </div>
      </div>
    );
  }

  const artifacts = ws.artifacts;
  const activeArtifactId = artifacts.some((item) => item.id === selectedArtifactId)
    ? selectedArtifactId
    : artifacts[0]?.id ?? null;
  const selectedArtifact = artifacts.find((item) => item.id === activeArtifactId) ?? null;

  const activeDelivery: Workspace['deliveries'][number] | null = selectedArtifact
    ? (ws.deliveries.find((delivery) => !delivery.revoked_at && delivery.artifact_manifest?.some((item) => item.artifact_id === selectedArtifact.id))
      ?? [...ws.deliveries].find((delivery) => !delivery.revoked_at)
      ?? null)
    : null;
  const verifierName = selectedArtifact
    ? collab.data?.verifications.find((v) => v.manifest.some((item) => item.artifact_id === selectedArtifact.id))?.verifier_agent_name
    : undefined;
  const liveDeliveries = ws.deliveries.filter((delivery) => !delivery.revoked_at);
  const latestDelivery = liveDeliveries[liveDeliveries.length - 1] ?? null;
  const acceptParam = search.get('result') || '';
  const acceptDelivery = liveDeliveries.find((delivery) => delivery.result_id === acceptParam) ?? latestDelivery;
  const latestDecision = latestDelivery?.decision ?? null;

  const acceptance = ws.acceptance_summary;
  const businessAccepted = acceptance ? acceptance.business.status === 'accepted' : latestDecision?.decision === 'accepted';
  const businessRejected = acceptance ? acceptance.business.status === 'rejected' : latestDecision?.decision === 'rejected';
  const verificationPassed = acceptance ? acceptance.verification.is_passed : false;
  const verificationStale = acceptance ? acceptance.verification.stale : false;
  const agentOpenSteps = steps.filter((step) => step.kind === 'compose' && !step.run_id && step.status !== 'done');
  const dispatchableStep = (ws.status !== 'submitted' ? agentOpenSteps[0] : null) ?? null;
  const effectiveDispatchTargetId = agentOpenSteps.some((step) => step.id === dispatchTargetId)
    ? dispatchTargetId
    : (dispatchableStep?.id ?? '');

  const honestBadgesRow = (
    <div className="wsx-evidence-summary" data-testid="work-honest-badges">
      <span>业务接收：{businessAccepted ? '验收通过' : businessRejected ? '验收打回' : liveDeliveries.length ? '待验收' : '未交付'}</span>
      <span className="wsx-evidence-sep" aria-hidden="true">·</span>
      <span>独立验证：{verificationPassed ? '通过' : verificationStale ? '已过期' : acceptance?.verification.status === 'fail' || acceptance?.verification.status === 'failed' ? '未通过' : '未验证'}</span>
      {acceptance?.override.active && (
        <>
          <span className="wsx-evidence-sep" aria-hidden="true">·</span>
          <span title={acceptance.override.note}>人工覆盖（不等于验证通过）</span>
        </>
      )}
      <span className="wsx-evidence-sep" aria-hidden="true">·</span>
      <span>执行证据：{acceptance && acceptance.execution.non_cancelled_runs_count > 0 ? `真实运行 ${acceptance.execution.non_cancelled_runs_count} 次` : acceptance?.execution.has_manual_delivery ? '手工提交（无运行记录）' : '未运行'}</span>
      <span className="wsx-evidence-sep" aria-hidden="true">·</span>
      <span>范围：{visibilityLabel[ws.visibility] ?? ws.visibility}</span>
    </div>
  );

  const eventCount = events.data?.items.length ?? 0;
  const verifications = collab.data?.verifications ?? [];
  const verificationOf = (artifact: WorkspaceArtifact) =>
    verifications.find((item) => item.manifest.some((entry) => entry.artifact_id === artifact.id && entry.version === artifact.version));

  const artifactGroups = artifacts.reduce<Array<{ kind: string; items: WorkspaceArtifact[] }>>((groups, artifact) => {
    const group = groups.find((item) => item.kind === artifact.kind);
    if (group) group.items.push(artifact);
    else groups.push({ kind: artifact.kind, items: [artifact] });
    return groups;
  }, []);

  // 文件预览卡：正文明亮展示，SHA256 收进折叠块；交付与验收 / 详情与来源 两个页签共用
  const drawerPreviewCard = drawerPreview ? (
    <div className="wsx-drawer-preview" data-testid="delivery-file-preview">
      <div className="wsx-dialog-head">
        <strong>{drawerPreview.name}</strong>
        <button type="button" className="wsx-link" data-testid="drawer-preview-close" onClick={() => setDrawerPreview(null)}>关闭</button>
      </div>
      <div className="wsx-drawer-file-meta" data-testid="drawer-preview-meta">
        {(() => {
          const hit = artifacts.find((item) => item.name === drawerPreview.name) || null;
          const sizeVal = Number(drawerPreview.size || hit?.size || 0);
          return sizeVal ? <span>{`${Math.max(1, Math.round(sizeVal / 1024))} KB`}</span> : null;
        })()}
        {drawerPreview.href && <a className="wsx-link" href={`${drawerPreview.href}?download=1`}>下载原文件</a>}
      </div>
      {(() => {
        const hit = artifacts.find((item) => item.name === drawerPreview.name) || null;
        const shaVal = String(drawerPreview.sha256 || hit?.sha256 || '');
        return (
          <details className="wsx-drawer-sha" data-testid="drawer-preview-sha-fold">
            <summary>SHA256 校验值</summary>
            <code className="mono wsx-drawer-sha-value" data-testid="drawer-preview-sha">{shaVal || 'SHA256 未登记'}</code>
          </details>
        );
      })()}
      {/\.(md|markdown)$/i.test(drawerPreview.name) ? (
        <div className="wsx-drawer-md" data-testid="delivery-file-preview-body">
          <Markdown text={drawerPreview.text} />
        </div>
      ) : (
        <pre className="wsx-event-payload wsx-drawer-preview-body" data-testid="delivery-file-preview-body">{drawerPreview.text}</pre>
      )}
    </div>
  ) : null;

  const headActions = (
    <div className="wsx-head-actions wsx-head-actions--inline">
      <button
        type="button"
        className={`wsx-icon-btn${detailOpen ? ' is-on' : ''}`}
        data-testid="work-detail-toggle"
        aria-label="详情"
        title="详情"
        aria-expanded={detailOpen}
        onClick={() => setDetailOpen((prev) => !prev)}
      >
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="3.5" width="15" height="13" rx="2" /><path d="M12.5 3.5v13" />
        </svg>
        <span className="sr-only">详情</span>
      </button>
      <details className="wsx-more">
        <summary aria-label="更多操作" title="更多操作">···</summary>
        <div className="wsx-more-menu">
          <button
            type="button"
            className="wsx-more-item"
            disabled={updateWorkspace.isPending || ws.status === 'submitted' || ws.status === 'closed'}
            onClick={() => void act(
              () => updateWorkspace.mutateAsync({ status: ws.status === 'paused' ? 'active' : 'paused' }),
              ws.status === 'paused' ? '工作已恢复' : '工作已暂停',
              ws.status === 'paused' ? '状态回到进行中' : '产物与记录保留，可随时恢复',
            )}
          >
            {ws.status === 'paused' ? '恢复工作' : '暂停工作'}
          </button>
          <button type="button" className="wsx-more-item" data-testid="work-more-attach" onClick={() => setAttachInputOpen(true)}>挂资料</button>
          <button type="button" className="wsx-more-item" data-testid="work-more-fork" onClick={() => void forkCurrentChat()}>分叉当前会话</button>
          <button type="button" className="wsx-more-item" data-testid="work-more-branch" onClick={() => void spawnBranchChat()}>并行派生新会话</button>
        </div>
      </details>
    </div>
  );
  const sidebarOpenBtn = (
    <button
      type="button"
      className="wsx-session-open"
      data-testid="sessions-toggle-open"
      aria-label="展开会话列表"
      title="展开会话列表"
      onClick={() => setSidebarOpen(true)}
    >
      ☰
    </button>
  );

  return (
    <div
      className={`wsx wsx--wb${sidebarOpen ? ' wsx--sessions-open' : ' is-sessions-collapsed'}${detailOpen ? ' wsx--drawer' : ''}`}
      data-testid="work-surface"
      data-pane={pane}
    >
      <SessionRail
        open={sidebarOpen}
        onToggle={() => setSidebarOpen((prev) => !prev)}
        activeChatId={activeChatId}
        onNewChat={() => void handleNewChat()}
        creating={createWsChat.isPending || createPlainChat.isPending}
        workspaceChats={ws?.thread_kind === 'chat' ? [] : workspaceChats}
        workspaceTitle={ws?.title || ''}
        threads={threadsQuery.data?.items ?? []}
        onOpenChat={openChat}
        onOpenThread={openOtherThread}
      />

      {/* 中：会话现场 */}
      <section className="wsx-main" aria-label="工作面">
        {activeChatId && !chatParamError && !chatPending ? (
        <div className="wsx-chat-stage">
          <div className="chat-page is-task-thread is-embedded" data-testid="work-unified-chat">
            <section className="chat-main">
              <ChatThread
                id={activeChatId}
                embedded
                headerLead={sidebarOpen ? undefined : sidebarOpenBtn}
                headerExtra={headActions}
                onDirectChat={(member) => void directChatWith(member)}
                onOpenProcess={openDrawerProcess}
                onOpenFilePreview={openDrawerFile}
              />
            </section>
          </div>
        </div>
        ) : (
        <div className="wsx-chat-stage">
          <header className="wsx-mini-head">
            <div className="wsx-title-row">
              {!sidebarOpen && sidebarOpenBtn}
              <h1 className="wsx-title">{ws.title}</h1>
            </div>
            {headActions}
          </header>
          <div className="wsx-body">
            {chatParamError ? (
              <div className="wsx-block" data-testid="work-chat-denied" style={{ padding: '18px 16px' }}>
                <b>{chatParamError}</b>
                <div className="wsx-sub" style={{ marginTop: 6 }}>它可能是别人的单独会话，或者已被删除。</div>
                <div style={{ marginTop: 10 }}>
                  <Link className="wsx-btn wsx-btn--sm" to={`/tasks/${encodeURIComponent(id)}`} replace>返回主讨论</Link>
                </div>
              </div>
            ) : chatPending ? (
              <div className="wsx-block" data-testid="work-chat-loading" style={{ padding: '18px 16px' }}>
                <span className="wsx-sub">正在打开会话…</span>
              </div>
            ) : (
              <ObBlock title="工作对话"><ObEmpty>工作会话尚未就绪，系统会在下次同步时自动补齐。</ObEmpty></ObBlock>
            )}
          </div>
        </div>
        )}
      </section>

      {/* 右：并排详情抽屉（默认关闭；打开时与主对话区并排挤压，不覆盖文字） */}
      {detailOpen && (
      <aside className="wsx-side" data-testid="wsx-drawer" aria-label="详情">
        <div className="wsx-side-head">
          <div className="wsx-side-tabs" data-testid="work-drawer-tabs">
            <button type="button" className={`wsx-side-tab${drawerTab === 'delivery' ? ' is-on' : ''}`} data-drawer-tab="delivery" onClick={() => setDrawerTab('delivery')}>交付与验收</button>
            <button type="button" className={`wsx-side-tab${drawerTab === 'info' ? ' is-on' : ''}`} data-drawer-tab="info" onClick={() => { setDrawerTab('info'); if (sideSection === 'deliveries') setSideSection('overview'); }}>详情与来源</button>
            <button type="button" className={`wsx-side-tab${drawerTab === 'members' ? ' is-on' : ''}`} data-drawer-tab="members" onClick={() => setDrawerTab('members')}>成员与过程</button>
          </div>
          <button type="button" className="wsx-side-close" data-testid="drawer-close" aria-label="关闭详情" onClick={() => setDetailOpen(false)}>×</button>
        </div>
        <div className="wsx-side-scroll">
        {drawerTab === 'members' && (
          <div className="wsx-drawer-members">
            {activeChatId ? (
              <ChatAssistantPanel
                conversationId={activeChatId}
                processMessage={drawerProcess}
                onDirectChat={(member) => { setDetailOpen(false); void directChatWith(member); }}
              />
            ) : <div className="wsx-sub">还没有会话。</div>}
          </div>
        )}
        {drawerTab === 'info' && (sideSection === 'overview' || sideSection === 'work') && (
        <div className="wsx-drawer-info">
          <section className="wsx-drawer-sec">
            <div className="wsx-drawer-sec-title">会话与权限</div>
            <div className="wsx-props" data-testid="work-properties">
              <div className="wsx-prop">
                <span className="wsx-prop-key">可见范围</span>
                {ws.is_owner ? (
                  <select
                    aria-label="可见范围"
                    className="wsx-prop-select"
                    data-testid="work-visibility-select"
                    value={ws.visibility}
                    disabled={updateWorkspace.isPending}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (next === ws.visibility) return;
                      void act(
                        () => updateWorkspace.mutateAsync({ visibility: next }),
                        '共享范围已更新',
                        `这件工作现在「${visibilityLabel[next] ?? next}」，工作里的交付同步生效`,
                      );
                    }}
                  >
                    <option value="private">仅自己</option>
                    <option value="team">团队共享</option>
                    <option value="company">公司共享</option>
                  </select>
                ) : (
                  <span className="wsx-prop-val">{visibilityLabel[ws.visibility] ?? ws.visibility}</span>
                )}
              </div>
              <div className="wsx-prop wsx-prop--block">
                <span className="wsx-prop-key">目标</span>
                <p className="wsx-goal-text">{ws.goal ? plainText(ws.goal) : '还没有填写目标'}</p>
              </div>
            </div>
          </section>
          <section className="wsx-drawer-sec">
            <div className="wsx-drawer-sec-title">产物文件</div>
            {drawerPreviewCard ?? (
              <div className="wsx-sub">点交付卡上的文件名，或下面任一产物，可在这里查看正文与哈希。</div>
            )}
            {(() => {
              // 合并列表：工作登记产物 + 当前正在预览的交付文件（去重）。
              // 这样「上面预览着文件、下面却说还没有产物文件」的自相矛盾不会再出现。
              const rows = artifacts.map((artifact) => ({
                key: `art-${artifact.id}`,
                testid: `drawer-file-${artifact.id}`,
                name: artifact.name,
                // 行里只留版本号；哈希收进 title 与预览区的折叠块
                meta: `v${artifact.version}`,
                hint: artifact.sha256 ? `SHA256 ${artifact.sha256}` : '',
                open: () => setDrawerPreview({ name: artifact.name, text: String(artifact.content || '正文暂未内嵌'), href: '', sha256: artifact.sha256, size: artifact.size }),
              }));
              if (drawerPreview && !artifacts.some((item) => item.name === drawerPreview.name)) {
                const previewed = drawerPreview;
                rows.unshift({
                  key: `deliv-${previewed.name}`,
                  testid: 'drawer-file-deliv-current',
                  name: previewed.name,
                  meta: '交付文件',
                  hint: previewed.sha256 ? `SHA256 ${previewed.sha256}` : '',
                  open: () => setDrawerPreview(previewed),
                });
              }
              return (
                <>
                  <ul className="wsx-file-list" data-testid="drawer-file-list">
                    {rows.map((row) => (
                      <li key={row.key}>
                        <button type="button" className="wsx-file-row" data-testid={row.testid} title={row.hint || row.name} onClick={row.open}>
                          <span className="wsx-file-name">{row.name}</span>
                          <span className="wsx-file-meta">{row.meta}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {rows.length === 0 && !drawerPreview && <div className="wsx-sub">还没有产物文件。</div>}
                </>
              );
            })()}
            {(ws.inputs ?? []).length > 0 && (
              <ul className="wsx-kv-list wsx-drawer-inputs">
                {(ws.inputs ?? []).map((input) => (
                  <li className="wsx-kv-row" key={input.id}>
                    <span className="wsx-kv-key">{input.name}<span className="wsx-input-meta">{INPUT_KIND[input.kind] ?? input.kind}</span></span>
                    <span className="wsx-kv-val mono">{input.has_content ? `${input.chars} 字符` : (input.detail || input.ref || '无正文')}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <div className="wsx-drawer-links">
            <span>更多：</span>
            <button type="button" onClick={() => { setDrawerTab('delivery'); setDrawerProcess(null); }}>交付与验收</button>
            <button type="button" onClick={() => { setDrawerTab('info'); setSideSection('plan'); }}>计划与执行</button>
            <button type="button" onClick={() => { setDrawerTab('info'); setSideSection('inputs'); }}>资料与规范</button>
          </div>
        </div>
        )}

          {drawerTab === 'info' && sideSection === 'inputs' && (
            <div className="wsx-panes">
              <div><button type="button" className="wsx-drawer-back" onClick={() => setSideSection('overview')}>← 返回详情与来源</button></div>
              <ObBlock
                title="绑定能力包"
                note={ws.context?.capability ? `${ws.context.capability.key}@${ws.context.capability.version}` : '未绑定'}
              >
                {!ws.context?.capability ? (
                  <ObEmpty>当前工作未绑定能力包。</ObEmpty>
                ) : (
                  <>
                    <div className="wsx-sub">{ws.context.capability.name} · {ws.context.capability.description || '已绑定'}</div>
                    <details className="wsx-cap-detail" style={{ marginTop: 8 }}>
                      <summary>查看真实工作规范正文（instructions / checklist / SKILL）</summary>
                      {contextPreview.isLoading && <div className="wsx-sub">正在读取能力正文…</div>}
                      {contextPreview.data?.capability ? (
                        <div style={{ marginTop: 8 }}>
                          {contextPreview.data.capability.instructions && (
                            <pre className="wsx-event-payload" style={{ whiteSpace: 'pre-wrap' }}>{contextPreview.data.capability.instructions}</pre>
                          )}
                          {contextPreview.data.capability.checklist && (
                            <pre className="wsx-event-payload" style={{ whiteSpace: 'pre-wrap' }}>{contextPreview.data.capability.checklist}</pre>
                          )}
                          {contextPreview.data.capability.skill_excerpt && (
                            <pre className="wsx-event-payload" style={{ whiteSpace: 'pre-wrap' }}>{contextPreview.data.capability.skill_excerpt}</pre>
                          )}
                        </div>
                      ) : (
                        !contextPreview.isLoading && <div className="wsx-sub">{contextPreview.data?.capability?.error || '暂未读取到能力正文'}</div>
                      )}
                    </details>
                  </>
                )}
              </ObBlock>
              <ObBlock title="输入材料" note={`${(ws.inputs ?? []).length} 项`}>
                {(ws.inputs ?? []).length === 0 ? (
                  <ObEmpty>还没有输入。</ObEmpty>
                ) : (
                  <ul className="wsx-kv-list">
                    {(ws.inputs ?? []).map((input) => (
                      <li className="wsx-kv-row" key={input.id}>
                        <span className="wsx-kv-key">
                          <span className="wsx-input-name">{input.name}</span>
                          <span className="wsx-input-meta">{INPUT_KIND[input.kind] ?? input.kind}</span>
                        </span>
                        <span className="wsx-kv-val mono">{input.has_content ? `${input.chars} 字符` : (input.detail || input.ref || '无正文')}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div style={{ marginTop: 12, display: 'grid', gap: 8 }}>
                  <input className="wsx-input" placeholder="补充材料名称（可选）" value={inputName} onChange={(event) => setInputName(event.target.value)} />
                  <textarea className="wsx-textarea" rows={3} placeholder="粘贴说明、客户记录或参考资料正文…" value={inputContent} onChange={(event) => setInputContent(event.target.value)} />
                  <div>
                    <button type="button" className="wsx-btn wsx-btn--sm" disabled={!inputContent.trim()} onClick={() => void addInputNote()}>添加输入材料</button>
                  </div>
                </div>
              </ObBlock>
              <ObBlock title="模型实际看到的上下文" note="真实装配预览，不含记忆原文" action={<Link className="wsx-btn wsx-btn--sm" to="/data/knowledge">知识库 →</Link>}>
                <div data-testid="context-preview-card" style={{ display: 'grid', gap: 8 }}>
                  <div className="wsx-run-facts" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <ObPill tone={contextPreview.data?.capability?.has_content ? 'ok' : 'muted'}>
                      能力正文：{contextPreview.data?.capability?.has_content ? '已真实注入' : '无正文'}
                    </ObPill>
                    <ObPill tone={(contextPreview.data?.knowledge.length ?? 0) > 0 ? 'ok' : 'muted'}>
                      知识库：{contextPreview.data?.knowledge.length ?? 0} 条
                    </ObPill>
                    <ObPill tone={(contextPreview.data?.experiences.length ?? 0) > 0 ? 'ok' : 'muted'}>
                      历史经验：{contextPreview.data?.experiences.length ?? 0} 条
                    </ObPill>
                    <ObPill tone={contextPreview.data?.memory.injected ? 'warn' : 'ok'}>
                      个人记忆：{contextPreview.data?.memory.injected ? `注入 ${contextPreview.data.memory.count} 条` : '未注入'}
                    </ObPill>
                    <ObPill tone={(contextPreview.data?.recent_runs.length ?? 0) > 0 ? 'ok' : 'muted'}>
                      最近执行记录：{contextPreview.data?.recent_runs.length ?? 0} 条
                    </ObPill>
                    <span data-testid="ctx-business-badge">
                      <ObPill tone={(contextPreview.data?.business?.length ?? 0) > 0 ? 'ok' : 'muted'}>
                        客户与合同：{contextPreview.data?.business?.length ?? 0} 条
                      </ObPill>
                    </span>
                  </div>
                  <div className="wsx-sub">{contextPreview.data?.memory.reason ?? '正在计算上下文…'}</div>
                  {contextPreview.data?.capability?.instructions && (
                    <div className="wsx-sub">工作规范摘要：{contextPreview.data.capability.instructions.slice(0, 160)}…</div>
                  )}
                  {(contextPreview.data?.knowledge.length ?? 0) > 0 && (
                    <ul className="wsx-kv-list">
                      {contextPreview.data!.knowledge.map((doc) => (
                        <li key={doc.doc_id} className="wsx-kv-row">
                          <span className="wsx-kv-key">{doc.title}</span>
                          <span className="wsx-kv-val">{doc.snippet.slice(0, 60)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {(contextPreview.data?.business?.length ?? 0) > 0 && (
                    <ul className="wsx-kv-list" data-testid="ctx-business-list">
                      {contextPreview.data!.business!.map((biz) => (
                        <li key={`${biz.kind}-${biz.id}`} className="wsx-kv-row">
                          <span className="wsx-kv-key">{biz.title || biz.id}</span>
                          <span className="wsx-kv-val" style={{ whiteSpace: 'normal', textAlign: 'right', maxWidth: '72%' }}>{biz.text.slice(0, 180)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </ObBlock>
              <details data-testid="work-notes-fold">
                <summary className="wsx-sub" style={{ cursor: 'pointer' }}>工作批注（{ws.messages.length} 条 · 仅团队备注，不进入对话模型历史）</summary>
                <ObBlock title="工作批注" note={`${ws.messages.length} 条`}>
                  {ws.messages.length > 0 && (
                    <ul className="wsx-kv-list" style={{ marginBottom: 12 }}>
                      {ws.messages.map((message) => (
                        <li key={message.id} className="wsx-kv-row">
                          <span className="wsx-kv-key">{message.content}</span>
                          <span className="wsx-kv-val">{message.kind === 'decision' ? '结论' : message.kind === 'handoff' ? '交接' : '批注'} · {relativeTime(message.created_at)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <form onSubmit={(event) => void send(event)}>
                    <div className="wsx-field">
                      <textarea className="wsx-textarea" rows={2} value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="写一条团队批注（不会作为对话气泡发给模型）…" />
                    </div>
                    <button type="submit" className="wsx-btn wsx-btn--sm" disabled={addMessage.isPending || !draft.trim()}>保存批注</button>
                  </form>
                </ObBlock>
              </details>
            </div>
          )}

          {drawerTab === 'delivery' && (
            <div className="wsx-panes" data-testid="drawer-delivery-pane">
              {drawerPreviewCard && (
                <div className="wsx-drawer-sec" data-testid="drawer-delivery-preview">
                  <div className="wsx-drawer-sec-title">文件预览</div>
                  {drawerPreviewCard}
                </div>
              )}
              <div className="wsx-side-evidence" data-testid="evidence-panel">
                <div className="wsx-props-head">证据</div>
                {!selectedArtifact ? (
                  <ObEmpty>还没有产物。</ObEmpty>
                ) : (
                  <EvidencePanel
                    workspaceId={id}
                    artifact={selectedArtifact}
                    delivery={latestDelivery ?? activeDelivery}
                    verifierName={verifierName}
                    events={timelineItems}
                  />
                )}
              </div>
              {honestBadgesRow}
              <div className="wsx-panes">
                            <ObBlock
                              title="产物"
                              note={`${artifacts.length} 项`}
                              action={<button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setRegisterOpen(true)}>登记产物</button>}
                            >
                              {artifacts.length === 0 ? (
                                <div className="wsx-artifact-empty" data-testid="artifact-empty">
                                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
                                    <path d="M14 3v5h5" />
                                  </svg>
                                  <b>还没有产物</b>
                                  <p>手工登记的产物会直接入库，记为 v1。</p>
                                  <p>本地 Agent 回传的产物走执行导入，不从这里写。</p>
                                  <div className="wsx-artifact-empty-actions">
                                    <button type="button" className="wsx-btn wsx-btn--primary" onClick={() => setRegisterOpen(true)}>登记产物</button>
                                    <button type="button" className="wsx-btn" onClick={() => patchPane('plan')}>去计划派发</button>
                                  </div>
                                </div>
                              ) : (
                                <div className="wsx-table-scroll">
                                <ObTable head={['产物', '版本', '谁交的', '产物验证', '更新']}>
                                  {artifactGroups.map((group) => (
                                    <Fragment key={group.kind}>
                                      <tr className="wsx-artifact-group">
                                        <td colSpan={5}>
                                          {ARTIFACT_KIND_LABEL[group.kind] ?? group.kind}
                                          <span className="wsx-artifact-group-count">{group.items.length}</span>
                                        </td>
                                      </tr>
                                      {group.items.map((artifact) => {
                                        const verification = verificationOf(artifact);
                                        return (
                                          <tr
                                            key={artifact.id}
                                            data-testid="artifact-row"
                                            className={`wsx-artifact-row${artifact.id === activeArtifactId ? ' is-on' : ''}`}
                                            onClick={() => setSelectedArtifactId(artifact.id)}
                                          >
                                            <td>
                                              <span className="wsx-artifact-name">{artifact.name}</span>
                                              <span className="wsx-artifact-kind">{artifact.sha256 ? '已记录指纹' : '—'}</span>
                                            </td>
                                            <td className="mono">v{artifact.version}</td>
                                            <td>{contributorOf(artifact, session.data?.identity.name)}</td>
                                            <td>
                                              {!verification ? (
                                                <ObPill tone="muted">未验</ObPill>
                                              ) : verification.stale ? (
                                                <ObPill tone="warn">已过期</ObPill>
                                              ) : verification.verdict === 'pass' ? (
                                                <ObPill tone="ok">通过</ObPill>
                                              ) : verification.verdict === 'fail' ? (
                                                <ObPill tone="danger">未通过</ObPill>
                                              ) : (
                                                <ObPill tone="warn">结论不明</ObPill>
                                              )}
                                            </td>
                                            <td className="wsx-table-time">{relativeTime(artifact.updated_at)}</td>
                                          </tr>
                                        );
                                      })}
                                    </Fragment>
                                  ))}
                                </ObTable>
                                </div>
                              )}
                            </ObBlock>
                          </div>
              <ObBlock title="交付记录" note={`${ws.deliveries.length} 条`}>
                              {ws.deliveries.length === 0 ? (
                                <ObEmpty>还没有提交。</ObEmpty>
                              ) : (
                                <ul className="wsx-kv-list">
                                  {[...ws.deliveries].reverse().map((delivery, index) => {
                                    const dc = delivery.decision?.decision;
                                    const tone = delivery.revoked_at ? 'muted' : dc === 'accepted' ? 'ok' : dc === 'rejected' ? 'danger' : 'warn';
                                    const label = delivery.revoked_at ? '已撤销' : dc === 'accepted' ? '验收通过' : dc === 'rejected' ? '被打回' : '待验收';
                                    return (
                                      <li className="wsx-kv-row" key={delivery.id}>
                                        <Link className="wsx-kv-key" to={`/tasks/${encodeURIComponent(id)}?tab=deliveries&result=${encodeURIComponent(delivery.result_id)}`}>第 {[...ws.deliveries].length - index} 件</Link>
                                        <span className="wsx-kv-val">
                                          <ObPill tone={tone}>{label}</ObPill>
                                          {delivery.decision?.decided_by && <span>{delivery.decision.decided_by}</span>}
                                          <span>{visibilityLabel[delivery.visibility] ?? delivery.visibility} · {relativeTime(delivery.created_at)}</span>
                                        </span>
                                      </li>
                                    );
                                  })}
                                </ul>
                              )}
                            </ObBlock>
              <div className="wsx-accept" data-testid="accept-pane">
                            {liveDeliveries.length === 0 ? (
                              <div className="wsx-panes">
                                <ObBlock title="结果与验收" note="还没有提交">
                                  <div className="wsx-accept-empty">还没有提交交付。先在计划里完成产物，再点右上角「提交交付」。</div>
                                </ObBlock>
                              </div>
                            ) : (
                              <>
                                {liveDeliveries.length > 1 && (
                                  <div className="wsx-accept-version">
                                    <span className="wsx-prop-key">交付版本</span>
                                    <select
                                      className="select wsx-select wsx-select--sm"
                                      aria-label="选择交付版本"
                                      value={acceptDelivery?.result_id ?? ''}
                                      onChange={(event) => {
                                        const next = new URLSearchParams(search);
                                        next.set('tab', 'deliveries');
                                        next.set('result', event.target.value);
                                        setSearch(next, { replace: true });
                                      }}
                                    >
                                      {liveDeliveries.map((delivery, index) => (
                                        <option key={delivery.id} value={delivery.result_id}>第 {index + 1} 版</option>
                                      ))}
                                    </select>
                                  </div>
                                )}
                                {acceptDelivery ? (
                                  <DeliveryDetail resultId={acceptDelivery.result_id} embedded />
                                ) : (
                                  <div className="wsx-accept-empty">这份交付还没有结果记录。</div>
                                )}
                              </>
                            )}
                          </div>
            </div>
          )}

          {drawerTab === 'info' && sideSection === 'plan' && (
            <div className="wsx-panes">
              <div><button type="button" className="wsx-drawer-back" onClick={() => setSideSection('overview')}>← 返回详情与来源</button></div>
              <div id="section-plan">
                <div className="wsx-panes">
                              <ObBlock
                                title="计划步骤"
                                note={nextStep
                                  ? <>下一步：{nextStep.title} · {labelOf(STEP_STATUS, nextStep.status).label}</>
                                  : ws.status === 'closed'
                                    ? `已归档：验收已有结论，计划停在第 ${doneCount}/${steps.length} 步，不再推进`
                                    : ws.status === 'submitted'
                                      ? `已提交，等待验收：计划完成 ${doneCount}/${steps.length} 步`
                                      : steps.length > 0 ? '所有步骤已完成' : '还没有计划'}
                                action={ws.status === 'draft' ? (
                                  <button
                                    type="button"
                                    className="wsx-btn wsx-btn--sm"
                                    disabled={prepareWorkspace.isPending}
                                    onClick={() => void act(
                                      () => prepareWorkspace.mutateAsync(),
                                      '上下文已准备好',
                                      '本地 Agent 可按当前上下文读取；之后再改输入或计划需要重新标记',
                                    )}
                                  >
                                    {prepareWorkspace.isPending ? '标记中…' : '标记上下文就绪'}
                                  </button>
                                ) : undefined}
                              >
                                {steps.length === 0 && <ObEmpty>还没有步骤。可在下方门禁派发或在详情中查看计划。</ObEmpty>}
                                <ol className="wsx-steps">
                                  {steps.map((step, index) => {
                                    const status = labelOf(STEP_STATUS, step.status);
                                    const stepRun = step.run_id ? runs.find((run) => run.id === step.run_id) : null;
                                    const canDispatch = !step.run_id && step.status !== 'done' && step.kind !== 'review' && ws.status !== 'submitted';
                                    return (
                                      <li key={step.id} className="wsx-step">
                                        <span className="wsx-step-index">{String(index + 1).padStart(2, '0')}</span>
                                        <span className="wsx-step-body">
                                          <span className="wsx-step-title">{step.title}</span>
                                          <span className="wsx-step-meta">
                                            <ObPill tone={status.tone}>{status.label}</ObPill>
                                            <span>{STEP_KIND[step.kind] ?? step.kind}</span>
                                            {step.capability && <span>{step.capability}</span>}
                                            {step.runtime && <span>{step.runtime}</span>}
                                            {stepRun && <span className="mono">{stepRun.id}</span>}
                                            {stepRun && <span>{elapsed(stepRun.started_at, stepRun.finished_at)}</span>}
                                          </span>
                                          {step.note && <span className="wsx-step-note">{step.note}</span>}
                                        </span>
                                        <span className="wsx-step-actions">
                                          {canDispatch && (
                                            <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setDispatchStepId(step.id)}>派发</button>
                                          )}
                                          {step.kind === 'review' && !step.run_id && step.status !== 'done' && (
                                            <span className="wsx-step-hint">生产完成后交接验证</span>
                                          )}
                                          {stepRun && (
                                            <StepRunActions
                                              run={stepRun}
                                              agents={agents}
                                              handoffTarget={handoffTarget}
                                              onHandoffTarget={setHandoffTarget}
                                              onPause={() => void act(() => pauseRun.mutateAsync({ runId: stepRun.id, note: '工作面手动暂停' }), '已暂停', '运行已标记暂停并保存检查点')}
                                              onResume={() => void act(() => resumeRun.mutateAsync({ runId: stepRun.id, note: '工作面手动恢复' }), '已恢复', '运行回到执行中，可从检查点继续')}
                                              onResend={() => void act(() => resendCommand.mutateAsync(stepRun.command_id), '已重发指令', `指令 ${stepRun.command_id} 重新下发`)}
                                              onHandoff={(toAgentId: string) => void act(
                                                () => handoffRun.mutateAsync({ runId: stepRun.id, to_agent_id: toAgentId, reason: '工作面改派', confirm_user_assent: true }),
                                                '已改派',
                                                '交接已记录，新 Agent 需主动拉取',
                                              )}
                                              busy={pauseRun.isPending || resumeRun.isPending || handoffRun.isPending || resendCommand.isPending}
                                            />
                                          )}
                                        </span>
                                      </li>
                                    );
                                  })}
                                </ol>
                              </ObBlock>
                            </div>
              </div>
              <div id="section-assignments">
                <div className="wsx-panes">
                              <ObBlock
                                title="分工"
                                note={`${assignmentRows.length} 项`}
                                action={(
                                  <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setAsgOpen((open) => !open)}>
                                    {asgOpen ? '收起' : '派一项'}
                                  </button>
                                )}
                              >
                                {asgOpen && (
                                  <form className="wsx-team-form" onSubmit={submitAssignment}>
                                    <input
                                      className="wsx-input"
                                      placeholder="要做什么"
                                      aria-label="分工标题"
                                      value={asgDraft.title}
                                      onChange={(event) => setAsgDraft((prev) => ({ ...prev, title: event.target.value }))}
                                    />
                                    <select
                                      className="wsx-select"
                                      aria-label="派给谁"
                                      value={asgDraft.assignee_id}
                                      onChange={(event) => setAsgDraft((prev) => ({ ...prev, assignee_id: event.target.value }))}
                                    >
                                      <option value="">派给谁</option>
                                      {people.map((person) => (
                                        <option key={person.id} value={person.id}>
                                          {person.name}（{MEMBER_ROLE[person.role] ?? person.role}）
                                        </option>
                                      ))}
                                    </select>
                                    <input
                                      className="wsx-input"
                                      type="date"
                                      aria-label="截止时间"
                                      value={asgDraft.due_at}
                                      onChange={(event) => setAsgDraft((prev) => ({ ...prev, due_at: event.target.value }))}
                                    />
                                    <textarea
                                      className="wsx-textarea wsx-team-wide"
                                      rows={2}
                                      aria-label="要交什么"
                                      placeholder="要交什么（可留空）"
                                      value={asgDraft.requirement}
                                      onChange={(event) => setAsgDraft((prev) => ({ ...prev, requirement: event.target.value }))}
                                    />
                                    <button
                                      type="submit"
                                      className="wsx-btn wsx-btn--primary"
                                      disabled={createAssignment.isPending || !asgDraft.title.trim() || !asgDraft.assignee_id}
                                    >
                                      {createAssignment.isPending ? '派出中…' : '派出去'}
                                    </button>
                                  </form>
                                )}
                                {assignmentRows.length === 0 ? (
                                  <ObEmpty>还没有分工项。点「派一项」把活分给参与人。</ObEmpty>
                                ) : (
                                  <ObTable head={['谁', '做什么', '状态', '截止']}>
                                    {assignmentRows.map((row) => {
                                      const status = labelOf(ASSIGNMENT_STATUS, row.status);
                                      const canAdvance = ['open', 'working'].includes(row.status);
                                      return (
                                        <tr key={row.id} data-testid="assignment-row">
                                          <td>{row.assignee_name}</td>
                                          <td>
                                            <span className="wsx-team-title">{row.title}</span>
                                            {row.requirement && <span className="wsx-team-sub">{row.requirement}</span>}
                                          </td>
                                          <td>
                                            {canAdvance ? (
                                              <select
                                                className="wsx-select wsx-select--sm"
                                                aria-label={`推进 ${row.title}`}
                                                value={row.status}
                                                disabled={updateAssignment.isPending}
                                                onChange={(event) => void act(
                                                  () => updateAssignment.mutateAsync({ assignmentId: row.id, status: event.target.value }),
                                                  '分工项已推进',
                                                  `${row.title} → ${labelOf(ASSIGNMENT_STATUS, event.target.value).label}`,
                                                )}
                                              >
                                                <option value="open">待开始</option>
                                                <option value="working">在做</option>
                                              </select>
                                            ) : (
                                              <ObPill tone={status.tone}>{status.label}</ObPill>
                                            )}
                                          </td>
                                          <td className="wsx-table-time">{row.due_at || '—'}</td>
                                        </tr>
                                      );
                                    })}
                                  </ObTable>
                                )}
                              </ObBlock>
                            </div>
              </div>
              <div id="section-handoffs">
                <div className="wsx-panes">
                              <ObBlock
                                title="交接"
                                note={`${handoffRows.length} 张`}
                                action={(
                                  <button type="button" className="wsx-btn wsx-btn--sm wsx-btn--primary" onClick={() => setHofOpen((open) => !open)}>
                                    {hofOpen ? '收起' : '发起交接'}
                                  </button>
                                )}
                              >
                                {hofOpen && (
                                  <form className="wsx-team-form" onSubmit={submitHandoff} data-testid="handoff-form">
                                    {assignmentRows.some((item) => item.assignee_id === me) && (
                                      <select
                                        className="wsx-select wsx-team-wide"
                                        aria-label="对应分工"
                                        data-testid="handoff-assignment"
                                        value={hofDraft.assignmentId}
                                        onChange={(event) => {
                                          const nextId = event.target.value;
                                          const target = assignmentRows.find((item) => item.id === nextId);
                                          setHofDraft((prev) => ({
                                            ...prev,
                                            assignmentId: nextId,
                                            to_person: prev.to_person || (target && ws.person_id && ws.person_id !== me ? ws.person_id : ''),
                                          }));
                                        }}
                                      >
                                        <option value="">不关联分工（单独交接）</option>
                                        {assignmentRows.filter((item) => item.assignee_id === me).map((item) => (
                                          <option key={item.id} value={item.id} disabled={item.status === 'submitted'}>
                                            {item.title}（{item.status === 'working' ? '在做' : item.status === 'submitted' ? '已提交' : '待开始'}）
                                          </option>
                                        ))}
                                      </select>
                                    )}
                                    {hofDraft.assignmentId && (
                                      <div className="wsx-team-wide wsx-handoff-link-note" data-testid="handoff-assignment-note">
                                        {(() => {
                                          const linked = assignmentRows.find((item) => item.id === hofDraft.assignmentId);
                                          return linked ? `正在为分工「${linked.title}」交结果；发出后分工变成「已提交」，等对方确认。` : '';
                                        })()}
                                      </div>
                                    )}
                                    <select
                                      className="wsx-select"
                                      aria-label="交哪个产物"
                                      value={hofDraft.artifactId}
                                      onChange={(event) => setHofDraft((prev) => ({ ...prev, artifactId: event.target.value, versionId: '' }))}
                                    >
                                      <option value="">交哪个产物</option>
                                      {artifacts.map((artifact) => (
                                        <option key={artifact.id} value={artifact.id}>{artifact.name}</option>
                                      ))}
                                    </select>
                                    <select
                                      className="wsx-select"
                                      aria-label="哪个版本"
                                      value={hofDraft.versionId}
                                      disabled={!hofDraft.artifactId}
                                      onChange={(event) => setHofDraft((prev) => ({ ...prev, versionId: event.target.value }))}
                                    >
                                      <option value="">{artifactVersions.isFetching ? '读取版本…' : '哪个版本'}</option>
                                      {(artifactVersions.data?.versions ?? []).map((version) => (
                                        <option key={version.id} value={version.id}>
                                          v{version.version}{version.sha256 ? ` · ${shortHash(version.sha256)}` : ''}
                                        </option>
                                      ))}
                                    </select>
                                    <select
                                      className="wsx-select"
                                      aria-label="交给谁"
                                      value={hofDraft.to_person}
                                      onChange={(event) => setHofDraft((prev) => ({ ...prev, to_person: event.target.value }))}
                                    >
                                      <option value="">交给谁</option>
                                      {people.filter((person) => person.id !== me).map((person) => (
                                        <option key={person.id} value={person.id}>
                                          {person.name}（{MEMBER_ROLE[person.role] ?? person.role}）
                                        </option>
                                      ))}
                                    </select>
                                    <textarea
                                      className="wsx-textarea wsx-team-wide"
                                      rows={2}
                                      aria-label="交接说明"
                                      placeholder="交接说明（可留空）"
                                      value={hofDraft.note}
                                      onChange={(event) => setHofDraft((prev) => ({ ...prev, note: event.target.value }))}
                                    />
                                    <button
                                      type="submit"
                                      className="wsx-btn wsx-btn--primary"
                                      disabled={createHandoff.isPending || !hofDraft.versionId || !hofDraft.to_person}
                                    >
                                      {createHandoff.isPending ? '发出中…' : '发出去'}
                                    </button>
                                  </form>
                                )}
                                {handoffRows.length === 0 ? (
                                  <ObEmpty>还没有交接单。产物定稿后从「发起交接」交出去。</ObEmpty>
                                ) : (
                                  <ul className="wsx-hof-list">
                                    {handoffRows.map((row) => {
                                      const status = labelOf(HANDOFF_STATUS, row.status);
                                      const mine = Boolean(me) && row.to_person === me;
                                      return (
                                        <li key={row.id} className="wsx-hof" data-testid="handoff-row">
                                          <Link className="wsx-hof-main" to={`/handoffs/${encodeURIComponent(row.id)}`}>
                                            <span className="wsx-hof-route">{row.from_name} → {row.to_name}</span>
                                            <span className="wsx-hof-art">{row.artifact_name} v{row.artifact_version}</span>
                                          </Link>
                                          <span className="wsx-hof-side">
                                            <ObPill tone={status.tone}>{status.label}</ObPill>
                                            <span className="wsx-hof-time">
                                              {row.decided_at
                                                ? `决定 ${row.decided_by_name || row.decided_by} · ${relativeTime(row.decided_at)}`
                                                : `发出 ${relativeTime(row.created_at)}`}
                                            </span>
                                          </span>
                                          {row.status === 'pending' && mine && !hofReject && (
                                            <span className="wsx-hof-actions">
                                              <button
                                                type="button"
                                                className="wsx-btn wsx-btn--sm wsx-btn--primary"
                                                disabled={decideHandoff.isPending}
                                                onClick={() => void act(
                                                  async () => {
                                                    await decideHandoff.mutateAsync({ id: row.id, decision: 'accept' });
                                                    await handoffs.refetch();
                                                  },
                                                  '已接收',
                                                  '交接单进入已接收，分工项同步为已接收',
                                                )}
                                              >
                                                接收
                                              </button>
                                              <button
                                                type="button"
                                                className="wsx-btn wsx-btn--sm"
                                                onClick={() => setHofReject({ id: row.id, reason: '' })}
                                              >
                                                打回
                                              </button>
                                            </span>
                                          )}
                                          {hofReject?.id === row.id && (
                                            <form
                                              className="wsx-hof-reject"
                                              onSubmit={(event) => {
                                                event.preventDefault();
                                                const reason = hofReject.reason.trim();
                                                if (!reason) return;
                                                void act(
                                                  async () => {
                                                    await decideHandoff.mutateAsync({ id: row.id, decision: 'reject', reject_reason: reason });
                                                    await handoffs.refetch();
                                                  },
                                                  '已打回',
                                                  '对方会看到打回理由',
                                                );
                                                setHofReject(null);
                                              }}
                                            >
                                              <input
                                                className="wsx-input"
                                                aria-label="打回理由"
                                                placeholder="打回理由（必填）"
                                                value={hofReject.reason}
                                                onChange={(event) => setHofReject({ id: row.id, reason: event.target.value })}
                                              />
                                              <button type="submit" className="wsx-btn wsx-btn--sm wsx-btn--primary" disabled={!hofReject.reason.trim() || decideHandoff.isPending}>
                                                确认打回
                                              </button>
                                              <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setHofReject(null)}>取消</button>
                                            </form>
                                          )}
                                        </li>
                                      );
                                    })}
                                  </ul>
                                )}
                              </ObBlock>
                            </div>
              </div>
              <div id="section-executions" className="wsx-panes">
                <ObBlock title="门禁派发与执行 Agent" note="先过五道门禁，才创建真实运行" action={<button type="button" className="wsx-btn wsx-btn--sm" onClick={() => setDispatchStepId(effectiveDispatchTargetId || null)} disabled={!effectiveDispatchTargetId}>检查门禁并派发</button>}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                    <span className="wsx-sub">派发步骤：</span>
                    <select className="wsx-select wsx-select--sm" value={effectiveDispatchTargetId} onChange={(event) => setDispatchTargetId(event.target.value)}>
                      {agentOpenSteps.map((step) => (
                        <option key={step.id} value={step.id}>{step.title}</option>
                      ))}
                      {agentOpenSteps.length === 0 && (
                        <option value="">暂无可派发的未完成生产步骤</option>
                      )}
                    </select>
                  </div>
                  <details>
                    <summary className="wsx-sub" style={{ cursor: 'pointer' }}>登记本地执行 Agent</summary>
                    <div style={{ marginTop: 8 }}>
                      <RegisterAgentForm workspaceId={id} onDone={() => { void collab.refetch(); }} />
                    </div>
                  </details>
                </ObBlock>
                <div className="wsx-panes">
                              <ObBlock title="运行" note={`${executionRows.length} 条`}>
                                {executionRows.length === 0 ? (
                                  <ObEmpty>还没有执行记录。</ObEmpty>
                                ) : (
                                  <ObTable head={['运行', '步骤', 'Agent', '状态', '耗时']}>
                                    {executionRows.map((row, index) => {
                                      if (row.run) {
                                        const run = row.run;
                                        const status = labelOf(RUN_STATUS, run.status);
                                        return (
                                          <tr
                                            key={`run-${run.id}`}
                                            className={run.id === selectedRunId ? ' is-on' : ''}
                                            onClick={() => setSelectedRunId(run.id === selectedRunId ? null : run.id)}
                                          >
                                            <td className="mono" title={run.id}>#{run.id.slice(-6)}</td>
                                            <td>{row.node?.title ?? run.capability_ref ?? '未关联步骤'}</td>
                                            <td>{run.agent_name}</td>
                                            <td><ObPill tone={status.tone}>{status.label}</ObPill></td>
                                            <td>{elapsed(run.started_at, run.finished_at)}</td>
                                          </tr>
                                        );
                                      }
                                      const execution = row.execution;
                                      if (!execution) return null;
                                      const acceptance = execution.result.acceptance?.status;
                                      return (
                                        <tr key={`exec-${execution.id}-${index}`}>
                                          <td className="mono" title={execution.run_id || execution.id}>#{(execution.run_id || execution.id).slice(-6)}</td>
                                          <td className="mono">{execution.step_id}</td>
                                          <td>{execution.result.agent ?? '—'}</td>
                                          <td>
                                            <ObPill tone={acceptance === 'pass' ? 'ok' : acceptance === 'fail' ? 'danger' : 'warn'}>
                                              {acceptanceLabel[acceptance ?? 'not_run'] ?? '未运行验收'}
                                            </ObPill>
                                          </td>
                                          <td>{relativeTime(execution.created_at)}</td>
                                        </tr>
                                      );
                                    })}
                                  </ObTable>
                                )}
                              </ObBlock>

                              {selectedRun && (
                                <ObBlock title={`运行 · ${selectedRun.agent_name}`} note={<span className="mono" title={selectedRun.id}>#{selectedRun.id.slice(-6)}</span>}>
                                  <div className="wsx-run-facts">
                                    <span>角色 {ROLE[selectedRun.actor_role] ?? selectedRun.actor_role}</span>
                                    <span>Runtime {selectedRun.runtime || '未登记'}</span>
                                    <span>能力 {selectedRun.capability_ref || '未登记'}</span>
                                    <span>开始 {formatDate(selectedRun.started_at)}</span>
                                    <span>第 {selectedRun.attempt} 次</span>
                                    {selectedRun.reason && <span>说明 {selectedRun.reason}</span>}
                                  </div>
                                  <StepRunActions
                                    run={selectedRun}
                                    agents={agents}
                                    handoffTarget={handoffTarget}
                                    onHandoffTarget={setHandoffTarget}
                                    onPause={() => void act(() => pauseRun.mutateAsync({ runId: selectedRun.id, note: '工作面手动暂停' }), '已暂停', '运行已标记暂停并保存检查点')}
                                    onResume={() => void act(() => resumeRun.mutateAsync({ runId: selectedRun.id, note: '工作面手动恢复' }), '已恢复', '运行回到执行中，可从检查点继续')}
                                    onResend={() => void act(() => resendCommand.mutateAsync(selectedRun.command_id), '已重发指令', `指令 ${selectedRun.command_id} 重新下发`)}
                                    onHandoff={(toAgentId: string) => void act(
                                      () => handoffRun.mutateAsync({ runId: selectedRun.id, to_agent_id: toAgentId, reason: '工作面改派', confirm_user_assent: true }),
                                      '已改派',
                                      '交接已记录，新 Agent 需主动拉取',
                                    )}
                                    busy={pauseRun.isPending || resumeRun.isPending || handoffRun.isPending || resendCommand.isPending}
                                  />
                                </ObBlock>
                              )}

                              <ObBlock title="待下发指令" note={`${pendingCommands.length} 条`}>
                                {pendingCommands.length === 0 ? (
                                  <ObEmpty>没有等待本地 Agent 确认的指令。</ObEmpty>
                                ) : (
                                  <ul className="wsx-cmd-list">
                                    {pendingCommands.map((command: CollabCommand) => {
                                      const status = labelOf(COMMAND_STATUS, command.delivery_status);
                                      return (
                                        <li key={command.id} className="wsx-cmd">
                                          <span className="wsx-cmd-type">{COMMAND_TYPE[command.command_type] ?? command.command_type}</span>
                                          <span className="wsx-cmd-to">→ {command.recipient?.name ?? '未知接收方'}</span>
                                          <ObPill tone={status.tone}>{status.label}</ObPill>
                                          <span className="wsx-cmd-meta">尝试 {command.attempts} 次 · {relativeTime(command.created_at)}</span>
                                          {command.delivery_status !== 'delivered' && (
                                            <button
                                              type="button"
                                              className="wsx-btn wsx-btn--sm"
                                              disabled={resendCommand.isPending}
                                              onClick={() => void act(() => resendCommand.mutateAsync(command.id), '指令已重发', `已重新下发 ${command.id}`)}
                                            >
                                              重发
                                            </button>
                                          )}
                                        </li>
                                      );
                                    })}
                                  </ul>
                                )}
                              </ObBlock>

                              <ObBlock
                                title="已登记 Agent"
                                action={
                                  <button type="button" className="wsx-link" aria-expanded={rosterOpen} onClick={() => setRosterOpen((open) => !open)}>
                                    {rosterOpen ? '收起名单' : '展开名单'}
                                  </button>
                                }
                              >
                                {rosterOpen && (
                                  <div className="wsx-roster" ref={rosterRef}>
                                    {agents.length === 0 && <ObEmpty>还没有登记协作 Agent。</ObEmpty>}
                                    <ul className="wsx-roster-list">
                                      {agents.map((agent: CollabAgent) => (
                                        <li key={agent.id}>
                                          <span className="wsx-roster-name">{agent.name}</span>
                                          <ObPill tone={agent.status === 'revoked' ? 'muted' : agent.online ? 'ok' : 'warn'}>
                                            {agent.status === 'revoked' ? '已撤销' : agent.online ? '在线' : '离线'}
                                          </ObPill>
                                          <span>{ROLE[agent.role] ?? agent.role}</span>
                                          <span>{agent.runtime || '未登记 Runtime'}</span>
                                          <span>最近回报 {relativeTime(agent.last_seen_at)}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                )}
                              </ObBlock>
                            </div>
              </div>
              <details data-testid="plan-events-fold">
                <summary className="wsx-sub" style={{ cursor: 'pointer' }}>事件记录（{eventCount} 条）</summary>
                <div className="wsx-panes">
                              <ObBlock title="事件流" note={`${eventCount} 条`}>
                                {timelineItems.length === 0 ? (
                                  <ObEmpty>还没有事件。</ObEmpty>
                                ) : (
                                  <ul className="wsx-event-list">
                                    {timelineItems.map((event) => (
                                      <li key={event.id} className="wsx-event">
                                        <details>
                                          <summary>
                                            <span className="wsx-event-name">{EVENT_LABEL[event.event_type] ?? event.event_type}</span>
                                            <span className="wsx-event-sender">{event.sender?.name ?? event.sender?.id ?? '—'}</span>
                                            {event.run_id && <span className="mono" title={event.run_id}>#{event.run_id.slice(-6)}</span>}
                                            <time className="wsx-time" dateTime={event.created_at} title={formatDate(event.created_at)}>
                                              {relativeTime(event.created_at)}
                                            </time>
                                          </summary>
                                          <pre className="wsx-event-payload">{JSON.stringify(event.payload ?? {}, null, 2)}</pre>
                                        </details>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </ObBlock>
                            </div>
              </details>
            </div>
          )}
        </div>
      </aside>
      )}

      {attachInputOpen && <ContextAttachDialog workspace={ws} onClose={() => setAttachInputOpen(false)} />}

      {hermesOpen && <HermesSyncDialog workspaceId={id} onClose={() => setHermesOpen(false)} />}

      {dispatchStep && (
        <DispatchDialog
          workspaceId={id}
          step={dispatchStep}
          agents={agents}
          contextReady={ws.status !== 'draft'}
          goal={ws.goal}
          onOpenLocalAi={() => { setDispatchStepId(null); setHermesOpen(true); }}
          onClose={() => setDispatchStepId(null)}
        />
      )}
      {submitOpen && <SubmitDialog workspace={ws} onClose={() => setSubmitOpen(false)} />}
      {registerOpen && (
        <RegisterArtifactDialog
          workspaceId={id}
          onClose={() => setRegisterOpen(false)}
          onRegistered={(artifactId) => {
            setRegisterOpen(false);
            setSelectedArtifactId(artifactId);
            patchPane('deliveries');
          }}
        />
      )}
      {createOpen && (
        <CreateDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(newId) => {
            setCreateOpen(false);
            navigate(`/tasks/${newId}`);
          }}
        />
      )}
    </div>
  );
}

/* ---------- 单步运行操作 ---------- */

function StepRunActions({
  run,
  agents,
  handoffTarget,
  onHandoffTarget,
  onPause,
  onResume,
  onResend,
  onHandoff,
  busy,
}: {
  run: CollabRun;
  agents: CollabAgent[];
  handoffTarget: string;
  onHandoffTarget: (value: string) => void;
  onPause: () => void;
  onResume: () => void;
  onResend: () => void;
  onHandoff: (toAgentId: string) => void;
  busy: boolean;
}) {
  return (
    <span className="wsx-run-actions">
      {(run.status === 'running' || run.status === 'queued') && (
        <button type="button" className="wsx-btn wsx-btn--sm" disabled={busy} onClick={onPause}>暂停</button>
      )}
      {run.status === 'paused' && (
        <button type="button" className="wsx-btn wsx-btn--sm" disabled={busy} onClick={onResume}>恢复</button>
      )}
      {run.status === 'failed' && run.command_id && (
        <button type="button" className="wsx-btn wsx-btn--sm" disabled={busy} onClick={onResend}>重试</button>
      )}
      <select
        className="wsx-select"
        aria-label="改派给"
        value={handoffTarget}
        onChange={(event) => onHandoffTarget(event.target.value)}
      >
        <option value="">改派给…</option>
        {agents
          .filter((agent) => agent.status !== 'revoked' && agent.id !== run.agent_row_id)
          .map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name} · {ROLE[agent.role] ?? agent.role}
            </option>
          ))}
      </select>
      <button
        type="button"
        className="wsx-btn wsx-btn--sm"
        disabled={!handoffTarget || busy}
        onClick={() => onHandoff(handoffTarget)}
      >
        确认改派
      </button>
    </span>
  );
}

/* ---------- 证据栏 ---------- */

function EvidencePanel({
  workspaceId,
  artifact,
  delivery,
  verifierName,
  events,
}: {
  workspaceId: string;
  artifact: WorkspaceArtifact;
  delivery: Workspace['deliveries'][number] | null;
  verifierName?: string;
  events: WorkspaceEventItem[];
}) {
  const toast = useToast();
  const versions = useWorkspaceArtifactVersions(workspaceId, artifact.id, true);
  const restore = useRestoreWorkspaceArtifactVersion(workspaceId);
  const [confirmVersion, setConfirmVersion] = useState<number | null>(null);

  const versionList = versions.data?.versions ?? [];
  const decisionState = delivery?.decision?.decision ?? 'pending';
  const acceptanceLabelValue = !delivery
    ? '—'
    : decisionState === 'accepted' ? '验收通过' : decisionState === 'rejected' ? '被打回' : '待验收';
  const deciderName = decisionState === 'pending' ? '—' : (delivery?.decision?.decided_by || verifierName || '—');

  return (
    <div className="wsx-evidence">
      <ObFacts testId="evidence-facts" cols={2} rows={[
        { label: '版本', value: `v${artifact.version}` },
        { label: '大小', value: bytes(artifact.size) },
        { label: '来源', value: SOURCE_LABEL[artifact.source ?? ''] ?? (artifact.source || '—') },
        { label: '创建时间', value: formatDate(artifact.created_at) },
        { label: '交付', value: delivery ? <Link to={`/work/${encodeURIComponent(workspaceId)}?tab=accept&result=${encodeURIComponent(delivery.result_id)}`}>查看交付 →</Link> : '还没提交' },
        { label: '验收状态', value: acceptanceLabelValue },
        { label: '验收人', value: deciderName },
      ]} />

      <details className="wsx-fingerprint">
        <summary>文件指纹（核验用）</summary>
        <p className="tiny muted">
          {artifact.sha256 ? `文件 ${shortHash(artifact.sha256)}` : '文件指纹未登记'}
          {artifact.starter_sha256 ? ` · 基线 ${shortHash(artifact.starter_sha256)}` : ''}
        </p>
      </details>

      {versionList.length > 0 && (
        <ObBlock title="版本" note={`${artifact.version_count} 版`}>
          <ul className="wsx-versions">
            {[...versionList].reverse().map((version) => (
              <li key={version.id} className="wsx-version-row">
                <span className="mono">v{version.version}</span>
                <ObPill tone={version.is_current ? 'ok' : 'muted'}>{version.is_current ? '当前' : '历史'}</ObPill>
                <span className="wsx-version-meta">{SOURCE_LABEL[version.source] ?? '版本记录'} · {relativeTime(version.created_at)}</span>
                {version.is_current ? null : confirmVersion === version.version ? (
                  <span className="wsx-version-actions">
                    <button
                      type="button"
                      className="wsx-btn wsx-btn--sm"
                      disabled={restore.isPending}
                      onClick={() => void (async () => {
                        try {
                          await restore.mutateAsync({ artifactId: artifact.id, version: version.version, note: '工作面恢复' });
                          toast.push(`已恢复到 v${version.version}`, 'ok', '版本已恢复');
                        } catch (err) {
                          toast.push(messageOf(err, '恢复失败'), 'error', '恢复失败');
                        } finally {
                          setConfirmVersion(null);
                        }
                      })()}
                    >
                      确认恢复
                    </button>
                    <button type="button" className="wsx-link" onClick={() => setConfirmVersion(null)}>取消</button>
                  </span>
                ) : (
                  <button type="button" className="wsx-link" onClick={() => setConfirmVersion(version.version)}>恢复为当前</button>
                )}
              </li>
            ))}
          </ul>
        </ObBlock>
      )}

      <ObBlock title="事件时间线" note={`${events.length} 条`}>
        {events.length === 0 ? (
          <ObEmpty>还没有事件。</ObEmpty>
        ) : (
          <ul className="wsx-timeline" data-testid="evidence-timeline">
            {events.map((event) => (
              <li key={event.id} className="wsx-timeline-item">
                <span className="wsx-timeline-dot" />
                <div className="wsx-timeline-body">
                  <div className="wsx-timeline-head">
                    <span className="wsx-timeline-name">{EVENT_LABEL[event.event_type] ?? event.event_type}</span>
                    <span className="wsx-timeline-sender">{event.sender?.name ?? event.sender?.id ?? '—'}</span>
                    <time className="wsx-time" dateTime={event.created_at} title={formatDate(event.created_at)}>
                      {relativeTime(event.created_at)}
                    </time>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </ObBlock>
    </div>
  );
}

/* ---------- 登记产物 ---------- */

function RegisterArtifactDialog({
  workspaceId,
  onClose,
  onRegistered,
}: {
  workspaceId: string;
  onClose: () => void;
  onRegistered: (artifactId: string) => void;
}) {
  const toast = useToast();
  const add = useAddWorkspaceArtifact(workspaceId);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<WorkspaceArtifact['kind']>('markdown');
  const [content, setContent] = useState('');
  const ready = Boolean(name.trim()) && Boolean(content.trim());

  const submit = async () => {
    if (!ready) return;
    try {
      const next = await add.mutateAsync({ name: name.trim(), kind, content });
      const created = [...next.artifacts].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
      if (created) {
        toast.push(`${created.name} · v${created.version} · ${created.sha256.slice(0, 8)}`, 'ok', '产物已登记');
        onRegistered(created.id);
      } else {
        toast.push('产物已登记', 'ok');
        onClose();
      }
    } catch (err) {
      toast.push(messageOf(err, '登记失败'), 'error', '登记失败');
    }
  };

  return (
    <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="登记产物">
      <div className="wsx-dialog">
        <div className="wsx-dialog-head">
          <strong>登记产物</strong>
          <button type="button" className="wsx-link" onClick={onClose}>关闭</button>
        </div>
        <label className="wsx-field">
          <span>文件名</span>
          <input
            className="wsx-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如 brief.md"
            autoFocus
          />
        </label>
        <label className="wsx-field">
          <span>类型</span>
          <select className="wsx-select" value={kind} onChange={(event) => setKind(event.target.value as WorkspaceArtifact['kind'])}>
            {Object.entries(ARTIFACT_KIND_LABEL).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label className="wsx-field">
          <span>正文</span>
          <textarea
            className="wsx-textarea"
            rows={8}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder="产物正文；空文件不能入库。"
          />
        </label>
        <p className="wsx-hint">来源固定记为 user；Agent 与执行 ID 由执行导入写入，这里不传。</p>
        <div className="wsx-dialog-actions">
          <button type="button" className="wsx-btn" onClick={onClose}>取消</button>
          <button type="button" className="wsx-btn wsx-btn--primary" disabled={!ready || add.isPending} onClick={() => void submit()}>
            {add.isPending ? '登记中…' : '登记'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------- 派发 ---------- */

export function DispatchDialog({
  workspaceId,
  step,
  agents,
  contextReady,
  goal = '',
  onOpenLocalAi,
  onClose,
}: {
  workspaceId: string;
  step: WorkspaceStep;
  agents: CollabAgent[];
  contextReady: boolean;
  goal?: string;
  onOpenLocalAi?: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const reviewNode = step.kind === 'review';
  const candidates = agents.filter((agent) => agent.status !== 'revoked' && (reviewNode ? agent.role === 'verifier' : agent.role !== 'verifier'));
  const [agentRowId, setAgentRowId] = useState(candidates[0]?.id ?? '');
  useEffect(() => {
    if (candidates.length > 0 && !candidates.some((item) => item.id === agentRowId)) {
      setAgentRowId(candidates[0].id);
    }
  }, [candidates, agentRowId]);
  const [assent, setAssent] = useState(false);
  const gate = useDispatchGate(workspaceId, step.id, agentRowId, assent);
  const dispatch = useDispatchRun(workspaceId);
  const gateData = gate.data && gate.data.checks ? gate.data : null;
  const preparedNow = gateData ? Boolean(gateData.checks.context_prepared?.ok) : contextReady;
  const blockers = gateData?.blockers ?? [];
  const [autoPrepBusy, setAutoPrepBusy] = useState(false);
  const [autoPrepMsg, setAutoPrepMsg] = useState('');
  const autoPrepTried = useRef(false);

  const runPrepare = async (attachGoalFirst: boolean) => {
    setAutoPrepBusy(true);
    try {
      if (attachGoalFirst) {
        await api.post(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/inputs`, {
          kind: 'note',
          name: `工作目标与要求（${step.title}）`,
          content: goal.trim() || `${step.title}\n${step.instructions || step.note || ''}`.trim(),
        });
        await queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
      }
      await api.post(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/prepare`, {});
      await queryClient.invalidateQueries({ queryKey: ['ws-gate', workspaceId] });
      setAutoPrepMsg('');
      toast.push('已把工作目标和现有资料自动打包好，可以直接派了', 'ok', '资料已自动备好');
    } catch (err) {
      setAutoPrepMsg(messageOf(err, '资料还没备齐，可以先补一条说明再继续'));
    } finally {
      setAutoPrepBusy(false);
    }
  };

  useEffect(() => {
    if (!gateData || preparedNow || autoPrepTried.current) return;
    autoPrepTried.current = true;
    void runPrepare(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gateData, preparedNow, workspaceId]);

  const submit = async () => {
    try {
      const result = await dispatch.mutateAsync({ node_id: step.id, agent_id: agentRowId, confirm_user_assent: assent, note: '工作面派发' });
      toast.push(
        result.duplicate ? `这次派发已存在：${result.run.id}` : `已派给 ${result.command?.id ? '本地执行环境' : '本地 Agent'}（运行 ${result.run.id}）`,
        'ok',
        result.duplicate ? '已存在同次派发' : '已派出去',
      );
      onClose();
    } catch (err) {
      toast.push(messageOf(err, '派发失败'), 'error', '派发失败');
    }
  };

  const checkRows = gateData ? [
    { key: 'ctx', ok: gateData.checks.context_prepared.ok, label: '资料打包', okText: '已自动备好', failText: autoPrepBusy ? '正在自动打包目标和资料…' : '还没备齐（见下方一键补齐）' },
    { key: 'cap', ok: gateData.checks.capability_match.ok, label: '技能匹配', okText: '符合这步要求', failText: plainText(gateData.checks.capability_match.detail || '执行环境缺少对应能力或输入不齐') },
    { key: 'perm', ok: gateData.checks.permission.ok, label: '操作权限', okText: '权限符合', failText: plainText(gateData.checks.permission.detail || '当前身份没有派这一步的权限') },
    { key: 'rt', ok: gateData.checks.runtime_available.ok, label: '电脑在线', okText: '对方电脑在线', failText: '对方电脑当前不在线（超过 15 分钟没上报）' },
    { key: 'assent', ok: gateData.checks.user_assent.ok, label: '你的确认', okText: '已确认', failText: '勾选下方确认后即可派出' },
  ] : [];

  return (
    <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="派给本地 Agent">
      <div className="wsx-dialog" data-testid="dispatch-dialog">
        <div className="wsx-dialog-head">
          <strong>派给本地 Agent：{step.title}</strong>
          <button type="button" className="wsx-link" onClick={onClose}>关闭</button>
        </div>
        {candidates.length === 0 ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <p className="wsx-empty">
              还没有在这件工作里登记可派的本地 Agent。{reviewNode ? '验证这一步需要登记一个验证角色的 Agent。' : '你可以先去「计划与执行」登记本地 Agent，或者直接用自己的 WorkBuddy 连 MCP 领活干。'}
            </p>
            {onOpenLocalAi && (
              <div><button type="button" className="wsx-btn wsx-btn--primary" onClick={onOpenLocalAi}>打开「本地 AI 领活 / 同步」配置</button></div>
            )}
          </div>
        ) : (
          <>
            <label className="wsx-field">
              <span>交给谁干</span>
              <select className="wsx-select" value={agentRowId} onChange={(event) => setAgentRowId(event.target.value)}>
                {candidates.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name} · {ROLE[agent.role] ?? agent.role} · {agent.status === 'online' ? '在线' : '未上线'}
                  </option>
                ))}
              </select>
            </label>
            {(gate.isLoading || (gate.isFetching && !gateData)) && <Loading label="正在检查能不能直接派" />}
            {gate.isError && <ErrorState error={gate.error} retry={() => void gate.refetch()} />}
            {gateData && (
              <ul className="wsx-checks" data-testid="dispatch-gate-human">
                {checkRows.map((row) => (
                  <li key={row.key}>
                    <ObPill tone={row.ok ? 'ok' : row.key === 'assent' ? 'warn' : 'danger'}>{row.ok ? '通过' : row.key === 'assent' ? '待确认' : '未通过'}</ObPill>{' '}
                    <b>{row.label}</b>：{row.ok ? row.okText : row.failText}
                  </li>
                ))}
              </ul>
            )}

            {!preparedNow && gateData && (
              <div className="wsx-block" style={{ background: 'var(--bg-subtle, rgba(0,0,0,0.03))' }} data-testid="dispatch-auto-prep-box">
                <div className="wsx-sub">系统默认会自动打包这件工作的目标和资料，直接派活即可。</div>
                {autoPrepMsg && <p style={{ margin: '6px 0' }}>{autoPrepMsg}</p>}
                <div style={{ marginTop: 6 }}>
                  <button type="button" className="wsx-btn wsx-btn--sm" data-testid="dispatch-attach-goal-btn" disabled={autoPrepBusy} onClick={() => void runPrepare(true)}>
                    {autoPrepBusy ? '正在整理…' : '用这件工作的目标补一份说明并继续'}
                  </button>
                </div>
              </div>
            )}

            {gateData && !gateData.checks.runtime_available.ok && (
              <div className="wsx-block" data-testid="dispatch-offline-hint">
                <p style={{ margin: '0 0 8px' }}>这台电脑现在不在线，指令发过去也收不到。你可以换一个在线的电脑，或者让你的本地 WorkBuddy 自己来领活。</p>
                {onOpenLocalAi && (
                  <button type="button" className="wsx-btn wsx-btn--sm" data-testid="dispatch-open-mcp-btn" onClick={onOpenLocalAi}>用 WorkBuddy / 本地 AI 直接领活（MCP）→</button>
                )}
              </div>
            )}

            {blockers.length > 0 && (
              <details data-testid="dispatch-tech-details" style={{ marginTop: 8 }}>
                <summary className="wsx-sub" style={{ cursor: 'pointer' }}>查看技术检查明细（{blockers.length} 项未满足）</summary>
                <ul className="wsx-blockers" style={{ marginTop: 4 }}>{blockers.map((b) => <li key={b} className="mono">{b}</li>)}</ul>
              </details>
            )}

            <label className="wsx-check">
              <input type="checkbox" data-testid="dispatch-assent-check" checked={assent} onChange={(event) => setAssent(event.target.checked)} />
              <span>我确认把这一步交给这个 Agent 执行</span>
            </label>
            <div className="wsx-dialog-actions">
              <button type="button" className="wsx-btn" onClick={onClose}>取消</button>
              <button
                type="button"
                className="wsx-btn wsx-btn--primary"
                data-testid="dispatch-submit-btn"
                disabled={!gateData?.ready || !assent || dispatch.isPending || autoPrepBusy}
                onClick={() => void submit()}
              >
                {dispatch.isPending ? '正在派出…' : '确认派出'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
/* ---------- 提交交付 ---------- */

function SubmitDialog({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const toast = useToast();
  const submit = useSubmitWorkspace(workspace.id);
  const [selected, setSelected] = useState<string[]>(() => workspace.artifacts.map((item) => item.id));
  const [visibility, setVisibility] = useState<'private' | 'team' | 'company'>(
    workspace.visibility === 'private' ? 'team' : workspace.visibility,
  );
  const [summary, setSummary] = useState('');
  const [checklistText, setChecklistText] = useState('');
  const [block, setBlock] = useState<{ message: string; overrideAllowed: boolean; starter?: boolean } | null>(null);
  const checklist = checklistText.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  const starterArtifact = workspace.artifacts.find((item) => item.starter_sha256 && item.sha256 === item.starter_sha256) ?? null;

  const run = async (override = false) => {
    setBlock(null);
    try {
      await submit.mutateAsync({
        artifact_ids: selected,
        visibility,
        acceptance_status: 'not_run',
        checklist,
        summary: summary.trim() || undefined,
        override_verification: override || undefined,
        override_note: override ? summary.trim() : undefined,
      });
      toast.push('已交给同团队验收人，等对方逐项确认清单', 'ok', '交付已提交');
      onClose();
    } catch (err) {
      const detail = err instanceof ApiError ? err.detail as { override_allowed?: boolean; starter?: boolean } | undefined : undefined;
      setBlock({
        message: messageOf(err, '提交失败'),
        overrideAllowed: err instanceof ApiError && err.status === 409 && Boolean(detail?.override_allowed),
        starter: err instanceof ApiError && err.status === 400 && Boolean(detail?.starter),
      });
    }
  };

  const toggle = (artifactId: string) => {
    setSelected((prev) => (prev.includes(artifactId) ? prev.filter((item) => item !== artifactId) : [...prev, artifactId]));
  };

  return (
    <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="提交交付">
      <div className="wsx-dialog">
        <div className="wsx-dialog-head">
          <strong>提交交付</strong>
          <button type="button" className="wsx-link" onClick={onClose}>关闭</button>
        </div>
        <div className="wsx-field">
          <span>包含产物</span>
          <ul className="wsx-pick-list">
            {workspace.artifacts.map((artifact) => (
              <li key={artifact.id}>
                <label className="wsx-check">
                  <input type="checkbox" checked={selected.includes(artifact.id)} onChange={() => toggle(artifact.id)} />
                  <span>{artifact.name} · v{artifact.version} · {bytes(artifact.size)}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
        <label className="wsx-field">
          <span>共享范围</span>
          <select className="wsx-select" value={visibility} onChange={(event) => setVisibility(event.target.value as 'private' | 'team' | 'company')}>
            <option value="private">仅自己</option>
            <option value="team">团队共享</option>
            <option value="company">公司共享</option>
          </select>
          <span className="wsx-field-hint">
            {visibility === 'private'
              ? '仅自己能看；同团队的人看不到也验收不了。'
              : workspace.visibility === 'private'
                ? '提交后这件工作会同步改成所选共享范围，团队同事才能在交付里看到并验收。'
                : `这件工作当前已是「${visibilityLabel[workspace.visibility] ?? workspace.visibility}」，交付会跟着工作一起可见。`}
          </span>
        </label>
        <label className="wsx-field">
          <span>交付清单 <em className="wsx-required">必填</em></span>
          <textarea
            className="wsx-textarea"
            rows={3}
            data-testid="submit-checklist"
            value={checklistText}
            onChange={(event) => setChecklistText(event.target.value)}
            placeholder={'每行一条，例如：\n评审意见已逐条回应\n交付内容与验收标准一致'}
          />
          <span className="wsx-field-hint" data-testid="submit-checklist-hint">
            {checklist.length > 0
              ? `已写 ${checklist.length} 条；验收人会逐项勾选确认，全部确认后才能通过。`
              : '至少写 1 条；验收人逐项确认后，才能点「通过」。'}
          </span>
        </label>
        <label className="wsx-field">
          <span>{block?.overrideAllowed ? '摘要 / 覆盖理由（覆盖提交时必填）' : '摘要（可选）'}</span>
          <textarea className="wsx-textarea" rows={2} value={summary} onChange={(event) => setSummary(event.target.value)} />
        </label>
        {block && (
          <div className="wsx-block" data-testid="submit-block">
            <p>{block.message}</p>
            {block.overrideAllowed && (
              <>
                <p className="wsx-field-hint" data-testid="override-reason-hint">
                  {summary.trim()
                    ? '将以「摘要」中的内容作为人工覆盖理由留档（覆盖不等于验证通过）。'
                    : '请先在上方「摘要」里写明覆盖理由，再提交人工覆盖。'}
                </p>
                <button type="button" className="wsx-btn wsx-btn--sm" disabled={submit.isPending || !summary.trim()} onClick={() => void run(true)}>
                  仍然提交（记录这次覆盖）
                </button>
              </>
            )}
            {block.starter && starterArtifact && (
              <Link
                className="wsx-btn wsx-btn--sm wsx-btn--primary"
                to={`/work/${workspace.id}/artifacts/${encodeURIComponent(starterArtifact.id)}`}
                onClick={onClose}
              >
                去写完「{starterArtifact.name}」再提交
              </Link>
            )}
          </div>
        )}
        <div className="wsx-dialog-actions">
          <button type="button" className="wsx-btn" onClick={onClose}>取消</button>
          <button
            type="button"
            className="wsx-btn wsx-btn--primary"
            data-testid="submit-delivery"
            disabled={selected.length === 0 || checklist.length === 0 || submit.isPending}
            title={checklist.length === 0 ? '先写一条交付清单，才能提交交付' : undefined}
            onClick={() => void run(false)}
          >
            {submit.isPending ? '提交中…' : '提交'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------- 新建工作（目标 → 引用资料 → 能力建议） ---------- */

type PendingFile = { name: string; content: string; size: number };
type PendingDoc = Pick<KnowledgeDocMeta, 'doc_id' | 'title' | 'collection' | 'source'>;

const WIZARD_STEPS = ['目标', '引用资料', '能力建议'] as const;

function CreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const create = useCreateWorkspace();
  const docs = useKnowledgeDocuments();
  const discovered = useDiscoverCapabilities({});
  const fileInput = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [pendingDocs, setPendingDocs] = useState<PendingDoc[]>([]);
  const [capability, setCapability] = useState<CapDiscoveryItem | null>(null);

  const addFiles = async (files: FileList | null) => {
    if (!files) return;
    const next: PendingFile[] = [];
    for (const file of Array.from(files)) {
      if (file.size > 200_000) {
        toast.push(`${file.name} 超过 200KB；当前工作输入只接受文本文件。`, 'error');
        continue;
      }
      try {
        const text = await file.text();
        next.push({ name: file.name, content: text, size: file.size });
      } catch {
        toast.push(`${file.name} 读取失败。`, 'error');
      }
    }
    setPendingFiles((prev) => [...prev, ...next]);
    if (fileInput.current) fileInput.current.value = '';
  };

  const togglePendingDoc = (doc: PendingDoc) => {
    setPendingDocs((prev) => (prev.some((item) => item.doc_id === doc.doc_id)
      ? prev.filter((item) => item.doc_id !== doc.doc_id)
      : [...prev, doc]));
  };

  const canNext = step === 1 ? goal.trim().length > 0 : true;

  const submit = async () => {
    const cleanGoal = goal.trim();
    const derivedTitle = title.trim() || cleanGoal.split(/\n|。|！|？|,/)[0].slice(0, 48) || '未命名工作';
    try {
      const created = await create.mutateAsync({
        title: derivedTitle,
        goal: cleanGoal || undefined,
        capability_key: capability?.capability_key,
        capability_version: capability?.current_version,
      });
      const failures: string[] = [];
      for (const file of pendingFiles) {
        try {
          await api.post(`/api/v1/workspaces/${created.id}/inputs`, {
            kind: 'file', name: file.name, content: file.content,
          });
        } catch {
          failures.push(`文件 ${file.name}`);
        }
      }
      for (const doc of pendingDocs) {
        try {
          await api.post(`/api/v1/workspaces/${created.id}/inputs`, {
            kind: 'knowledge', name: `知识：${doc.title}`, ref: doc.doc_id, detail: `${doc.collection} · ${doc.source}`,
          });
        } catch {
          failures.push(`知识 ${doc.title}`);
        }
      }
      if (failures.length) toast.push(`工作已创建，但以下输入未能加入：${failures.join('、')}`, 'error');
      onCreated(created.id);
    } catch (err) {
      toast.push(messageOf(err, '创建失败'), 'error', '创建失败');
    }
  };

  return (
    <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="新建工作">
      <div className="wsx-dialog">
        <div className="wsx-dialog-head">
          <strong>新建工作</strong>
          <button type="button" className="wsx-link" onClick={onClose}>关闭</button>
        </div>

        <ol className="wsx-wizard-steps" aria-label="新建工作步骤">
          {WIZARD_STEPS.map((label, index) => {
            const stepNo = (index + 1) as 1 | 2 | 3;
            return (
              <li key={label} className={`wsx-wizard-step${step === stepNo ? ' is-active' : ''}${step > stepNo ? ' is-done' : ''}`}>
                <span className="wsx-wizard-index">{stepNo}</span>
                <span>{label}</span>
              </li>
            );
          })}
        </ol>

        {step === 1 && (
          <>
            <label className="wsx-field">
              <span>标题（留空则取目标首句）</span>
              <input className="wsx-input" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="要完成什么" />
            </label>
            <label className="wsx-field">
              <span>目标</span>
              <textarea className="wsx-textarea" rows={3} value={goal} onChange={(event) => setGoal(event.target.value)} placeholder="交付要求、范围和约束" />
            </label>
          </>
        )}

        {step === 2 && (
          <>
            <div className="wsx-field">
              <span>引用资料</span>
              <input ref={fileInput} type="file" hidden multiple onChange={(event) => void addFiles(event.target.files)} />
              <button type="button" className="wsx-btn wsx-btn--sm" onClick={() => fileInput.current?.click()}>添加文件</button>
            </div>
            {(pendingFiles.length > 0 || pendingDocs.length > 0) && (
              <ul className="wsx-pick-list">
                {pendingFiles.map((file) => (
                  <li key={file.name} className="wsx-check">
                    <span className="wsx-input-name">{file.name}</span>
                    <button type="button" className="wsx-link" onClick={() => setPendingFiles((prev) => prev.filter((item) => item.name !== file.name))}>移除</button>
                  </li>
                ))}
                {pendingDocs.map((doc) => (
                  <li key={doc.doc_id} className="wsx-check">
                    <span className="wsx-input-name">{doc.title}</span>
                    <button type="button" className="wsx-link" onClick={() => setPendingDocs((prev) => prev.filter((item) => item.doc_id !== doc.doc_id))}>移除</button>
                  </li>
                ))}
              </ul>
            )}
            <div className="wsx-field">
              <span>知识文档</span>
              {docs.isLoading && <Loading label="正在读取知识目录" />}
              {docs.isError && <p className="wsx-empty">知识目录读取失败。检查服务或权限后重试。</p>}
              {docs.data && (docs.data.items ?? []).length === 0 && <p className="wsx-empty">当前身份没有可见知识文档。</p>}
              <ul className="wsx-pick-list">
                {(docs.data?.items ?? []).map((doc) => {
                  const checked = pendingDocs.some((item) => item.doc_id === doc.doc_id);
                  return (
                    <li key={doc.doc_id}>
                      <label className="wsx-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => togglePendingDoc(doc)}
                        />
                        <span>
                          <span className="wsx-input-name">{doc.title}</span>
                          <span className="wsx-input-meta">{doc.collection} · {doc.visibility} · {doc.source}</span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          </>
        )}

        {step === 3 && (
          <div className="wsx-field">
            <span>能力建议</span>
            {(discovered.data?.items ?? []).length === 0 && <p className="wsx-empty">没有匹配的可用能力。</p>}
            <ul className="wsx-pick-list">
              {(discovered.data?.items ?? []).map((item) => (
                <li key={item.capability_key}>
                  <label className="wsx-check">
                    <input
                      type="radio"
                      name="wizard-capability"
                      checked={capability?.capability_key === item.capability_key}
                      onChange={() => setCapability(item)}
                    />
                    <span>
                      <span className="wsx-input-name">{item.name} <span className="mono">v{item.current_version}</span></span>
                      <span className="wsx-input-meta">{item.description}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            {capability && (
              <p className="wsx-hint">已选能力：{capability.name} · v{capability.current_version}。可返回上一步调整。</p>
            )}
          </div>
        )}

        <div className="wsx-dialog-actions">
          {step > 1 && (
            <button type="button" className="wsx-btn" onClick={() => setStep((prev) => (prev === 1 ? 1 : ((prev - 1) as 1 | 2 | 3)))}>上一步</button>
          )}
          {step < 3 ? (
            <button type="button" className="wsx-btn wsx-btn--primary" disabled={!canNext} onClick={() => setStep((prev) => (prev === 3 ? 3 : ((prev + 1) as 1 | 2 | 3)))}>下一步</button>
          ) : (
            <button type="button" className="wsx-btn wsx-btn--primary" disabled={create.isPending} onClick={() => void submit()}>
              {create.isPending ? '创建中…' : '创建'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------- 轻量挂资料 / 客户合同 / 能力规范弹窗 ---------- */

function ContextAttachDialog({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'file' | 'note' | 'biz' | 'cap'>('note');
  const [bizKind, setBizKind] = useState<'contract' | 'party'>('contract');
  const [selectedBiz, setSelectedBiz] = useState('');
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; content: string }>>([]);
  const [capKey, setCapKey] = useState('');
  const [busy, setBusy] = useState(false);

  type ContractOption = { id: string; title: string; status: string; party_name?: string };
  type PartyOption = { id: string; name: string; party_type: string };
  const contractsQuery = useQuery({
    queryKey: ['attach-contracts'],
    queryFn: ({ signal }) => api.get<ContractOption[] | { items?: ContractOption[] }>('/api/v1/contracts', signal),
    enabled: tab === 'biz' && bizKind === 'contract',
  });
  const partiesQuery = useQuery({
    queryKey: ['attach-parties'],
    queryFn: ({ signal }) => api.get<PartyOption[] | { items?: PartyOption[] }>('/api/v1/parties', signal),
    enabled: tab === 'biz' && bizKind === 'party',
  });
  const contractOptions = Array.isArray(contractsQuery.data) ? contractsQuery.data : (contractsQuery.data?.items ?? []);
  const partyOptions = Array.isArray(partiesQuery.data) ? partiesQuery.data : (partiesQuery.data?.items ?? []);
  const caps = useDiscoverCapabilities({});
  const capList = caps.data?.items ?? [];
  const effectiveCapKey = capKey || capList[0]?.capability_key || '';

  const refreshAfter = async (msg: string) => {
    await queryClient.invalidateQueries({ queryKey: ['workspace', workspace.id] });
    void queryClient.invalidateQueries({ queryKey: ['workspace-context-preview', workspace.id] });
    toast.push(msg, 'ok', '已挂上，对话与本地 AI 自动可用');
    onClose();
  };

  const submitAll = async () => {
    setBusy(true);
    try {
      const base = `/api/v1/workspaces/${encodeURIComponent(workspace.id)}`;
      if (tab === 'file') {
        if (!files.length) throw new Error('请先选择至少一个文本文件（单个 ≤200KB）');
        for (const f of files) await api.post(`${base}/inputs`, { kind: 'file', name: f.name, content: f.content });
        await refreshAfter(`已上传 ${files.length} 份资料`);
      } else if (tab === 'note') {
        if (!content.trim()) throw new Error('请写一点要补充的背景说明');
        await api.post(`${base}/inputs`, { kind: 'note', name: name.trim() || '补充说明', content: content.trim() });
        await refreshAfter('补充说明已加入这件工作的上下文');
      } else if (tab === 'biz') {
        if (!selectedBiz) throw new Error('请选择要关联的合同或客户');
        await api.post(`${base}/inputs`, { kind: 'data', ref: `${bizKind}:${selectedBiz}` });
        await refreshAfter(bizKind === 'contract' ? '合同已关联，AI 后续按最新合同字段读取' : '客户/供应商已关联，AI 后续按最新客户字段读取');
      } else {
        const hit = capList.find((c) => c.capability_key === effectiveCapKey);
        if (!hit) throw new Error('请选择要绑定的能力规范');
        for (const oldCap of (workspace.inputs ?? []).filter((i) => i.kind === 'capability')) {
          await api.del(`${base}/inputs/${encodeURIComponent(oldCap.id)}`);
        }
        await api.post(`${base}/inputs`, { kind: 'capability', name: hit.name || hit.capability_key, ref: `${hit.capability_key}@${hit.current_version}` });
        await api.put(base, {
          context: { ...workspace.context, capability: { key: hit.capability_key, version: hit.current_version } },
        });
        await refreshAfter(`已绑定能力规范「${hit.name || hit.capability_key}」`);
      }
    } catch (err) {
      toast.push(messageOf(err, '操作失败'), 'error', '操作失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wsx-overlay" role="dialog" aria-modal="true" aria-label="挂资料与规范" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="wsx-dialog" data-testid="attach-input-dialog">
        <div className="wsx-dialog-head">
          <strong>给这件工作挂资料或规矩</strong>
          <button type="button" className="wsx-link" onClick={onClose}>关闭</button>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
          <button type="button" className={`wsx-btn wsx-btn--sm${tab === 'note' ? ' wsx-btn--primary' : ''}`} onClick={() => setTab('note')}>粘贴说明</button>
          <button type="button" className={`wsx-btn wsx-btn--sm${tab === 'file' ? ' wsx-btn--primary' : ''}`} onClick={() => setTab('file')}>本地文件</button>
          <button type="button" className={`wsx-btn wsx-btn--sm${tab === 'biz' ? ' wsx-btn--primary' : ''}`} data-testid="attach-tab-biz" onClick={() => setTab('biz')}>客户 / 合同</button>
          <button type="button" className={`wsx-btn wsx-btn--sm${tab === 'cap' ? ' wsx-btn--primary' : ''}`} onClick={() => setTab('cap')}>绑能力规范</button>
        </div>

        {tab === 'note' && (
          <>
            <label className="wsx-field"><span>名称（可选）</span><input className="wsx-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：客户最新补充要求" /></label>
            <label className="wsx-field"><span>正文</span><textarea className="wsx-textarea" rows={4} data-testid="attach-note-content" value={content} onChange={(e) => setContent(e.target.value)} placeholder="把要求、背景或口头约定直接粘进来，AI 每次回复和领活都会带上" /></label>
          </>
        )}
        {tab === 'file' && (
          <div className="wsx-field">
            <input type="file" multiple onChange={async (e) => {
              const picked: Array<{ name: string; content: string }> = [];
              for (const file of Array.from(e.target.files ?? [])) {
                if (file.size <= 200_000) picked.push({ name: file.name, content: await file.text() });
              }
              setFiles(picked);
            }} />
            {files.length > 0 && <ul className="wsx-kv-list">{files.map((f) => <li key={f.name}>{f.name}</li>)}</ul>}
            <span className="wsx-field-hint">支持文本类资料（txt / md / csv / json 等），单个不超过 200KB。</span>
          </div>
        )}
        {tab === 'biz' && (
          <div className="wsx-field">
            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
              <button type="button" className={`wsx-btn wsx-btn--sm${bizKind === 'contract' ? ' wsx-btn--primary' : ''}`} onClick={() => { setBizKind('contract'); setSelectedBiz(''); }}>关联合同</button>
              <button type="button" className={`wsx-btn wsx-btn--sm${bizKind === 'party' ? ' wsx-btn--primary' : ''}`} onClick={() => { setBizKind('party'); setSelectedBiz(''); }}>关联客户/供应商</button>
            </div>
            <select className="wsx-select" data-testid="attach-biz-select" value={selectedBiz} onChange={(e) => setSelectedBiz(e.target.value)}>
              <option value="">请选择…</option>
              {bizKind === 'contract'
                ? contractOptions.map((c) => <option key={c.id} value={c.id}>{c.title}{c.party_name ? `（${c.party_name}）` : ''} · {c.status}</option>)
                : partyOptions.map((p) => <option key={p.id} value={p.id}>{p.name}（{p.party_type === 'customer' ? '客户' : p.party_type === 'supplier' ? '供应商' : '客户兼供应商'}）</option>)}
            </select>
            <span className="wsx-field-hint">挂上后按数据库最新字段实时注入上下文，合同状态改了 AI 立刻知道。</span>
          </div>
        )}
        {tab === 'cap' && (
          <label className="wsx-field">
            <span>选择能力规范（instructions / checklist / SKILL 正文会自动带给 AI）</span>
            <select className="wsx-select" value={effectiveCapKey} onChange={(e) => setCapKey(e.target.value)}>
              {capList.length === 0 && <option value="">暂无可用的能力</option>}
              {capList.map((c) => <option key={c.capability_key} value={c.capability_key}>{c.name || c.capability_key}@{c.current_version}</option>)}
            </select>
          </label>
        )}

        <div className="wsx-dialog-actions">
          <button type="button" className="wsx-btn" onClick={onClose}>取消</button>
          <button type="button" className="wsx-btn wsx-btn--primary" data-testid="attach-submit-btn" disabled={busy} onClick={() => void submitAll()}>
            {busy ? '处理中…' : '确认挂上'}
          </button>
        </div>
      </div>
    </div>
  );
}
