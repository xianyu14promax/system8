export type Scope = string;

export interface Identity {
  id: string;
  name: string;
  team: string;
  scopes: Scope[];
}

export interface SessionInfo {
  identity: Identity;
  session: {
    expires_at: string;
    token_id: string;
    token_label: string;
    token_expires_at: string;
    scopes: Scope[];
  };
}

export interface AuditEvent {
  id: number;
  person_id: string | null;
  token_id: string | null;
  tool: string;
  ok: number;
  detail: string | null;
  created_at: string;
}

export interface CapabilitySkill {
  name: string;
  title: string;
  description: string;
}

export interface Acquisition {
  pack_name: string;
  version: string;
  acquired_at: string;
  note: string;
}

export interface CapabilitySummary {
  name: string;
  version: string;
  description: string;
  visibility: 'company' | 'team' | 'person' | string;
  skills: CapabilitySkill[];
  skill_count: number;
  acquired: Acquisition | null;
}

export interface CapabilityDetail {
  name: string;
  version: string;
  description: string;
  visibility: string;
  instructions: string;
  checklist: string;
  available_skills: CapabilitySkill[];
  status: {
    published: boolean;
    acquired: Acquisition | null;
    installed: null;
    verified: null;
    note: string;
  };
  version_history: Array<{
    version: string;
    source: string;
    published_at: string | null;
    note: string;
  }>;
}

export interface SkillEntry extends CapabilitySkill {
  pack: string;
  pack_version: string;
}

export interface StandardEntry {
  name: string;
  version: string;
  source: string;
  items: Array<{ text: string; checked: boolean }>;
  raw: string;
}

export interface KnowledgeCollection {
  collection: string;
  docs: number;
  visibility: string;
}

export interface KnowledgeDocMeta {
  doc_id: string;
  source: string;
  title: string;
  collection: string;
  visibility: string;
  team: string | null;
  owner: string | null;
  content_hash: string;
  version: string;
  updated_at: string;
}

export interface KnowledgeDoc extends KnowledgeDocMeta {
  body: string;
  chunks: Array<{ seq: number; heading: string | null; chars: number }>;
}

export interface KnowledgeHit {
  chunk_id: string;
  doc_id: string;
  source: string;
  title: string;
  heading: string | null;
  collection: string;
  visibility: string;
  version: string;
  snippet: string;
  score: number;
  retrieval: string[];
}

export interface KnowledgeSearchResult {
  query: string;
  mode: string;
  page: number;
  page_size: number;
  total: number;
  has_more: boolean;
  vector_model: string;
  note: string;
  items: KnowledgeHit[];
}

export interface MemoryItem {
  key: string;
  value: string;
  tags: string[];
  updated_at: string;
  chars: number;
}

export type AcceptanceStatus = 'pass' | 'fail' | 'not_run';

export interface Acceptance {
  status: AcceptanceStatus;
  checklist?: string[];
  notes?: string;
}

export type Visibility = 'private' | 'team' | 'company';
export type Decision = 'accepted' | 'rejected' | 'pending';

export interface ResultSummary {
  id: string;
  person_id: string;
  person_name: string;
  team: string;
  run_id: string;
  task: string;
  agent: string;
  visibility: Visibility;
  created_at: string;
  finished_at: string;
  capability_pack: string;
  summary: string;
  notes: string;
  acceptance: Acceptance | null;
  artifact_count: number;
  has_manifest: boolean;
  decision: Decision | null;
}

export interface Artifact {
  name: string;
  sha256: string | null;
  size: number | null;
  kind: string;
  path?: string;
  mime?: string;
  upload_status?: string;
}

export interface ResultDetail extends Omit<ResultSummary, 'decision'> {
  payload: {
    artifacts?: Artifact[];
    manifest_sha256?: string;
    finished_at?: string;
    uploaded_via?: string;
    acceptance?: Acceptance;
    visibility?: Visibility;
    notes?: string;
    summary?: string;
  };
  decision: { result_id: string; decision: Decision; note: string; decided_by: string; decided_at: string } | null;
  standard: { name: string; version: string; items: Array<{ text: string; checked: boolean }> } | null;
}

export interface VerifyCheck {
  key: string;
  label: string;
  status: 'pass' | 'fail' | 'unknown' | 'not_run';
  detail: string;
}

export interface VerifyReport {
  result_id: string;
  checks: VerifyCheck[];
  integrity: Array<{ name: string; expected: string | null; actual?: string; status: string; detail: string }>;
  artifacts: Artifact[];
}

export interface TokenRow {
  id: string;
  label: string;
  scopes: string[];
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  use_count: number;
  failed_count: number;
  current: boolean;
}

export interface ExperienceItem {
  id: string;
  result_id: string | null;
  person_id: string;
  team: string;
  visibility: Visibility;
  title: string;
  lesson: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface ToolInfo {
  name: string;
  title: string;
  description: string;
  required_scope: string | null;
  granted: boolean;
}

export interface RuntimeInfo {
  agent: string;
  runs: number;
  last_at: string;
  capability_packs: string[];
}

export interface AgentInfo {
  identity: Identity;
  endpoint: { url: string; transport: string; auth: string; protocol: string };
  scopes: string[];
  tools: ToolInfo[];
  runtimes: RuntimeInfo[];
  last_sync_at: string;
  sessions: Array<{ id: string; current: boolean; created_at: string; last_seen_at: string; user_agent: string }>;
}

export interface DiagnosticsResult {
  mode: 'anonymous_probe' | 'authenticated';
  reachable?: boolean;
  http_status?: number;
  auth_enforced?: boolean;
  detail?: string;
  connected?: boolean;
  identity?: Identity;
  tool_count?: number;
  tools?: string[];
  error?: string;
}

export interface Overview {
  identity: Identity;
  session: { expires_at: string; token_expires_at: string; token_label: string };
  capabilities: { visible: number; acquired: number; skills: number };
  knowledge: { docs: number; collections: number };
  results: {
    total: number;
    owned: number;
    team_shared: number;
    company_shared: number;
    acceptance_pass: number;
    acceptance_fail: number;
    acceptance_not_run: number;
    last_sync_at: string;
    undecided: number;
  };
  agents: RuntimeInfo[];
  tokens: { active: number; expiring_7d: number };
  signals: {
    last_sync_age_hours: number | null;
    token_expires_at: string;
    undecided: Array<{ id: string; run_id: string; task: string; acceptance: string }>;
  };
  audit: AuditEvent[];
}

export interface AccessScope {
  person: Identity;
  scopes: string[];
  knowledge: { docs: number; collections: KnowledgeCollection[]; by_visibility: Record<string, number> };
  results: { visible: number; owned: number; team: number; company: number };
}

export interface MetaInfo {
  service: string;
  version: string;
  api: string;
  mcp_url: string;
  session_ttl_hours: number;
  scopes: string[];
}
