import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from './api';
import type {
  AccessScope,
  AgentInfo,
  CapabilityDetail,
  CapabilitySummary,
  DiagnosticsResult,
  ExperienceItem,
  KnowledgeCollection,
  KnowledgeDoc,
  KnowledgeDocMeta,
  KnowledgeSearchResult,
  MemoryItem,
  MetaInfo,
  Overview,
  ResultDetail,
  ResultSummary,
  SessionInfo,
  SkillEntry,
  StandardEntry,
  TokenRow,
  VerifyReport,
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
    mutationFn: (token: string) => api.post<{ identity: SessionInfo['identity'] }>('/api/v1/session', { token }),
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

export function useCapabilities(query = '') {
  return useQuery({
    queryKey: ['capabilities', query],
    queryFn: ({ signal }) => api.get<{ total: number; items: CapabilitySummary[] }>(`/api/v1/capabilities?q=${encodeURIComponent(query)}`, signal),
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

export function useKnowledgeSearch(query: string, collection: string, mode: string) {
  return useQuery({
    queryKey: ['knowledge-search', query, collection, mode],
    queryFn: ({ signal }) => api.get<KnowledgeSearchResult>(
      `/api/v1/knowledge/search?q=${encodeURIComponent(query)}&collection=${encodeURIComponent(collection)}&mode=${mode}&page_size=10`,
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
  return useQuery({ queryKey: ['agent'], queryFn: ({ signal }) => api.get<AgentInfo>('/api/v1/agent', signal) });
}

export function useAccessScope() {
  return useQuery({ queryKey: ['access-scope'], queryFn: ({ signal }) => api.get<AccessScope>('/api/v1/access-scope', signal) });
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
    mutationFn: ({ key, value, tags }: { key: string; value: string; tags: string[] }) => api.put<{ key: string; updated_at: string; tags: string[] }>(
      `/api/v1/memory/${encodeURIComponent(key)}`,
      { value, tags },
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
    mutationFn: ({ id, decision, note }: { id: string; decision: string; note: string }) => api.post<{ decision: string }>(
      `/api/v1/results/${encodeURIComponent(id)}/decision`,
      { decision, note },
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
