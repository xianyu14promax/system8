import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from './api';
import { buildDeliveryDeskEntries, buildEntriesFromProjection, type DeliveryDeskEntry, type DeliveryProjectionPayload } from './deliverydesk';
import type {
  AccessScope,
  AgentInfo,
  AgentMessageListData,
  CapAcquireResult,
  CapAcquisition,
  CapDiscoveryFacets,
  CapDiscoveryItem,
  CapInstallation,
  CapUpdateCheck,
  CapUpdateRecord,
  CapVerificationRecord,
  CapabilityDetail,
  CapabilityDetailV2,
  CapabilitySummary,
  DiagnosticsResult,
  EventHealth,
  ExperienceItem,
  FeedbackCounts,
  FeedbackItem,
  HubMessageList,
  HubMessageSummary,
  KnowledgeCollection,
  KnowledgeDoc,
  KnowledgeDocMeta,
  KnowledgeSearchResult,
  MemoryItem,
  MetaInfo,
  MyCapabilityItem,
  Overview,
  PublishResult,
  PublisherCapabilityDetail,
  PublisherCapabilityItem,
  PublisherDraftDetail,
  PublisherFile,
  PublisherSourceClone,
  ResultDetail,
  ResultSummary,
  SendHubMessageInput,
  SessionInfo,
  SkillEntry,
  CreateTeamMemberInput,
  StandardEntry,
  TeamDirectory,
  TeamMember,
  TokenRow,
  ValidationResult,
  VerifyReport,
  CollabAgent,
  CollabCommand,
  Collaboration,
  CollabRun,
  DispatchGate,
  Workspace,
  WorkspaceAgent,
  WorkspaceAgentContext,
  WorkspaceArtifactVersion,
  WorkspaceBusiness,
  WorkspaceEventItem,
  WorkspaceHandoff,
  WorkspaceMessage,
  WorkspaceStep,
  WorkspaceSubmitResult,
  WorkspaceSummary,
  WorkspaceVerificationState,
} from './types';

const isAuthError = (error: unknown) => error instanceof ApiError && error.status === 401;

export function useSession() {
  return useQuery({
    queryKey: ['session'],
    queryFn: ({ signal }) => api.get<SessionInfo>('/api/v1/session', signal),
    retry: (count, error) => !isAuthError(error) && count < 1,
    staleTime: 30_000,
  });
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { username: string; password: string } | { token: string }) =>
      api.post<{ identity: SessionInfo['identity'] }>('/api/v1/session', input),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.del<{ logged_out: boolean }>('/api/v1/session'),
    onSuccess: () => queryClient.clear(),
  });
}

export function useOverview() {
  return useQuery({ queryKey: ['overview'], queryFn: ({ signal }) => api.get<Overview>('/api/v1/overview', signal) });
}

function adaptSummary(item: CapDiscoveryItem): CapabilitySummary {
  return {
    name: item.name,
    version: item.current_version,
    description: item.description,
    visibility: item.visibility,
    skills: item.skills,
    skill_count: item.skill_count,
    acquired: item.acquired
      ? { pack_name: item.capability_key, version: item.acquired.version, acquired_at: item.acquired.acquired_at, note: '' }
      : null,
  };
}

export function useCapabilities(query = '') {
  return useQuery({
    queryKey: ['capabilities', query],
    queryFn: async ({ signal }) => {
      const data = await api.get<{ total: number; items: CapDiscoveryItem[] }>(
        `/api/v1/capabilities?q=${encodeURIComponent(query)}`,
        signal,
      );
      return { total: data.total, items: data.items.map(adaptSummary) };
    },
  });
}

export function useCapability(name: string) {
  return useQuery({
    queryKey: ['capability', name],
    queryFn: ({ signal }) => api.get<CapabilityDetail>(`/api/v1/capabilities/${encodeURIComponent(name)}`, signal),
    enabled: Boolean(name),
  });
}

export function useSkills() {
  return useQuery({ queryKey: ['skills'], queryFn: ({ signal }) => api.get<{ total: number; items: SkillEntry[] }>('/api/v1/skills', signal) });
}

export function useSkillContent(pack: string, skill: string, enabled: boolean) {
  return useQuery({
    queryKey: ['skill-content', pack, skill],
    queryFn: ({ signal }) => api.get<{ name: string; title: string; path: string; content: string }>(
      `/api/v1/capabilities/${encodeURIComponent(pack)}/skills/${encodeURIComponent(skill)}`,
      signal,
    ),
    enabled: enabled && Boolean(pack && skill),
  });
}

export function useStandards() {
  return useQuery({ queryKey: ['standards'], queryFn: ({ signal }) => api.get<{ total: number; items: StandardEntry[] }>('/api/v1/standards', signal) });
}

export function useKnowledgeCollections() {
  return useQuery({
    queryKey: ['knowledge-collections'],
    queryFn: ({ signal }) => api.get<{ items: KnowledgeCollection[] }>('/api/v1/knowledge/collections', signal),
  });
}

export function useKnowledgeDocuments(collection = '') {
  return useQuery({
    queryKey: ['knowledge-documents', collection],
    queryFn: ({ signal }) => api.get<{ total: number; items: KnowledgeDocMeta[] }>(
      `/api/v1/knowledge/documents?collection=${encodeURIComponent(collection)}`,
      signal,
    ),
  });
}

export function useKnowledgeSearch(query: string, collection: string, mode: string, topK = 6, minScore = 0) {
  return useQuery({
    queryKey: ['knowledge-search', query, collection, mode, topK, minScore],
    queryFn: ({ signal }) => api.get<KnowledgeSearchResult>(
      `/api/v1/knowledge/search?q=${encodeURIComponent(query)}&collection=${encodeURIComponent(collection)}&mode=${mode}&top_k=${topK}&min_score=${minScore}`,
      signal,
    ),
    enabled: query.trim().length > 0,
  });
}

export function useKnowledgeDoc(docId: string) {
  return useQuery({
    queryKey: ['knowledge-doc', docId],
    queryFn: ({ signal }) => api.get<KnowledgeDoc>(`/api/v1/knowledge/documents/${encodeURIComponent(docId)}`, signal),
    enabled: Boolean(docId),
    // 文档不存在时不重试：直接落到「找不到这份文档」，不要停在骨架屏。
    retry: false,
  });
}

export function useMemory() {
  return useQuery({ queryKey: ['memory'], queryFn: ({ signal }) => api.get<{ items: MemoryItem[] }>('/api/v1/memory', signal) });
}

export function useResults(filters: { q?: string; acceptance?: string; visibility?: string }) {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.acceptance) params.set('acceptance', filters.acceptance);
  if (filters.visibility) params.set('visibility', filters.visibility);
  return useQuery({
    queryKey: ['results', filters],
    queryFn: ({ signal }) => api.get<{ total: number; items: ResultSummary[] }>(`/api/v1/results?${params.toString()}`, signal),
  });
}

export function useResult(id: string) {
  return useQuery({
    queryKey: ['result', id],
    queryFn: ({ signal }) => api.get<ResultDetail>(`/api/v1/results/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
  });
}

export function useVerify(id: string) {
  return useQuery({
    queryKey: ['verify', id],
    queryFn: ({ signal }) => api.get<VerifyReport>(`/api/v1/results/${encodeURIComponent(id)}/verify`, signal),
    enabled: Boolean(id),
  });
}

export function useExperiences() {
  return useQuery({ queryKey: ['experiences'], queryFn: ({ signal }) => api.get<{ items: ExperienceItem[] }>('/api/v1/experiences', signal) });
}

export function useTokens() {
  return useQuery({ queryKey: ['tokens'], queryFn: ({ signal }) => api.get<{ items: TokenRow[] }>('/api/v1/tokens', signal) });
}

export function useAgent() {
  return useQuery({ queryKey: ['agent'], queryFn: ({ signal }) => api.get<AgentInfo>('/api/v1/agent', signal), staleTime: 30_000 });
}

export function useAccessScope() {
  return useQuery({ queryKey: ['access-scope'], queryFn: ({ signal }) => api.get<AccessScope>('/api/v1/access-scope', signal) });
}

/** Agent 客户端授权（agent_authorizations 表）；只读列表，不触发本机扫描。 */
export type AgentAuthorizationRow = {
  client_key: string;
  state: 'missing' | 'active' | 'revoked' | 'expired';
  scopes: string[];
  data_scopes: string[];
  capabilities: string[];
  can_delegate: boolean;
  valid_until: string | null;
  revoked_at: string | null;
  updated_at: string | null;
};

export function useAgentAuthorizations() {
  return useQuery({
    queryKey: ['agent-authorizations'],
    queryFn: ({ signal }) => api.get<{ items: AgentAuthorizationRow[] }>('/api/v1/agent-authorizations', signal),
    staleTime: 30_000,
  });
}

export function useAudit(limit = 80) {
  return useQuery({
    queryKey: ['audit', limit],
    queryFn: ({ signal }) => api.get<{ items: Array<{ id: number; tool: string; ok: number; detail: string | null; created_at: string }> }>(`/api/v1/audit?limit=${limit}`, signal),
  });
}

export function useMeta() {
  return useQuery({ queryKey: ['meta'], queryFn: ({ signal }) => api.get<MetaInfo>('/api/v1/meta', signal) });
}

export function useDiagnostics() {
  return useMutation({
    mutationFn: (token: string) => api.post<DiagnosticsResult>('/api/v1/agent/diagnostics', token ? { token } : {}),
  });
}

export function useIssueToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { label: string; scopes: string[]; ttl_days: number }) => api.post<TokenRow & { token: string; warning: string }>('/api/v1/tokens', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tokens'] }),
  });
}

export function useRevokeToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<{ id: string; revoked_at: string; current_token: boolean }>(`/api/v1/tokens/${encodeURIComponent(id)}/revoke`),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useAcquireCapability() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, note }: { name: string; note?: string }) => api.post<{ pack_name: string; version: string; acquired_at: string }>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/acquire`,
      { note },
    ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useReleaseCapability() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.del<{ removed: number }>(`/api/v1/capabilities/${encodeURIComponent(name)}/acquire`),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useWriteMemory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ key, value, tags, source_ref, agent_id }: { key: string; value: string; tags: string[]; source_ref?: string; agent_id?: string }) => api.put<{ key: string; updated_at: string; tags: string[] }>(
      `/api/v1/memory/${encodeURIComponent(key)}`,
      { value, tags, source_ref: source_ref || undefined, agent_id: agent_id || undefined },
    ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['memory'] }),
  });
}

export function useDeleteMemory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => api.del<{ key: string; removed: number }>(`/api/v1/memory/${encodeURIComponent(key)}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['memory'] }),
  });
}

export function useDecision() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, decision, note, checklist_confirmed }: { id: string; decision: string; note: string; checklist_confirmed?: boolean }) => api.post<{ decision: string }>(
      `/api/v1/results/${encodeURIComponent(id)}/decision`,
      { decision, note, checklist_confirmed },
    ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useShare() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, visibility }: { id: string; visibility: string }) => api.post<{ id: string; visibility: string }>(
      `/api/v1/results/${encodeURIComponent(id)}/share`,
      { visibility },
    ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useRevokeSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ revoked: string }>(`/api/v1/sessions/${encodeURIComponent(id)}`),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useCreateExperience() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title, lesson, tags, visibility }: { id: string; title: string; lesson: string; tags: string[]; visibility: string }) => api.post<ExperienceItem>(
      `/api/v1/results/${encodeURIComponent(id)}/experience`,
      { title, lesson, tags, visibility },
    ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['experiences'] }),
  });
}

/* ---------- P3 能力中心 ---------- */

export interface DiscoverFilters {
  q?: string;
  category?: string;
  runtime?: string;
  status?: string;
  version?: string;
  acquired?: '' | '1' | '0';
}

function discoverParams(filters: DiscoverFilters): string {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.category) params.set('category', filters.category);
  if (filters.runtime) params.set('runtime', filters.runtime);
  if (filters.status) params.set('status', filters.status);
  if (filters.version) params.set('version', filters.version);
  if (filters.acquired) params.set('acquired', filters.acquired);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function useDiscoverCapabilities(filters: DiscoverFilters) {
  return useQuery({
    queryKey: ['cap-discover', filters],
    queryFn: ({ signal }) => api.get<{ total: number; items: CapDiscoveryItem[]; facets: CapDiscoveryFacets }>(
      `/api/v1/capabilities${discoverParams(filters)}`,
      signal,
    ),
  });
}

export interface CapDetailParams {
  version?: string;
  runtime?: string;
  runtimeVersion?: string;
  os?: string;
}

export function useCapabilityDetail(name: string, params: CapDetailParams = {}) {
  const search = new URLSearchParams();
  if (params.version) search.set('version', params.version);
  if (params.runtime) search.set('runtime', params.runtime);
  if (params.runtimeVersion) search.set('runtime_version', params.runtimeVersion);
  if (params.os) search.set('os', params.os);
  const qs = search.toString();
  return useQuery({
    queryKey: ['cap-detail', name, params],
    queryFn: ({ signal }) => api.get<CapabilityDetailV2>(
      `/api/v1/capabilities/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`,
      signal,
    ),
    enabled: Boolean(name),
  });
}

export function useMyCapabilities() {
  return useQuery({
    queryKey: ['cap-mine'],
    queryFn: ({ signal }) => api.get<{ total: number; items: MyCapabilityItem[] }>('/api/v1/capabilities/mine', signal),
  });
}

export function useCapabilityUpdates(name: string, from?: string) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  const qs = params.toString();
  return useQuery({
    queryKey: ['cap-updates', name, from ?? ''],
    queryFn: ({ signal }) => api.get<CapUpdateCheck>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/updates${qs ? `?${qs}` : ''}`,
      signal,
    ),
    enabled: Boolean(name),
  });
}

export function useCapabilityUpdateRecords() {
  return useQuery({
    queryKey: ['cap-update-records'],
    queryFn: ({ signal }) => api.get<{ items: CapUpdateRecord[] }>('/api/v1/capability-updates', signal),
  });
}

export function useVerifications(filters: { capability?: string; version?: string }) {
  const params = new URLSearchParams();
  if (filters.capability) params.set('capability', filters.capability);
  if (filters.version) params.set('version', filters.version);
  const qs = params.toString();
  return useQuery({
    queryKey: ['verifications', filters],
    queryFn: ({ signal }) => api.get<{ total: number; items: CapVerificationRecord[] }>(
      `/api/v1/verifications${qs ? `?${qs}` : ''}`,
      signal,
    ),
  });
}

export function useCapabilityInstallations(name: string) {
  return useQuery({
    queryKey: ['cap-installations', name],
    queryFn: ({ signal }) => api.get<{ items: CapInstallation[] }>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/installations`,
      signal,
    ),
    enabled: Boolean(name),
  });
}

export function useReportInstallation(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      version: string;
      agent_id: string;
      runtime: string;
      installation_status?: 'installed' | 'failed' | 'removed';
      evidence?: Record<string, unknown>;
    }) => api.post<CapInstallation>(`/api/v1/capabilities/${encodeURIComponent(name)}/installations`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['cap-installations', name] });
      void queryClient.invalidateQueries({ queryKey: ['cap-detail', name] });
    },
  });
}

export function useCapabilityVerifications(name: string) {  return useQuery({
    queryKey: ['cap-verifications', name],
    queryFn: ({ signal }) => api.get<{ items: CapVerificationRecord[] }>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/verifications`,
      signal,
    ),
    enabled: Boolean(name),
  });
}

function invalidateCapabilityCaches(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: ['cap-discover'] });
  void queryClient.invalidateQueries({ queryKey: ['cap-detail'] });
  void queryClient.invalidateQueries({ queryKey: ['cap-mine'] });
  void queryClient.invalidateQueries({ queryKey: ['cap-updates'] });
  void queryClient.invalidateQueries({ queryKey: ['cap-update-records'] });
}

export function useAcquireCapabilityV2() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, version, acceptPermissions, note }: {
      name: string;
      version?: string;
      acceptPermissions: boolean;
      note?: string;
    }) => api.post<CapAcquireResult>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/acquire`,
      { version, accept_permissions: acceptPermissions, note },
    ),
    onSuccess: () => invalidateCapabilityCaches(queryClient),
  });
}

export function useReleaseCapabilityV2() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.del<{ removed: number; revoked_at: string; message: string }>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/acquire`,
    ),
    onSuccess: () => invalidateCapabilityCaches(queryClient),
  });
}

export function useConfirmUpdate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, toVersion, decision, acceptPermissions, note }: {
      name: string;
      toVersion: string;
      decision: 'confirmed' | 'dismissed';
      acceptPermissions?: boolean;
      note?: string;
    }) => api.post<{ record: CapUpdateRecord; acquisition: CapAcquisition; message: string }>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/update`,
      { to_version: toVersion, decision, accept_permissions: acceptPermissions, note },
    ),
    onSuccess: () => invalidateCapabilityCaches(queryClient),
  });
}

/* ---------- P3.1 发布者工作台 ---------- */

function invalidatePublisherCaches(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: ['publisher-capabilities'] });
  void queryClient.invalidateQueries({ queryKey: ['publisher-capability'] });
  void queryClient.invalidateQueries({ queryKey: ['publisher-draft'] });
  void queryClient.invalidateQueries({ queryKey: ['publisher-feedback'] });
}

export function usePublisherCapabilities() {
  return useQuery({
    queryKey: ['publisher-capabilities'],
    queryFn: ({ signal }) => api.get<{ total: number; items: PublisherCapabilityItem[] }>(
      '/api/v1/publisher/capabilities',
      signal,
    ),
  });
}

export function usePublisherCapability(name: string) {
  return useQuery({
    queryKey: ['publisher-capability', name],
    queryFn: ({ signal }) => api.get<PublisherCapabilityDetail>(
      `/api/v1/publisher/capabilities/${encodeURIComponent(name)}`,
      signal,
    ),
    enabled: Boolean(name),
  });
}

export function usePublisherSource(name: string, version: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['publisher-source', name, version ?? ''],
    queryFn: ({ signal }) => api.get<PublisherSourceClone>(
      `/api/v1/publisher/capabilities/${encodeURIComponent(name)}/source${version ? `?version=${encodeURIComponent(version)}` : ''}`,
      signal,
    ),
    enabled: enabled && Boolean(name),
  });
}

export function usePublisherFeedback(name: string) {
  return useQuery({
    queryKey: ['publisher-feedback', name],
    queryFn: ({ signal }) => api.get<{ total: number; items: FeedbackItem[]; counts: FeedbackCounts }>(
      `/api/v1/publisher/capabilities/${encodeURIComponent(name)}/feedback`,
      signal,
    ),
    enabled: Boolean(name),
  });
}

export interface DraftCreateInput {
  version: string;
  manifest: Record<string, unknown>;
  files: PublisherFile[];
  note?: string;
}

export function useCreateDraft(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DraftCreateInput) => api.post<PublisherDraftDetail>(
      `/api/v1/publisher/capabilities/${encodeURIComponent(name)}/drafts`,
      input,
    ),
    onSuccess: () => invalidatePublisherCaches(queryClient),
  });
}

export function useDraft(id: string) {
  return useQuery({
    queryKey: ['publisher-draft', id],
    queryFn: ({ signal }) => api.get<PublisherDraftDetail>(
      `/api/v1/publisher/drafts/${encodeURIComponent(id)}`,
      signal,
    ),
    enabled: Boolean(id),
  });
}

export interface DraftUpdateInput {
  version?: string;
  manifest?: Record<string, unknown>;
  files?: PublisherFile[];
  note?: string;
}

export function useUpdateDraft(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DraftUpdateInput) => api.put<PublisherDraftDetail>(
      `/api/v1/publisher/drafts/${encodeURIComponent(id)}`,
      input,
    ),
    onSuccess: () => invalidatePublisherCaches(queryClient),
  });
}

export function useDiscardDraft(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.del<PublisherDraftDetail>(`/api/v1/publisher/drafts/${encodeURIComponent(id)}`),
    onSuccess: () => invalidatePublisherCaches(queryClient),
  });
}

export function useValidateDraft(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<ValidationResult>(`/api/v1/publisher/drafts/${encodeURIComponent(id)}/validate`),
    onSuccess: () => invalidatePublisherCaches(queryClient),
  });
}

export function usePublishDraft(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (acceptWarnings: boolean) => api.post<PublishResult>(
      `/api/v1/publisher/drafts/${encodeURIComponent(id)}/publish`,
      { accept_warnings: acceptWarnings },
    ),
    onSuccess: () => invalidatePublisherCaches(queryClient),
  });
}

export function useSetLifecycle(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ state, reason }: { state: 'published' | 'unpublished'; reason?: string }) => api.post<{
      lifecycle: { state: string; reason: string; updated_by: string | null; updated_at: string | null };
      message: string;
    }>(
      `/api/v1/publisher/capabilities/${encodeURIComponent(name)}/${state === 'unpublished' ? 'unpublish' : 'republish'}`,
      { reason },
    ),
    onSuccess: () => invalidatePublisherCaches(queryClient),
  });
}

export function useUpdateFeedbackStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status, note }: { id: string; status: 'submitted' | 'reviewed' | 'resolved'; note?: string }) => api.post<FeedbackItem>(
      `/api/v1/publisher/feedback/${encodeURIComponent(id)}/status`,
      { status, note },
    ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['publisher-feedback'] });
      void queryClient.invalidateQueries({ queryKey: ['feedback'] });
      void queryClient.invalidateQueries({ queryKey: ['cap-feedback'] });
    },
  });
}

/* ---------- P3.2 反馈（普通用户） ---------- */

export function useMyFeedback() {
  return useQuery({
    queryKey: ['feedback'],
    queryFn: ({ signal }) => api.get<{ total: number; items: FeedbackItem[]; counts: FeedbackCounts }>(
      '/api/v1/feedback',
      signal,
    ),
  });
}

export function useFeedbackDetail(id: string) {
  return useQuery({
    queryKey: ['feedback-detail', id],
    queryFn: ({ signal }) => api.get<FeedbackItem>(`/api/v1/feedback/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
  });
}

export function useCapabilityFeedback(name: string) {
  return useQuery({
    queryKey: ['cap-feedback', name],
    queryFn: ({ signal }) => api.get<{ items: FeedbackItem[] }>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/feedback`,
      signal,
    ),
    enabled: Boolean(name),
  });
}

export interface FeedbackSubmitInput {
  version?: string;
  kind: string;
  rating?: number | null;
  message: string;
}

export function useSubmitFeedback(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: FeedbackSubmitInput) => api.post<FeedbackItem>(
      `/api/v1/capabilities/${encodeURIComponent(name)}/feedback`,
      input,
    ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['cap-feedback', name] });
      void queryClient.invalidateQueries({ queryKey: ['feedback'] });
    },
  });
}

/* ---------- 工作空间 ---------- */

function invalidateWorkspace(queryClient: ReturnType<typeof useQueryClient>, id?: string) {
  void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
  void queryClient.invalidateQueries({ queryKey: ['threads'] });
  if (id) {
    void queryClient.invalidateQueries({ queryKey: ['workspace', id] });
    void queryClient.invalidateQueries({ queryKey: ['thread', 'meta', id] });
  }
}

export interface CreateWorkspaceInput {
  title: string;
  goal?: string;
  requirement?: string;
  capability_key?: string;
  capability_version?: string;
  artifact_name?: string;
  artifact_content?: string;
  visibility?: 'private' | 'team' | 'company';
  runtime?: { agent_id: string; runtime: string } | null;
  business?: WorkspaceBusiness | null;
  agents?: WorkspaceAgent[];
}

export function useWorkspaces() {
  return useQuery({
    queryKey: ['workspaces'],
    queryFn: ({ signal }) => api.get<{ items: WorkspaceSummary[] }>('/api/v1/workspaces', signal),
  });
}

export function useTeamMembers() {
  return useQuery({
    queryKey: ['team-members'],
    queryFn: ({ signal }) => api.get<TeamDirectory>('/api/v1/team/members', signal),
  });
}

export function useCreateTeamMember() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTeamMemberInput) => api.post<{ member: TeamMember }>('/api/v1/team/members', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['team-members'] }),
  });
}

export interface HubMessageQuery {
  box?: 'inbox' | 'sent';
  channel?: string;
  bucket?: string;
  unread?: boolean;
  q?: string;
}

export function useHubMessages(params: HubMessageQuery) {
  const search = new URLSearchParams();
  if (params.box) search.set('box', params.box);
  if (params.channel) search.set('channel', params.channel);
  if (params.bucket) search.set('bucket', params.bucket);
  if (params.unread) search.set('unread', '1');
  if (params.q) search.set('q', params.q);
  const suffix = search.toString();
  return useQuery({
    queryKey: ['hub-messages', 'list', params.box ?? 'inbox', params.channel ?? '', params.bucket ?? '', Boolean(params.unread), params.q ?? ''],
    queryFn: ({ signal }) => api.get<HubMessageList>(`/api/v1/messages${suffix ? `?${suffix}` : ''}`, signal),
    staleTime: 10_000,
    refetchInterval: 15_000,
  });
}

export function useHubSummary() {
  return useQuery({
    queryKey: ['hub-messages', 'summary'],
    queryFn: ({ signal }) => api.get<HubMessageSummary>('/api/v1/messages/summary', signal),
    staleTime: 15_000,
  });
}

export function useAgentMessages() {
  return useQuery({
    queryKey: ['agent-messages'],
    queryFn: ({ signal }) => api.get<AgentMessageListData>('/api/v1/agent-messages', signal),
    refetchInterval: 20_000,
  });
}

export function useResendAgentCommand() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ workspaceId, commandId }: { workspaceId: string; commandId: string }) =>
      api.post(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/commands/${encodeURIComponent(commandId)}/resend`, {}),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['agent-messages'] });
      queryClient.invalidateQueries({ queryKey: ['hub-messages'] });
      invalidateCollaboration(queryClient, variables.workspaceId);
    },
  });
}

export function useSendHubMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SendHubMessageInput) => api.post<{ item: unknown; recipient_name: string }>('/api/v1/messages', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['hub-messages'] }),
  });
}

export function useMarkHubMessageRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; read: boolean }) => api.post<{ id: string; read: boolean }>('/api/v1/messages/read', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['hub-messages'] }),
  });
}

export function useMarkAllHubMessagesRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { channel?: string; bucket?: string }) => api.post<{ updated: number; unread: number }>('/api/v1/messages/read-all', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['hub-messages'] }),
  });
}

export type PartyRow = {
  id: string;
  name: string;
  party_type: 'customer' | 'supplier' | 'both';
  legal_type: 'company' | 'individual' | 'partnership';
  group: string;
  territory: string;
  tax_id: string;
  owner_id: string;
  owner_name: string;
  disabled: boolean;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
};

export type ContractRow = {
  id: string;
  party_id: string;
  party_name?: string;
  party_type: string;
  title: string;
  status: 'unsigned' | 'active' | 'inactive' | 'cancelled';
  fulfilment_status: 'n/a' | 'unfulfilled' | 'partially' | 'fulfilled' | 'lapsed';
  start_date: string;
  end_date: string;
  is_signed: boolean;
  signee: string;
  signed_on: string;
  signed_ip: string;
  terms_hash: string;
  amended_from: string;
  created_by: string;
  created_by_name?: string;
  created_at: string;
};

export function useParties() {
  return useQuery({
    queryKey: ['parties'],
    queryFn: ({ signal }) => api.get<{ total: number; customers: number; suppliers: number; items: PartyRow[] }>('/api/v1/parties', signal),
  });
}

export type FieldChange = {
  event_id: string;
  seq: number;
  field: string;
  label: string;
  from: string;
  to: string;
  actor: string;
  actor_name: string;
  at: string;
};

export function useParty(id: string) {
  return useQuery({
    queryKey: ['party', id],
    queryFn: ({ signal }) => api.get<{
      party: PartyRow;
      contracts: ContractRow[];
      timeline: FieldChange[];
      created: { by: string; by_name: string; at: string };
    }>(`/api/v1/parties/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
  });
}

export function useCreateParty() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      name: string;
      party_type?: string;
      legal_type?: string;
      group?: string;
      territory?: string;
      tax_id?: string;
    }) => api.post<PartyRow>('/api/v1/parties', input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      queryClient.invalidateQueries({ queryKey: ['metrics'] });
    },
  });
}

export function useUpdateParty(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      name?: string;
      party_type?: string;
      legal_type?: string;
      group?: string;
      territory?: string;
      tax_id?: string;
      disabled?: boolean;
    }) => api.patch<{ data: { party: PartyRow } }>(`/api/v1/parties/${encodeURIComponent(id)}`, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      queryClient.invalidateQueries({ queryKey: ['party', id] });
      queryClient.invalidateQueries({ queryKey: ['metrics'] });
    },
  });
}

export function useCreateContract() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      title: string;
      party_id: string;
      status?: string;
      fulfilment_status?: string;
      start_date?: string;
      end_date?: string;
    }) => api.post<{ contract: ContractRow }>('/api/v1/contracts', input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contracts'] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      queryClient.invalidateQueries({ queryKey: ['party'] });
    },
  });
}

export function useUpdateContract(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      title?: string;
      status?: string;
      fulfilment_status?: string;
      start_date?: string;
      end_date?: string;
      signee?: string;
      signed_on?: string;
      is_signed?: boolean;
    }) => api.patch<{ data: { contract: ContractRow } }>(`/api/v1/contracts/${encodeURIComponent(id)}`, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contracts'] });
      queryClient.invalidateQueries({ queryKey: ['contract', id] });
      queryClient.invalidateQueries({ queryKey: ['party'] });
    },
  });
}

export function useContracts() {
  return useQuery({
    queryKey: ['contracts'],
    queryFn: ({ signal }) => api.get<{ total: number; items: ContractRow[] }>('/api/v1/contracts', signal),
  });
}

export function useContract(id: string) {
  return useQuery({
    queryKey: ['contract', id],
    queryFn: ({ signal }) => api.get<{
      contract: ContractRow;
      party: { id: string; name: string; party_type: string; owner_id: string; owner_name: string } | null;
      timeline: FieldChange[];
    }>(`/api/v1/contracts/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
  });
}

export function useWorkspace(id: string) {
  return useQuery({
    queryKey: ['workspace', id],
    queryFn: ({ signal }) => api.get<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
    refetchInterval: 4000,
    // 无权看或不存在时立刻给出错误，不做无意义的重试等白屏。
    retry: (count, error) => !(error instanceof ApiError && (error.status === 404 || error.status === 403)) && count < 1,
  });
}

export function useCreateWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateWorkspaceInput) => api.post<Workspace>('/api/v1/workspaces', input),
    onSuccess: (workspace) => {
      queryClient.setQueryData(['workspace', workspace.id], workspace);
      invalidateWorkspace(queryClient);
    },
  });
}

export function useUpdateWorkspace(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { title?: string; goal?: string; status?: string; visibility?: string; context?: Record<string, unknown> }) =>
      api.put<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}`, input),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useAddWorkspaceInput(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { kind: string; name: string; ref?: string; detail?: string; content?: string }) =>
      api.post<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}/inputs`, input),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useRemoveWorkspaceInput(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (inputId: string) =>
      api.del<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}/inputs/${encodeURIComponent(inputId)}`),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useSaveWorkspacePlan(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (steps: WorkspaceStep[]) => api.put<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}/plan`, { steps }),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useAddWorkspaceArtifact(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; kind?: string; content: string }) =>
      api.post<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}/artifacts`, input),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useUpdateWorkspaceArtifact(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ artifactId, content, name }: { artifactId: string; content?: string; name?: string }) =>
      api.put<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}`, { content, name }),
    onSuccess: () => {
      invalidateWorkspace(queryClient, id);
      // 产物改版会让已有验证结论失效，必须让验证状态和协作视图立即重算。
      void queryClient.invalidateQueries({ queryKey: ['ws-verification', id] });
      void queryClient.invalidateQueries({ queryKey: ['ws-collab', id] });
      // 版本清单页要立刻看到刚保存的新版本，而不是停在旧的一版。
      void queryClient.invalidateQueries({ queryKey: ['workspace-artifact-versions', id] });
    },
  });
}

export function useWorkspaceArtifactVersions(id: string, artifactId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['workspace-artifact-versions', id, artifactId ?? ''],
    queryFn: ({ signal }) => api.get<{ artifact: Workspace['artifacts'][number]; versions: WorkspaceArtifactVersion[] }>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId ?? '')}/versions`,
      signal,
    ),
    enabled: enabled && Boolean(id) && Boolean(artifactId),
  });
}

export function useRestoreWorkspaceArtifactVersion(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ artifactId, version, note }: { artifactId: string; version: number; note?: string }) =>
      api.post<Workspace>(
        `/api/v1/workspaces/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}/versions/${version}/restore`,
        { note },
      ),
    onSuccess: () => {
      invalidateWorkspace(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: ['workspace-artifact-versions', id] });
    },
  });
}

export function usePrepareWorkspace(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}/prepare`, {}),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useWorkspaceAgentContext(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ['workspace-agent-context', id],
    queryFn: ({ signal }) => api.get<WorkspaceAgentContext>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/agent-context`,
      signal,
    ),
    enabled: enabled && Boolean(id),
  });
}

export function useAddWorkspaceMessage(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { kind: 'note' | 'decision' | 'handoff'; content: string; meta?: Record<string, unknown> }) =>
      api.post<{ message: WorkspaceMessage; workspace: Workspace }>(`/api/v1/workspaces/${encodeURIComponent(id)}/messages`, input),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useLinkExecution(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { step_id: string; result_id: string; note?: string }) =>
      api.post<{ workspace: Workspace }>(`/api/v1/workspaces/${encodeURIComponent(id)}/executions`, input),
    onSuccess: () => invalidateWorkspace(queryClient, id),
  });
}

export function useSubmitWorkspace(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      artifact_ids: string[];
      visibility: string;
      acceptance_status: string;
      acceptance_note?: string;
      checklist: string[];
      summary?: string;
      notes?: string;
      override_verification?: boolean;
      override_note?: string;
    }) => api.post<WorkspaceSubmitResult>(`/api/v1/workspaces/${encodeURIComponent(id)}/submit`, input),
    onSuccess: () => {
      invalidateWorkspace(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: ['results'] });
      void queryClient.invalidateQueries({ queryKey: ['result'] });
    },
  });
}

export function useRevokeWorkspaceDelivery(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (deliveryId: string) =>
      api.post<Workspace>(`/api/v1/workspaces/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/revoke`, {}),
    onSuccess: () => {
      invalidateWorkspace(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: ['results'] });
      void queryClient.invalidateQueries({ queryKey: ['result'] });
    },
  });
}

/** 事件健康：每个工作 lag、最老未消费事件年龄、订阅清单与位点。 */
export function useEventHealth() {
  return useQuery({
    queryKey: ['events', 'health'],
    queryFn: ({ signal }) => api.get<EventHealth>('/api/v1/events/health', signal),
    staleTime: 10_000,
    refetchInterval: 30_000,
  });
}

/** 交付三件套的服务端投影（delivery-match 订阅者写的那张表）。 */
export function useDeliveryProjection() {
  return useQuery({
    queryKey: ['deliveries', 'projection'],
    queryFn: ({ signal }) => api.get<DeliveryProjectionPayload>('/api/v1/projections/deliveries', signal),
    staleTime: 15_000,
  });
}

/**
 * 交付中心读的是 workspace_deliveries：企业承认的那份交付。
 * 优先读服务端投影（事件驱动重算的那份）；投影读不到（未跑 relay / 接口不存在）
 * 才回落到客户端拼装。两条路共用同一套三件套口径，不做第二套解释。
 */
export function useDeliveryDesk() {
  const projection = useDeliveryProjection();
  const projectionReady = Boolean(projection.data?.ready);
  const workspaces = useWorkspaces();
  const results = useResults({});
  const withDeliveries = (workspaces.data?.items ?? []).filter((item) => item.delivery_count > 0);

  const details = useQueries({
    queries: withDeliveries.map((item) => ({
      queryKey: ['workspace', item.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get<Workspace>(`/api/v1/workspaces/${encodeURIComponent(item.id)}`, signal),
      staleTime: 15_000,
      enabled: !projectionReady,
    })),
  });

  const loaded = details
    .map((query) => query.data)
    .filter((item): item is Workspace => Boolean(item));
  const fallbackEntries: DeliveryDeskEntry[] = buildDeliveryDeskEntries(loaded, results.data?.items ?? []);
  const entries: DeliveryDeskEntry[] = projectionReady
    ? buildEntriesFromProjection(projection.data?.items ?? [], results.data?.items ?? [])
    : fallbackEntries;

  const fallbackError = workspaces.error ?? results.error ?? details.find((query) => query.error)?.error ?? null;

  const refetch = async () => {
    await Promise.all([
      projection.refetch(),
      workspaces.refetch(),
      results.refetch(),
      ...details.map((query) => query.refetch()),
    ]);
  };

  return {
    entries,
    workspaces: workspaces.data?.items ?? [],
    results: results.data?.items ?? [],
    projectionReady,
    source: projectionReady ? ('projection' as const) : ('client' as const),
    isLoading: projection.isLoading || (!projectionReady && (workspaces.isLoading || results.isLoading || details.some((query) => query.isLoading))),
    isError: projectionReady ? false : Boolean(fallbackError),
    error: fallbackError,
    refetch,
  };
}

export function useWorkspaceHandoff(id: string, stepId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['workspace-handoff', id, stepId ?? ''],
    queryFn: ({ signal }) => api.get<WorkspaceHandoff>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/handoff${stepId ? `?step_id=${encodeURIComponent(stepId)}` : ''}`,
      signal,
    ),
    enabled: enabled && Boolean(id),
  });
}

/* ---------- P4.2 多 Agent 协作 ---------- */

function invalidateCollaboration(queryClient: ReturnType<typeof useQueryClient>, id: string) {
  invalidateWorkspace(queryClient, id);
  void queryClient.invalidateQueries({ queryKey: ['ws-collab', id] });
  void queryClient.invalidateQueries({ queryKey: ['ws-verification', id] });
  void queryClient.invalidateQueries({ queryKey: ['ws-events', id] });
  // 心跳、策略、撤销都会改变派发判断，必须让四检重新从服务端取。
  void queryClient.invalidateQueries({ queryKey: ['ws-gate', id] });
}

export function useWorkspaceCollaboration(id: string) {
  return useQuery({
    queryKey: ['ws-collab', id],
    queryFn: ({ signal }) => api.get<Collaboration>(`/api/v1/workspaces/${encodeURIComponent(id)}/collaboration`, signal),
    enabled: Boolean(id),
    // 本地 Agent 的派发/心跳/回传/验证都由它自己在外部发起，页面必须轮询才能看到命令与事件变化。
    refetchInterval: 5000,
  });
}

export function useWorkspaceVerificationState(id: string, artifactIds: string[], enabled = true) {
  const ids = [...artifactIds].sort();
  return useQuery({
    queryKey: ['ws-verification', id, ids.join(',')],
    queryFn: ({ signal }) => api.get<WorkspaceVerificationState>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/verification-state${ids.length ? `?artifact_ids=${encodeURIComponent(ids.join(','))}` : ''}`,
      signal,
    ),
    enabled: enabled && Boolean(id),
    refetchInterval: 5000,
  });
}

export function useWorkspaceEvents(id: string, enabled = true) {
  return useQuery({
    queryKey: ['ws-events', id],
    queryFn: ({ signal }) => api.get<{ items: WorkspaceEventItem[]; stats: { count: number; last_seq: number } }>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/events?limit=80`,
      signal,
    ),
    enabled: enabled && Boolean(id),
    refetchInterval: 5000,
  });
}

export function useDispatchGate(id: string, nodeId: string, agentRowId: string, confirm: boolean) {
  return useQuery({
    queryKey: ['ws-gate', id, nodeId, agentRowId, confirm],
    queryFn: ({ signal }) => api.get<DispatchGate>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/dispatch-check?node_id=${encodeURIComponent(nodeId)}&agent_id=${encodeURIComponent(agentRowId)}${confirm ? '&confirm=1' : ''}`,
      signal,
    ),
    enabled: Boolean(id && nodeId && agentRowId),
    retry: false,
  });
}

export function useRegisterCollabAgent(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      name: string; role: string; agent_key?: string; agent_id?: string; runtime?: string;
      capabilities?: string[]; dispatch_policy?: string; note?: string;
    }) => api.post<CollabAgent>(`/api/v1/workspaces/${encodeURIComponent(id)}/agents`, input),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useUpdateCollabAgent(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ agentId, ...input }: {
      agentId: string; dispatch_policy?: string; capabilities?: string[]; runtime?: string;
    }) => api.put<CollabAgent>(`/api/v1/workspaces/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}`, input),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useRevokeCollabAgent(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) => api.del<CollabAgent>(`/api/v1/workspaces/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}`),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useHeartbeatAgent(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ agentId, runtime_version, host_label }: { agentId: string; runtime_version?: string; host_label?: string }) =>
      api.post<CollabAgent>(`/api/v1/workspaces/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}/heartbeat`, { runtime_version, host_label }),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useDispatchRun(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { node_id: string; agent_id: string; confirm_user_assent: boolean; note?: string; idempotency_key?: string }) =>
      api.post<{ duplicate: boolean; run: CollabRun; command: CollabCommand; gate: DispatchGate }>(
        `/api/v1/workspaces/${encodeURIComponent(id)}/dispatch`, input,
      ),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useReportRun(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, result_id, note, status, reason }: {
      runId: string; result_id?: string; note?: string; status?: 'completed' | 'failed'; reason?: string;
    }) => api.post<{ run: CollabRun; imported: unknown[] }>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/report`,
      { result_id, note, status, reason },
    ),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useHandoffRun(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, to_agent_id, reason, confirm_user_assent }: {
      runId: string; to_agent_id: string; reason?: string; confirm_user_assent?: boolean;
    }) => api.post<{ duplicate: boolean; run: CollabRun; handoff: unknown; command: CollabCommand | null }>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/handoff`,
      { to_agent_id, reason, confirm_user_assent: confirm_user_assent ?? true },
    ),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useSubmitRunVerification(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, verdict, checklist, note, evidence_result_id }: {
      runId: string;
      verdict: 'pass' | 'fail' | 'inconclusive';
      checklist: Array<{ item: string; passed: boolean; evidence?: string }>;
      note?: string;
      evidence_result_id?: string;
    }) => api.post<{ verification: { id: string; verdict: string; manifest: unknown[] }; run: CollabRun }>(
      `/api/v1/workspaces/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/verification`,
      { verdict, checklist, note, evidence_result_id },
    ),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function usePauseRun(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, note }: { runId: string; note?: string }) =>
      api.post<{ run: CollabRun }>(`/api/v1/workspaces/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/pause`, { note }),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useResumeRun(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ runId, note }: { runId: string; note?: string }) =>
      api.post<{ run: CollabRun }>(`/api/v1/workspaces/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/resume`, { note }),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useAckCommand(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ commandId, note }: { commandId: string; note?: string }) =>
      api.post<{ command: CollabCommand; duplicate: boolean }>(
        `/api/v1/workspaces/${encodeURIComponent(id)}/commands/${encodeURIComponent(commandId)}/ack`, { note },
      ),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

export function useResendCommand(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (commandId: string) =>
      api.post<CollabCommand>(`/api/v1/workspaces/${encodeURIComponent(id)}/commands/${encodeURIComponent(commandId)}/resend`, {}),
    onSuccess: () => invalidateCollaboration(queryClient, id),
  });
}

// ---------- Agent 连接（P5.1） ----------
export type AgentClientConnection = {
  status: string;
  connected_at: string | null;
  backup_path: string | null;
  config_sha256: string | null;
  last_verified_at: string | null;
  verify_ok: boolean | null;
  verify_detail: string | null;
  last_error: string | null;
};

export type AgentCapability = {
  key: string;
  label: string;
  status: 'supported' | 'partial' | 'unsupported' | 'unverified';
  note: string;
};

export type AgentAuthorization = {
  state: 'missing' | 'active' | 'revoked' | 'expired';
  scopes: string[];
  data_scopes: string[];
  capabilities: string[];
  budget_cents?: number;
  can_delegate: boolean;
  valid_until?: string | null;
  revoked_at?: string | null;
  updated_at?: string;
};

export type AgentClientItem = {
  key: string;
  name: string;
  vendor: string;
  installed: boolean;
  cli_path: string | null;
  version: string;
  version_error: string;
  config_path: string;
  config_exists: boolean;
  format: string;
  supports: { mcp: boolean; skills: boolean; hooks: boolean };
  capabilities: AgentCapability[];
  authorization: AgentAuthorization;
  system8: { configured: boolean; conflict: boolean; error: string };
  engine: string | null;
  status: string;
  connection: AgentClientConnection | null;
};

export type AgentClientsData = {
  mcp_url: string;
  token_env: string;
  adapters: Array<{ key: string; name: string; vendor: string; command: string; config_path: string; format: string; supports: { mcp: boolean; skills: boolean; hooks: boolean } }>;
  items: AgentClientItem[];
};

export type AgentDiffRow = { type: 'same' | 'add' | 'remove'; text: string };

export type AgentPreview = {
  key: string;
  name: string;
  file: string;
  format: string;
  exists: boolean;
  configured: boolean;
  conflict: boolean;
  conflict_reason: string;
  backup_path: string | null;
  preserved_note: string;
  token_note: string;
  diff: AgentDiffRow[];
};

export function useAgentClients() {
  return useQuery({
    queryKey: ['agent-clients'],
    queryFn: ({ signal }) => api.get<AgentClientsData>('/api/v1/agent-clients', signal),
    refetchInterval: 60000,
  });
}

/** 强制重扫：跳过 30s 只读缓存，重新探测安装与配置现状。 */
export function useForceScanAgentClients() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.get<AgentClientsData>('/api/v1/agent-clients?force=1'),
    onSuccess: (data) => {
      queryClient.setQueryData(['agent-clients'], data);
      queryClient.invalidateQueries({ queryKey: ['agent-client'] });
    },
  });
}

export function useAgentClient(key: string) {
  return useQuery({
    queryKey: ['agent-client', key],
    queryFn: ({ signal }) => api.get<{ preview: AgentPreview; connection: AgentClientConnection | null; authorization: AgentAuthorization }>(
      `/api/v1/agent-clients/${encodeURIComponent(key)}`, signal,
    ),
    enabled: Boolean(key),
  });
}

function useAgentInvalidate(key?: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ['agent-clients'] });
    if (key) queryClient.invalidateQueries({ queryKey: ['agent-client', key] });
  };
}

export function useConnectAgent(key: string) {
  const invalidate = useAgentInvalidate(key);
  return useMutation({
    mutationFn: () => api.post<{ ok: boolean; file: string; backup_path: string | null }>(
      `/api/v1/agent-clients/${encodeURIComponent(key)}/connect`, { confirm: true },
    ),
    onSuccess: invalidate,
  });
}

export function useDisconnectAgent(key: string) {
  const invalidate = useAgentInvalidate(key);
  return useMutation({
    mutationFn: () => api.post<{ ok: boolean }>(`/api/v1/agent-clients/${encodeURIComponent(key)}/disconnect`, {}),
    onSuccess: invalidate,
  });
}

export function useVerifyAgent(key: string) {
  const invalidate = useAgentInvalidate(key);
  return useMutation({
    mutationFn: (token: string) => api.post<{ ok: boolean; identity?: { id: string; team: string }; tool_count?: number; tools?: string[]; error?: string }>(
      `/api/v1/agent-clients/${encodeURIComponent(key)}/verify`, { token },
    ),
    onSuccess: invalidate,
  });
}

export function useAgentReadback(key: string) {
  return useMutation({
    mutationFn: (token: string) => api.post<{ supported: boolean; ok: boolean; recognized?: boolean; connected?: boolean; blocked?: boolean; detail: string; exit_code?: number }>(
      `/api/v1/agent-clients/${encodeURIComponent(key)}/readback`, { token },
    ),
  });
}

export function useAgentCapabilityProbe(key: string) {
  return useMutation({
    mutationFn: (token: string) => api.post<{
      ok: boolean;
      count?: number;
      packs?: Array<{ name: string; version: string; skills: string[] }>;
      install_state?: string;
      client_install_state?: string;
      load_state?: string;
      error?: string;
    }>(`/api/v1/agent-clients/${encodeURIComponent(key)}/capabilities/probe`, { token }),
  });
}

export function useAgentAuthorization(key: string) {
  const invalidate = useAgentInvalidate(key);
  const save = useMutation({
    mutationFn: (input: {
      scopes: string[];
      data_scopes: string[];
      capabilities: string[];
      budget_cents: number;
      can_delegate: boolean;
      valid_until: string | null;
    }) => api.put<AgentAuthorization>(`/api/v1/agent-clients/${encodeURIComponent(key)}/authorization`, input),
    onSuccess: invalidate,
  });
  const revoke = useMutation({
    mutationFn: () => api.post<AgentAuthorization>(`/api/v1/agent-clients/${encodeURIComponent(key)}/authorization/revoke`, {}),
    onSuccess: invalidate,
  });
  return { save, revoke };
}

// ---------- 队内协作：成员 / 分工 / 交接 ----------

export type MemberRow = {
  workspace_id: string;
  person_id: string;
  name: string;
  role: 'owner' | 'contributor' | 'reviewer' | 'observer';
  added_by: string;
  added_by_name: string;
  added_at: string;
};

export type AssignmentRow = {
  id: string;
  workspace_id: string;
  title: string;
  assignee_id: string;
  assignee_name: string;
  requirement: string;
  due_at: string;
  status: 'open' | 'working' | 'submitted' | 'accepted' | 'rejected';
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  latest_handoff: { id: string; status: string; created_at: string } | null;
  workspace_title?: string;
};

export type HandoffRow = {
  id: string;
  workspace_id: string;
  workspace_title: string;
  assignment_id: string;
  assignment_title: string;
  from_person: string;
  from_name: string;
  to_person: string;
  to_name: string;
  artifact_version_id: string;
  artifact_id: string;
  artifact_name: string;
  artifact_version: number;
  artifact_sha256: string;
  artifact_size: number;
  artifact_created_at: string;
  note: string;
  status: 'pending' | 'accepted' | 'rejected';
  decided_by: string;
  decided_by_name: string;
  decided_at: string;
  reject_reason: string;
  created_at: string;
  artifact_content?: string;
};

export function useWorkspaceMembers(id: string) {
  return useQuery({
    queryKey: ['workspace-members', id],
    queryFn: ({ signal }) => api.get<{ items: MemberRow[] }>(`/api/v1/workspaces/${encodeURIComponent(id)}/members`, signal),
    enabled: Boolean(id),
  });
}

export function useAddWorkspaceMember(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { person_id: string; role: string }) =>
      api.post<MemberRow>(`/api/v1/workspaces/${encodeURIComponent(id)}/members`, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-members', id] });
      queryClient.invalidateQueries({ queryKey: ['workspace-collaboration', id] });
      queryClient.invalidateQueries({ queryKey: ['team-members'] });
    },
  });
}

export function useRemoveWorkspaceMember(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (personId: string) =>
      api.del<{ workspace_id: string; person_id: string; removed: boolean }>(
        `/api/v1/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(personId)}`,
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-members', id] });
      queryClient.invalidateQueries({ queryKey: ['workspace-collaboration', id] });
      queryClient.invalidateQueries({ queryKey: ['team-members'] });
    },
  });
}

export type AutomationRule = {
  id: string;
  name: string;
  trigger_event: string;
  trigger_label: string;
  condition: { visibility?: string };
  action_type: string;
  action_label: string;
  action_config: { person_id?: string; role?: string };
  enabled: boolean;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  run_count: number;
  last_run_at: string | null;
  last_status: string;
  last_summary: string;
};

export type AutomationRun = {
  id: string;
  rule_id: string;
  rule_name: string;
  workspace_id: string;
  workspace_title: string;
  event_id: string;
  event_seq: number;
  trigger_event: string;
  trigger_label: string;
  action_type: string;
  action_label: string;
  status: 'done' | 'skipped' | 'failed' | string;
  summary: string;
  created_at: string;
};

export type AutomationRulesData = {
  can_manage: boolean;
  triggers: Array<{ key: string; label: string }>;
  actions: Array<{ key: string; label: string }>;
  totals: { rules: number; enabled: number; runs: number; last_run_at: string | null };
  items: AutomationRule[];
};

export function useAutomationRules() {
  return useQuery({
    queryKey: ['automation', 'rules'],
    queryFn: ({ signal }) => api.get<AutomationRulesData>('/api/v1/automation/rules', signal),
  });
}

export function useCreateAutomationRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      name: string;
      trigger_event: string;
      condition?: { visibility?: string };
      action_type: string;
      action_config?: { person_id?: string; role?: string };
    }) => api.post<AutomationRule>('/api/v1/automation/rules', input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['automation'] }),
  });
}

export function useUpdateAutomationRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: {
      id: string;
      enabled?: boolean;
      name?: string;
      trigger_event?: string;
      condition?: { visibility?: string };
      action_type?: string;
      action_config?: { person_id?: string; role?: string };
    }) =>
      api.patch<AutomationRule>(`/api/v1/automation/rules/${encodeURIComponent(id)}`, input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['automation'] }),
  });
}

export function useDeleteAutomationRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.del<{ id: string; deleted: boolean }>(`/api/v1/automation/rules/${encodeURIComponent(id)}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['automation'] }),
  });
}

export function useAutomationRuns() {
  return useQuery({
    queryKey: ['automation', 'runs'],
    queryFn: ({ signal }) => api.get<{ items: AutomationRun[]; total: number }>('/api/v1/automation/runs?limit=50', signal),
    refetchInterval: 8_000,
  });
}

export function useWorkspaceAssignments(id: string) {
  return useQuery({
    queryKey: ['workspace-assignments', id],
    queryFn: ({ signal }) => api.get<{ items: AssignmentRow[] }>(`/api/v1/workspaces/${encodeURIComponent(id)}/assignments`, signal),
    enabled: Boolean(id),
  });
}

export function useCreateAssignment(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { title: string; assignee_id: string; requirement?: string; due_at?: string }) =>
      api.post<AssignmentRow>(`/api/v1/workspaces/${encodeURIComponent(id)}/assignments`, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-assignments', id] });
      queryClient.invalidateQueries({ queryKey: ['my-assignments'] });
    },
  });
}

export function useUpdateAssignment(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { assignmentId: string; status?: string; title?: string; assignee_id?: string; requirement?: string; due_at?: string }) =>
      api.patch<AssignmentRow>(`/api/v1/workspaces/${encodeURIComponent(id)}/assignments/${encodeURIComponent(input.assignmentId)}`, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['workspace-assignments', id] });
      queryClient.invalidateQueries({ queryKey: ['my-assignments'] });
    },
  });
}

export function useMyAssignments() {
  return useQuery({
    queryKey: ['my-assignments'],
    queryFn: ({ signal }) => api.get<{ items: AssignmentRow[] }>('/api/v1/assignments?assignee=me', signal),
  });
}

export function useHandoffs(box: 'inbox' | 'outbox' = 'inbox', status = '') {
  return useQuery({
    queryKey: ['handoffs', box, status],
    queryFn: ({ signal }) => api.get<{ items: HandoffRow[]; box: string }>(
      `/api/v1/handoffs?box=${box}${status ? `&status=${status}` : ''}`,
      signal,
    ),
  });
}

export function useHandoff(id: string) {
  return useQuery({
    queryKey: ['handoff', id],
    queryFn: ({ signal }) => api.get<{
      handoff: HandoffRow;
      assignment: AssignmentRow | null;
      events: Array<{ seq: number; event_type: string; actor: string; actor_name: string; payload: Record<string, unknown>; created_at: string }>;
    }>(`/api/v1/handoffs/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
  });
}

export function useCreateHandoff() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { workspace_id: string; to_person: string; artifact_version_id: string; assignment_id?: string; note?: string }) =>
      api.post<HandoffRow>('/api/v1/handoffs', input),
    onSuccess: (row) => {
      queryClient.invalidateQueries({ queryKey: ['handoffs'] });
      queryClient.invalidateQueries({ queryKey: ['workspace-handoffs', row.workspace_id] });
      queryClient.invalidateQueries({ queryKey: ['workspace-assignments', row.workspace_id] });
      queryClient.invalidateQueries({ queryKey: ['my-assignments'] });
    },
  });
}

export function useDecideHandoff() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; decision: 'accept' | 'reject'; reject_reason?: string }) =>
      api.patch<HandoffRow>(`/api/v1/handoffs/${encodeURIComponent(input.id)}`, { decision: input.decision, reject_reason: input.reject_reason }),
    onSuccess: (row) => {
      queryClient.invalidateQueries({ queryKey: ['handoffs'] });
      queryClient.invalidateQueries({ queryKey: ['handoff', row.id] });
      if (row.workspace_id) {
        queryClient.invalidateQueries({ queryKey: ['workspace-handoffs', row.workspace_id] });
        queryClient.invalidateQueries({ queryKey: ['workspace-assignments', row.workspace_id] });
      }
      queryClient.invalidateQueries({ queryKey: ['my-assignments'] });
      queryClient.invalidateQueries({ queryKey: ['metrics'] });
    },
  });
}

// ---------- 数据中台：指标（所有数字只从接口来，前端不自己算） ----------

export type MetricBasis = {
  type: string;
  id: string;
  label: string;
  status?: string;
  at?: string;
  to: string;
  note?: string;
};

export type MetricItem = {
  id: string;
  name: string;
  kind: 'atomic' | 'derived' | 'composite';
  definition: string;
  unit: string;
  owner: string;
  refresh: string;
  depends_on: string[];
  value: number;
  as_of: string;
  delta: { available: boolean; diff?: number; prev_value?: number; prev_at?: string; reason?: string };
  basis_count: number;
  drill_to: string;
};

export type MetricQualityRule = {
  id: string;
  name: string;
  kind: string;
  kind_label: string;
  target_type: string;
  target_type_label: string;
  target_id: string;
  target_name: string;
  target_href: string;
  enabled: boolean;
  run_count: number;
  last_run: { status: string; detail: string; observed: string; triggered_by: string; ran_at: string } | null;
};

export type MetricQualityPayload = { rules: MetricQualityRule[] };

export type MetricDetailPayload = {
  metric: MetricItem;
  favorite?: boolean;
  basis: MetricBasis[];
  sources: Array<{ table: string; rows: number; note: string }>;
  calls: Array<{ person_id: string; value: number; basis_hash: string; source: string; called_at: string }>;
  checks: Array<{ name: string; kind: string; status: string; detail: string; ran_at: string }>;
  quality?: MetricQualityPayload;
  history: Array<{ value: number; computed_at: string; as_of: string }>;
  caller: string;
};

export function useMetrics() {
  return useQuery({
    queryKey: ['metrics'],
    queryFn: ({ signal }) => api.get<{ items: MetricItem[]; caller: string }>('/api/v1/metrics', signal),
  });
}

export function useMetric(name: string) {
  return useQuery({
    queryKey: ['metric', name],
    queryFn: ({ signal }) => api.get<MetricDetailPayload>(`/api/v1/metrics/${encodeURIComponent(name)}`, signal),
    enabled: Boolean(name),
  });
}

export function useMetricQuery(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{
      metric_id: string;
      name: string;
      value: number;
      unit: string;
      definition: string;
      definition_version: string;
      as_of: string;
      computed_at: string;
      basis: MetricBasis[];
      basis_hash: string;
      call_id: string;
    }>(`/api/v1/metrics/${encodeURIComponent(name)}/query`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['metric', name] });
      queryClient.invalidateQueries({ queryKey: ['metrics'] });
    },
  });
}

export function useMetricCheck(name: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ status: string; detail: string; conflict: boolean }>(`/api/v1/metrics/${encodeURIComponent(name)}/check`, {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['metric', name] }),
  });
}

export function useDataTables() {
  return useQuery({
    queryKey: ['data-tables'],
    queryFn: ({ signal }) => api.get<{ items: Array<{ name: string; rows: number; fields: number; pk: string[]; last_write: string }> }>('/api/v1/data/tables', signal),
  });
}

export function useWorkspaceHandoffs(workspaceId: string) {
  return useQuery({
    queryKey: ['workspace-handoffs', workspaceId],
    queryFn: ({ signal }) => api.get<{ items: HandoffRow[]; box: string }>(
      `/api/v1/handoffs?workspace=${encodeURIComponent(workspaceId)}`,
      signal,
    ),
    enabled: Boolean(workspaceId),
  });
}

export type HermesSessionItem = {
  client: 'claude-code' | 'codex' | 'hermes' | 'opencode' | 'workbuddy' | 'openclaw';
  client_name: string;
  session_id: string;
  title: string;
  cwd: string;
  model: string;
  updated_at: string;
  size: number;
  archived?: boolean;
};

export type HermesLink = {
  linked: boolean;
  client?: string;
  client_name?: string;
  session_id?: string;
  byte_offset?: number;
  auto_sync?: boolean;
  synced_at?: string;
};

export type HermesSyncResult = {
  client: string;
  client_name: string;
  session_id: string;
  session_title?: string;
  added: { user: number; agent: number; tool: number; total: number };
  auto_sync: boolean;
  synced_at: string;
  linked: HermesLink;
};

export function useHermesSessions(enabled = true) {
  return useQuery({
    queryKey: ['hermes-sessions'],
    queryFn: ({ signal }) => api.get<{ items: HermesSessionItem[] }>('/api/v1/hermes/sessions', signal),
    enabled,
  });
}

export function useWorkspaceHermes(id: string) {
  return useQuery({
    queryKey: ['ws-hermes', id],
    queryFn: ({ signal }) => api.get<HermesLink>(`/api/v1/workspaces/${encodeURIComponent(id)}/hermes`, signal),
    enabled: Boolean(id),
  });
}

export function useSyncWorkspaceHermes(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { client?: string; session_id?: string; auto_sync?: boolean }) =>
      api.post<HermesSyncResult>(`/api/v1/workspaces/${encodeURIComponent(id)}/hermes/sync`, input),
    onSuccess: (data) => {
      queryClient.setQueryData(['ws-hermes', id], data.linked);
      if (data.added.total > 0) {
        invalidateWorkspace(queryClient, id);
        void queryClient.invalidateQueries({ queryKey: ['ws-events', id] });
      }
    },
  });
}

export function useSetWorkspaceHermesAutoSync(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (auto_sync: boolean) =>
      api.patch<HermesLink>(`/api/v1/workspaces/${encodeURIComponent(id)}/hermes`, { auto_sync }),
    onSuccess: (data) => {
      queryClient.setQueryData(['ws-hermes', id], data);
    },
  });
}

// ---------- 本地服务 / 共享供应商 ----------

export type GatewayProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';

export type GatewayKeyHint = { id: string; hint: string };

export type GatewayAccount = {
  id: string;
  label: string;
  plan: string;
  expires_at: string | null;
  quota_total: number;
  quota_used: number;
  enabled: boolean;
  has_refresh_token: boolean;
  status: 'active' | 'expired' | 'exhausted' | 'disabled';
  last_used_at: string | null;
  created_at: string | null;
};

export type GatewayProvider = {
  id: string;
  name: string;
  protocol: GatewayProtocol;
  protocol_label: string;
  base_url: string;
  models: string[];
  enabled: boolean;
  key_policy: 'sticky' | 'rotate';
  rpm_limit: number;
  input_price: number;
  output_price: number;
  keys: GatewayKeyHint[];
  key_count: number;
  accounts: GatewayAccount[];
  account_count: number;
  active_account_count: number;
  has_key: boolean;
  models_checked_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  today_calls?: number;
};

export type GatewayGroupStrategy = 'sequential' | 'round_robin' | 'weighted' | 'quota' | 'speed' | 'manual';

export type GatewayGroupMember = {
  provider_id: string;
  model: string;
  weight: number;
  enabled?: boolean;
};

export type GatewayGroup = {
  id: string;
  name: string;
  model_ref: string;
  strategy: GatewayGroupStrategy;
  strategy_label: string;
  sticky: 'session' | 'cache';
  hidden: boolean;
  members: GatewayGroupMember[];
  member_count: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

export type GatewayProviderTestResult = {
  ok: boolean;
  http_status: number;
  status_code: number;
  ttft_ms: number | null;
  duration_ms: number;
  model: string;
  protocol: string;
  url: string;
  credential_kind: 'api_key' | 'oauth';
  error_excerpt: string | null;
};

export type GatewayAssetKind = 'mcp' | 'prompt' | 'skill';

export type GatewayAssetConfig = {
  transport?: 'http' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
};

export type GatewayAssetSync = {
  client_key: string;
  target_path: string | null;
  detail: string;
  synced_at: string;
};

export type GatewayAsset = {
  id: string;
  kind: GatewayAssetKind;
  name: string;
  slug: string;
  description: string;
  config: GatewayAssetConfig;
  content: string;
  enabled: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  syncs: GatewayAssetSync[];
};

export type GatewayAssetClient = {
  key: string;
  name: string;
  supports: { mcp: boolean; prompt: boolean; skill: boolean };
};

export type GatewayAssetOutcome = {
  client_key: string;
  ok: boolean;
  code?: string;
  message?: string;
  target?: string;
  backup_path?: string | null;
  detail?: string;
};

export type GatewayBackupSummary = {
  providers: number;
  groups: number;
  assets: number;
  synced_outputs: number;
};

export type GatewayBackup = {
  id: string;
  label: string;
  filename: string;
  size: number;
  sha256: string;
  summary: GatewayBackupSummary;
  created_by: string | null;
  created_at: string;
  blob?: string;
};

export type GatewayBinding = {
  model: string;
  provider_id: string | null;
  provider_name: string | null;
  config_path: string | null;
  backup_path: string | null;
  config_sha256: string | null;
  token_hint: string | null;
  connected_at: string | null;
  config_changed: boolean;
};

export type GatewayAgent = {
  key: string;
  name: string;
  vendor: string;
  installed: boolean;
  version: string;
  config_path: string;
  config_exists: boolean;
  supported: boolean;
  mode: 'gateway' | 'direct';
  label: string;
  direct_provider: string;
  direct_model: string;
  binding: GatewayBinding | null;
};

export type GatewayRequestRow = {
  id: number;
  agent: string;
  path: string;
  request_model: string;
  provider_id: string | null;
  provider_name: string | null;
  upstream_model: string | null;
  protocol_in: string | null;
  protocol_upstream: string | null;
  status: 'ok' | 'error';
  http_status: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost_cny: number | null;
  failovers: number;
  duration_ms: number | null;
  ttft_ms: number | null;
  session_key: string | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  attempts: Array<{
    provider_id?: string;
    provider_name?: string;
    upstream_model?: string;
    protocol?: string;
    status?: string;
    http_status?: number | null;
    code?: string | null;
    message?: string | null;
    error?: string | null;
    duration_ms?: number | null;
  }>;
  model_group_id: string | null;
  error: string | null;
  created_at: string;
};

export type GatewayOverview = {
  gateway: {
    base_url: string;
    token_hint: string;
    key_policy: 'sticky' | 'rotate';
    disable_on_auth_error: boolean;
    recent_calls: number;
    recent_failovers: number;
    cooldown_keys: number;
    breaker_open: number;
  };
  today: {
    calls: number;
    success_rate: number | null;
    tokens: number | null;
    cost_cny: number | null;
  };
  agents: GatewayAgent[];
  providers: GatewayProvider[];
  groups: GatewayGroup[];
  requests: GatewayRequestRow[];
  protocols: Array<{ key: string; label: string }>;
};

export type GatewayDiffRow = { type: 'same' | 'add' | 'remove'; text: string };

export type GatewayAgentPreview = {
  key: string;
  name: string;
  file: string;
  exists: boolean;
  configured: boolean;
  backup_path: string | null;
  preserved_note: string;
  token_note: string;
  model: string;
  gateway_url: string;
  diff: GatewayDiffRow[];
};

export type GatewayDisconnectPreview = {
  key: string;
  file: string;
  backup_path: string | null;
  changed: boolean;
  restore_mode?: 'backup' | 'field-level' | 'strip';
  diff: GatewayDiffRow[];
};

export type GatewayProviderInput = {
  name: string;
  protocol: GatewayProtocol;
  base_url: string;
  models: string[] | string;
  api_key?: string;
  enabled?: boolean;
  key_policy?: 'sticky' | 'rotate';
  rpm_limit?: number;
  input_price?: number;
  output_price?: number;
};

function invalidateGateway(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: ['gateway'] });
}

export function useGatewayOverview() {
  return useQuery({
    queryKey: ['gateway', 'overview'],
    queryFn: ({ signal }) => api.get<GatewayOverview>('/api/v1/gateway/overview', signal),
    refetchInterval: 15000,
  });
}

export function useSaveGatewayProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id?: string; provider: GatewayProviderInput }) =>
      input.id
        ? api.put<GatewayProvider>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}`, input.provider)
        : api.post<GatewayProvider>('/api/v1/gateway/providers', input.provider),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useToggleGatewayProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) =>
      api.post<GatewayProvider>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}/enabled`, { enabled: input.enabled }),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useDeleteGatewayProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: boolean }>(`/api/v1/gateway/providers/${encodeURIComponent(id)}`),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useAddGatewayKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; api_key: string }) =>
      api.post<GatewayProvider>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}/keys`, { api_key: input.api_key }),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useRemoveGatewayKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; keyId: string }) =>
      api.del<GatewayProvider>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}/keys/${encodeURIComponent(input.keyId)}`),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useDiscoverGatewayModels() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.post<{ provider: GatewayProvider; count: number; added: string[]; removed: string[] }>(
        `/api/v1/gateway/providers/${encodeURIComponent(id)}/models/discover`, {},
      ),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useGatewayAgentPreview(key: string, model: string) {
  return useQuery({
    queryKey: ['gateway', 'agent-preview', key, model],
    queryFn: ({ signal }) => api.get<GatewayAgentPreview>(
      `/api/v1/gateway/agents/${encodeURIComponent(key)}/preview?model=${encodeURIComponent(model)}`, signal,
    ),
    enabled: Boolean(key && model),
    retry: false,
  });
}

export function useConnectGatewayAgent(key: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (model: string) =>
      api.post<{ ok: boolean; file: string; model: string; status: string }>(
        `/api/v1/gateway/agents/${encodeURIComponent(key)}/connect`, { confirm: true, model },
      ),
    onSuccess: () => {
      invalidateGateway(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['agent-clients'] });
    },
  });
}

export function useGatewayDisconnectPreview(key: string, enabled: boolean) {
  return useQuery({
    queryKey: ['gateway', 'disconnect-preview', key],
    queryFn: ({ signal }) => api.get<GatewayDisconnectPreview>(
      `/api/v1/gateway/agents/${encodeURIComponent(key)}/disconnect-preview`, signal,
    ),
    enabled: Boolean(key && enabled),
    retry: false,
  });
}

export function useDisconnectGatewayAgent(key: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean; file: string; status: string }>(
        `/api/v1/gateway/agents/${encodeURIComponent(key)}/disconnect`, { force: true },
      ),
    onSuccess: () => {
      invalidateGateway(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['agent-clients'] });
    },
  });
}

export function useRotateGatewayToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ token_hint: string }>('/api/v1/gateway/token/rotate', {}),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useGatewayRequests(enabled: boolean) {
  return useQuery({
    queryKey: ['gateway', 'requests'],
    queryFn: ({ signal }) => api.get<{ items: GatewayRequestRow[] }>('/api/v1/gateway/requests?limit=100', signal),
    enabled,
  });
}

export function useTestGatewayProvider() {
  return useMutation({
    mutationFn: (input: { id: string; model?: string }) =>
      api.post<GatewayProviderTestResult>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}/test`, { model: input.model ?? '' }),
  });
}

export function useAddGatewayAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      id: string;
      account: {
        label?: string;
        plan?: string;
        access_token: string;
        refresh_token?: string;
        expires_at?: string | null;
        quota_total?: number;
        quota_used?: number;
      };
    }) => api.post<GatewayProvider>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}/accounts`, input.account),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useUpdateGatewayAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; accountId: string; patch: Partial<Pick<GatewayAccount, 'label' | 'plan' | 'enabled' | 'quota_total' | 'quota_used' | 'expires_at'>> }) =>
      api.patch<GatewayProvider>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}/accounts/${encodeURIComponent(input.accountId)}`, input.patch),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useRemoveGatewayAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; accountId: string }) =>
      api.del<GatewayProvider>(`/api/v1/gateway/providers/${encodeURIComponent(input.id)}/accounts/${encodeURIComponent(input.accountId)}`),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useSaveGatewayGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id?: string; group: { name: string; strategy: GatewayGroupStrategy; sticky: 'session' | 'cache'; hidden: boolean; members: GatewayGroupMember[] } }) =>
      input.id
        ? api.put<GatewayGroup>(`/api/v1/gateway/groups/${encodeURIComponent(input.id)}`, input.group)
        : api.post<GatewayGroup>('/api/v1/gateway/groups', input.group),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useDeleteGatewayGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: boolean }>(`/api/v1/gateway/groups/${encodeURIComponent(id)}`),
    onSuccess: () => invalidateGateway(queryClient),
  });
}

export function useGatewayAssets(enabled: boolean) {
  return useQuery({
    queryKey: ['gateway', 'assets'],
    queryFn: ({ signal }) => api.get<{ items: GatewayAsset[]; clients: GatewayAssetClient[] }>('/api/v1/gateway/assets', signal),
    enabled,
  });
}

export function useSaveGatewayAsset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      id?: string;
      asset: {
        kind: GatewayAssetKind;
        name: string;
        description: string;
        config?: GatewayAssetConfig;
        content?: string;
        enabled?: boolean;
      };
    }) => input.id
      ? api.put<GatewayAsset>(`/api/v1/gateway/assets/${encodeURIComponent(input.id)}`, input.asset)
      : api.post<GatewayAsset>('/api/v1/gateway/assets', input.asset),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['gateway', 'assets'] });
      invalidateGateway(queryClient);
    },
  });
}

export function useDeleteGatewayAsset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: boolean }>(`/api/v1/gateway/assets/${encodeURIComponent(id)}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['gateway', 'assets'] });
      invalidateGateway(queryClient);
    },
  });
}

export function useSyncGatewayAsset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; clients: string[] }) =>
      api.post<{ asset: GatewayAsset; outcomes: GatewayAssetOutcome[] }>(`/api/v1/gateway/assets/${encodeURIComponent(input.id)}/sync`, { clients: input.clients }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['gateway', 'assets'] });
      invalidateGateway(queryClient);
    },
  });
}

export function useUnsyncGatewayAsset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; client?: string }) =>
      api.post<{ asset: GatewayAsset; outcomes: GatewayAssetOutcome[] }>(`/api/v1/gateway/assets/${encodeURIComponent(input.id)}/unsync`, input.client ? { client: input.client } : {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['gateway', 'assets'] });
      invalidateGateway(queryClient);
    },
  });
}

export function useGatewayBackups(enabled: boolean) {
  return useQuery({
    queryKey: ['gateway', 'backups'],
    queryFn: ({ signal }) => api.get<{ items: GatewayBackup[] }>('/api/v1/gateway/backups', signal),
    enabled,
  });
}

export function useCreateGatewayBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { label: string; passphrase: string }) => api.post<GatewayBackup>('/api/v1/gateway/backups', input),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['gateway', 'backups'] }); },
  });
}

export function useDeleteGatewayBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: boolean }>(`/api/v1/gateway/backups/${encodeURIComponent(id)}`),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['gateway', 'backups'] }); },
  });
}

// ---------- 模型对话 / 群聊 ----------

export function useGatewayProviders() {
  return useQuery({
    queryKey: ['gateway', 'providers'],
    queryFn: ({ signal }) => api.get<{ items: GatewayProvider[] }>('/api/v1/gateway/providers', signal),
  });
}

export type ChatModelOption = {
  key: string;
  provider_id: string;
  provider_name: string;
  provider_enabled: boolean;
  provider_has_key: boolean;
  model: string;
  label: string;
};

export type ChatModelsPayload = {
  items: ChatModelOption[];
  configured: boolean;
};

export type ChatHarness = 'claude' | 'codex' | 'opencode' | 'hermes' | 'openclaw';
export type ChatPermission = 'read-only' | 'workspace';

export type ChatHarnessModelOption = { key: string; label: string; description?: string };
export type ChatHarnessModelInfo = {
  harness: ChatHarness | string;
  options: ChatHarnessModelOption[];
  default_model?: string;
  supports_custom?: boolean;
  ok?: boolean;
};

export type ChatRuntimeOption = {
  harness: ChatHarness;
  label: string;
  installed: boolean;
  usable: boolean;
  version: string;
  status: string;
  note: string;
  supports_custom?: boolean;
  model_options?: ChatHarnessModelOption[];
  default_model?: string;
};

export type ChatRuntimePayload = {
  items: ChatRuntimeOption[];
  default_workdir: string;
  checked_at: string;
  default_harness?: ChatHarness;
};

export type AgentBot = {
  id: string;
  person_id: string;
  name: string;
  harness: ChatHarness;
  harness_label: string;
  workdir: string;
  permission: ChatPermission;
  prompt: string;
  model?: string;
  created_at: string;
  updated_at: string;
};

export type ChatMember = {
  id: string;
  conversation_id: string;
  bot_id: string;
  kind?: 'cli' | 'model' | 'mcp' | 'agent';
  name: string;
  harness: string;
  harness_label: string;
  workdir: string;
  permission: ChatPermission;
  model: string;
  model_label: string;
  prompt: string;
  sort_order: number;
  running?: boolean;
  current_activity?: string;
  created_at: string;
};

export type ChatActivity = {
  id: string;
  tool?: string;
  label: string;
  detail?: string;
  at: string;
};

export type ChatMessage = {
  id: string;
  conversation_id: string;
  workspace_id?: string;
  role: 'user' | 'assistant' | 'system' | 'notice';
  author_id?: string;
  member_id: string | null;
  author_name: string;
  model: string;
  model_label: string;
  harness?: string;
  harness_label?: string;
  content: string;
  status: 'streaming' | 'done' | 'error' | 'canceled';
  error: string;
  stage?: '' | 'talk' | 'open' | 'summary' | 'called';
  skipped?: boolean;
  activities?: ChatActivity[];
  duration_ms?: number;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; session_id?: string; cost_usd?: number };
  meta?: Record<string, any>;
  created_at: string;
};

export type ChatApproval = {
  id: string;
  chat_id: string;
  member_id: string;
  agent_name: string;
  action_kind: string;
  summary: string;
  // expired=等待超时自动取消；canceled=用户停止本轮 / 进程退出后被取消
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'canceled';
  origin?: 'manual' | 'runtime' | string;
  decided_by: string;
  decided_by_name: string;
  decision_reason: string;
  created_at: string;
  decided_at?: string | null;
};

export type ChatConversationSummary = {
  id: string;
  title: string;
  mode: 'single' | 'group';
  /** 会话级工作模式：craft 直接干 / plan 先出方案 / ask 只聊一聊（与旧 mode 列无关） */
  chat_mode?: 'craft' | 'plan' | 'ask';
  model: string;
  model_label: string;
  group_mode: string;
  member_count: number;
  member_names: string[];
  member_harnesses?: string[];
  last_message_preview: string;
  last_message_role: string;
  workspace_id?: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  session_state?: string;
  session_state_label?: string;
  activity_summary?: string;
  parent_chat_id?: string;
};

export type ChatConversation = {
  id: string;
  person_id: string;
  title: string;
  mode: 'single' | 'group';
  chat_mode?: 'craft' | 'plan' | 'ask';
  chat_mode_label?: string;
  model: string;
  model_label: string;
  group_mode: string;
  system_prompt: string;
  workspace_id?: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  parent_chat_id?: string;
  participant_only?: number;
  participants?: Array<{ person_id: string; name: string; added_by?: string; created_at?: string }>;
  session_state?: 'working' | 'needs_input' | 'idle' | 'completed' | 'failed' | 'stopped';
  session_state_label?: string;
  live_members?: Array<{ member_id: string; running: boolean; activity: string }>;
  approvals?: ChatApproval[];
  members: ChatMember[];
  messages: ChatMessage[];
  /** 执行中排队、尚未开始的用户消息（本轮跑完后按序执行） */
  queue?: Array<{ message_id: string; content: string; author_name?: string; created_at?: string }>;
  claude_model_options?: { key: string; label: string }[];
  claude_default_model?: string;
  harness_models?: Record<string, ChatHarnessModelInfo>;
  default_harness?: ChatHarness;
  enabled_mcp_ids?: string[];
};

export type TaskThreadItem = {
  id: string;
  chat_id?: string;
  kind: 'work' | 'chat';
  relation?: 'main' | 'branch' | 'agent_direct' | 'subtask' | string;
  relation_label?: string;
  workspace_title?: string;
  parent_chat_id?: string;
  session_state?: string;
  session_state_label?: string;
  activity_summary?: string;
  workspace_id?: string | null;
  thread_kind?: string;
  promoted_from_chat?: boolean;
  title: string;
  goal?: string;
  status?: string;
  visibility?: string;
  owner_id?: string;
  owner_name?: string;
  is_mine?: boolean;
  role?: string;
  step_total?: number;
  step_done?: number;
  delivery_count?: number;
  artifact_count?: number;
  conversation_id?: string;
  mode?: 'single' | 'group';
  model?: string;
  model_label?: string;
  member_count?: number;
  member_names?: string[];
  last_message_preview?: string;
  created_at: string;
  updated_at: string;
  last_message_at?: string | null;
};

export type TaskThreadMeta = {
  id: string;
  chat_id?: string;
  kind: 'work' | 'chat';
  title: string;
  workspace_id: string;
  conversation_id: string;
  status?: string;
  mode?: 'single' | 'group';
  session_state?: string;
  session_state_label?: string;
  chats?: Array<{ chat_id: string; title: string; relation: string; session_state: string; session_state_label: string }>;
};

export function useThreads() {
  return useQuery({
    queryKey: ['threads'],
    queryFn: ({ signal }) => api.get<{ items: TaskThreadItem[]; counts: { total: number; work: number; chat: number; needs_input?: number; working?: number } }>('/api/v1/threads', signal),
    refetchInterval: 4000,
  });
}

export function useThreadMeta(id: string) {
  return useQuery({
    queryKey: ['thread', 'meta', id],
    queryFn: ({ signal }) => api.get<TaskThreadMeta>(`/api/v1/threads/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
    retry: (count, error) => !(error instanceof ApiError && (error.status === 404 || error.status === 403)) && count < 1,
  });
}

export function usePromoteChatConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<{ workspace: Workspace; already: boolean }>(`/api/v1/chat/conversations/${encodeURIComponent(id)}/promote`, {}),
    onSuccess: (result) => {
      const workspace = result.workspace;
      queryClient.setQueryData(['workspace', workspace.id], workspace);
      queryClient.setQueryData<TaskThreadMeta>(['thread', 'meta', workspace.id], {
        id: workspace.id,
        kind: 'work',
        title: workspace.title,
        workspace_id: workspace.id,
        conversation_id: workspace.conversation_id || '',
      });
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversations'] });
    },
  });
}

export type ChatMemberInput = { bot_id?: string; model?: string; name?: string; prompt?: string; harness?: string; workdir?: string; permission?: ChatPermission; kind?: string; catalog_id?: string };

export type AgentBotInput = {
  name: string;
  harness: ChatHarness;
  workdir: string;
  prompt?: string;
  permission?: ChatPermission;
  model?: string;
};

export function useChatModels() {
  return useQuery({
    queryKey: ['chat', 'models'],
    queryFn: ({ signal }) => api.get<ChatModelsPayload>('/api/v1/chat/models', signal),
    refetchInterval: 15000,
  });
}

export function useChatRuntime() {
  return useQuery({
    queryKey: ['chat', 'runtime'],
    queryFn: ({ signal }) => api.get<ChatRuntimePayload>('/api/v1/chat/runtime', signal),
    refetchInterval: 30000,
  });
}

export function useAgentBots() {
  return useQuery({
    queryKey: ['chat', 'agents'],
    queryFn: ({ signal }) => api.get<{ items: AgentBot[] }>('/api/v1/chat/agents', signal),
  });
}

export function useCreateAgentBot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AgentBotInput) => api.post<AgentBot>('/api/v1/chat/agents', input),
    onSuccess: (created) => {
      queryClient.setQueryData<{ items: AgentBot[] }>(['chat', 'agents'], (prev) => {
        const rest = (prev?.items ?? []).filter((item) => item.id !== created.id);
        return { items: [...rest, created] };
      });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'agents'] });
    },
  });
}

export function useUpdateAgentBot(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Partial<AgentBotInput>) => api.patch<AgentBot>(`/api/v1/chat/agents/${encodeURIComponent(id)}`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat', 'agents'] });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversations'] });
    },
  });
}

export function useDeleteAgentBot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: boolean; id: string }>(`/api/v1/chat/agents/${encodeURIComponent(id)}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat', 'agents'] });
    },
  });
}

export function useChatConversations() {
  return useQuery({
    queryKey: ['chat', 'conversations'],
    queryFn: ({ signal }) => api.get<{ items: ChatConversationSummary[] }>('/api/v1/chat/conversations', signal),
  });
}

export function useChatConversation(id: string, options: { refetchInterval?: number | false } = {}) {
  return useQuery({
    queryKey: ['chat', 'conversation', id],
    queryFn: ({ signal }) => api.get<ChatConversation>(`/api/v1/chat/conversations/${encodeURIComponent(id)}`, signal),
    enabled: Boolean(id),
    refetchInterval: options.refetchInterval ?? 4000,
    retry: (count, error) => !(error instanceof ApiError && (error.status === 404 || error.status === 403)) && count < 1,
  });
}

export function useCreateChatConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      mode: 'single' | 'group';
      chat_mode?: 'craft' | 'plan' | 'ask';
      model?: string;
      system_prompt?: string;
      title?: string;
      members?: ChatMemberInput[];
    }) => api.post<ChatConversation>('/api/v1/chat/conversations', input),
    onSuccess: (created) => {
      queryClient.setQueryData(['chat', 'conversation', created.id], created);
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
    },
  });
}

export function useUpdateChatConversation(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      title?: string;
      chat_mode?: 'craft' | 'plan' | 'ask';
      model?: string;
      system_prompt?: string;
      members?: ChatMemberInput[];
    }) => api.patch<ChatConversation>(`/api/v1/chat/conversations/${encodeURIComponent(id)}`, input),
    onSuccess: (updated) => {
      queryClient.setQueryData(['chat', 'conversation', id], updated);
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
    },
  });
}

export function useDeleteChatConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ ok: boolean; id: string }>(`/api/v1/chat/conversations/${encodeURIComponent(id)}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
    },
  });
}


export type AgentCatalogItem = {
  catalog_id: string;
  kind: 'cli' | 'model' | 'mcp';
  name: string;
  description?: string;
  harness?: string;
  harness_label?: string;
  workdir?: string;
  permission?: ChatPermission;
  bot_id?: string;
  model?: string;
  model_label?: string;
  usable?: boolean;
  note?: string;
};

export function useAgentCatalog(enabled = true) {
  return useQuery({
    queryKey: ['chat', 'agent-catalog'],
    queryFn: ({ signal }) => api.get<{ items: AgentCatalogItem[]; configured: boolean }>('/api/v1/chat/agent-catalog', signal),
    enabled,
    refetchInterval: 20000,
  });
}

export function useAddChatMember(conversationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ChatMemberInput) => api.post<{ id: string; updated: boolean; conversation: ChatConversation }>(`/api/v1/chat/conversations/${encodeURIComponent(conversationId)}/members`, input),
    onSuccess: (result) => {
      queryClient.setQueryData(['chat', 'conversation', conversationId], result.conversation);
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
      void queryClient.invalidateQueries({ queryKey: ['workspace-chats'] });
    },
  });
}

export function useUpdateChatMember(conversationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ memberId, ...patch }: { memberId: string; permission?: ChatPermission; name?: string; prompt?: string; model?: string }) =>
      api.patch<ChatMember>(`/api/v1/chat/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(memberId)}`, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', conversationId] });
    },
  });
}

export function useRemoveChatMember(conversationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (memberId: string) => api.del<{ ok: boolean; removed: string; conversation: ChatConversation }>(`/api/v1/chat/conversations/${encodeURIComponent(conversationId)}/members/${encodeURIComponent(memberId)}`),
    onSuccess: (result) => {
      if (result?.conversation) queryClient.setQueryData(['chat', 'conversation', conversationId], result.conversation);
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
    },
  });
}

export function useStopConversation() {
  return useMutation({
    mutationFn: (conversationId: string) => api.post<{ stopped: boolean; message: string }>(`/api/v1/chat/conversations/${encodeURIComponent(conversationId)}/stop`, {}),
  });
}

export function useCreateApproval(conversationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { summary: string; member_id?: string; agent_name?: string; action_kind?: string; suggested_permission?: ChatPermission; payload?: Record<string, unknown> }) =>
      api.post<{ approval: ChatApproval; message: ChatMessage }>(`/api/v1/chat/conversations/${encodeURIComponent(conversationId)}/approvals`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
    },
  });
}

export function useDecideApproval() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ approvalId, decision, reason }: { approvalId: string; decision: 'approve' | 'reject'; reason?: string }) =>
      api.post<{ approval: ChatApproval; already: boolean; conversation_id: string }>(`/api/v1/chat/approvals/${encodeURIComponent(approvalId)}/decide`, { decision, reason }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversation', result.conversation_id] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
      void queryClient.invalidateQueries({ queryKey: ['workspace'] });
    },
  });
}

export function useForkChatConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (conversationId: string) => api.post<ChatConversation>(`/api/v1/chat/conversations/${encodeURIComponent(conversationId)}/fork`, {}),
    onSuccess: (created) => {
      queryClient.setQueryData(['chat', 'conversation', created.id], created);
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
      void queryClient.invalidateQueries({ queryKey: ['workspace-chats'] });
    },
  });
}

export type WorkspaceChatItem = {
  chat_id: string;
  conversation_id: string;
  workspace_id: string;
  title: string;
  relation: 'main' | 'branch' | 'agent_direct' | 'subtask' | string;
  parent_chat_id: string;
  session_state: string;
  session_state_label: string;
  activity_summary?: string;
  member_names: string[];
  member_count: number;
  last_message_preview: string;
  last_message_at?: string | null;
  created_at: string;
  updated_at: string;
};

export function useWorkspaceChats(wsId: string) {
  return useQuery({
    queryKey: ['workspace-chats', wsId],
    queryFn: ({ signal }) => api.get<{ workspace_id: string; items: WorkspaceChatItem[] }>(`/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, signal),
    enabled: Boolean(wsId),
    refetchInterval: 5000,
  });
}

export function useCreateWorkspaceChat(wsId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { title?: string; relation?: string; parent_chat_id?: string; members?: ChatMemberInput[]; model?: string; message?: string; input_refs?: string[] }) =>
      api.post<ChatConversation & { chat_id: string; workspace_id: string; relation: string }>(`/api/v1/workspaces/${encodeURIComponent(wsId)}/chats`, input),
    onSuccess: (created) => {
      queryClient.setQueryData(['chat', 'conversation', created.id], created);
      void queryClient.invalidateQueries({ queryKey: ['workspace-chats', wsId] });
      void queryClient.invalidateQueries({ queryKey: ['threads'] });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'conversations'] });
    },
  });
}

export function useRestoreGatewayBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { snapshot_id?: string; blob?: string; passphrase: string; mode: 'merge' | 'replace' }) =>
      api.post<{ ok: boolean; mode: string; restored: { providers: number; groups: number; assets: number; asset_syncs: number } }>('/api/v1/gateway/backups/restore', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['gateway', 'backups'] });
      invalidateGateway(queryClient);
    },
  });
}

export type SyncEngineTarget = { path: string; supported: boolean; note?: string };
export type SyncEngineStatus = {
  harness: ChatHarness;
  label: string;
  installed: boolean;
  usable: boolean;
  status: string;
  note: string;
  targets: { mcp: SyncEngineTarget; skills: SyncEngineTarget; prompt: SyncEngineTarget };
};
export type SyncBackupInfo = { id: string; created_at: string; files: number; entries?: Array<{ target_path: string; absent: boolean }> };
export type SyncStatusPayload = {
  ok: boolean;
  home: string;
  engines: SyncEngineStatus[];
  backups: SyncBackupInfo[];
  default_items: { mcp: boolean; skills: boolean; prompt: boolean };
  ledger_file: string;
  default_harness?: ChatHarness;
  mcp_count?: number;
};
export type SyncRunItemResult = { kind: string; status: string; message: string; target_path: string; keys?: string[]; skipped?: Array<{ key: string; message: string }> };
export type SyncRunResult = {
  ok: boolean;
  action: string;
  batch_id?: string;
  backup_id?: string;
  safety_backup_id?: string;
  restored_count?: number;
  restored?: string[];
  results: Array<{ harness: string; label: string; items: SyncRunItemResult[] }>;
};

export function useSyncStatus() {
  return useQuery({
    queryKey: ['sync', 'status'],
    queryFn: ({ signal }) => api.get<SyncStatusPayload>('/api/v1/sync/status', signal),
  });
}

export function useSyncRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { action: 'sync' | 'remove' | 'restore'; engines?: ChatHarness[]; items?: { mcp?: boolean; skills?: boolean; prompt?: boolean }; engine_items?: Record<string, { mcp?: boolean; skills?: boolean; prompt?: boolean }>; backup_id?: string; default_harness?: string }) =>
      api.post<SyncRunResult>('/api/v1/sync/run', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sync', 'status'] });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'runtime'] });
    },
  });
}
