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
  chunk_count?: number;
  recall_count?: number;
  state?: 'active' | 'disabled' | 'archived' | string;
  updated_at: string;
}

export interface KnowledgeDoc extends KnowledgeDocMeta {
  body: string;
  chunks: Array<{ seq: number; heading: string | null; chars: number; recall_count?: number }>;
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
  rrf_score?: number;
  retrieval: string[];
}

export interface KnowledgeSearchResult {
  query: string;
  mode: string;
  page: number;
  page_size: number;
  top_k?: number;
  min_score?: number;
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
  /** 归属身份（memory.person_id） */
  person_id?: string | null;
  /** 来源对象引用（memory.source_ref）：ws_xxx / dlv_xxx 之类，没记录就是 null */
  source_ref?: string | null;
  /** 由哪个 Agent 产生（memory.agent_id），人写的为 null */
  agent_id?: string | null;
  /** 创建时间（memory.created_at），补列之前写入的旧行为 null */
  created_at?: string | null;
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
  version?: string;
  artifact_manifest_sha256?: string;
  workspace_id?: string | null;
  workspace_title?: string;
  origin?: 'agent' | 'workspace';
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
  decision: { result_id: string; result_version?: string; decision: Decision; note: string; decided_by: string; decided_at: string } | null;
  decision_history?: Array<{ result_id: string; result_version: string; decision: Decision; note: string; decided_by: string; decided_at: string }>;
  standard: { name: string; version: string; items: Array<{ text: string; checked: boolean }> } | null;
}

export interface VerifyCheck {
  key: string;
  label: string;
  status: 'pass' | 'fail' | 'insufficient' | 'unknown' | 'not_run';
  detail: string;
}

export interface VerifyReport {
  result_id: string;
  result_version?: string;
  verified_at?: string;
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

/* ================= P3 能力中心（以下为追加类型，既有类型保持原样） ================= */

export interface CapPermission {
  kind: string;
  level: string;
  target: string;
  reason: string;
  scope: string | null;
}

export interface CapDependency {
  capability: string;
  version_range: string;
  required: boolean;
  satisfied: boolean;
  resolved_version: string | null;
  reason: string;
  acquired: boolean;
}

export interface CapRuntimeSummary {
  runtime: string;
  version_range: string;
  os: string[];
  verified: boolean;
}

export interface CapRuntimeCompatibility extends CapRuntimeSummary {
  required_components: string[];
  install_method: string;
  known_limits: string;
}

export interface CapPermissionSummary {
  count: number;
  filesystem: boolean;
  network: boolean;
  scopes: string[];
  tools: string[];
}

export interface CapContractIO {
  name: string;
  type: string;
  required: boolean;
  description: string;
}

export interface CapVerificationRequirement {
  key: string;
  label: string;
  type: string;
  required: boolean;
}

export interface CapInstallation {
  id: string;
  capability_key: string;
  version: string;
  agent_id: string;
  runtime: string;
  runtime_version: string;
  environment_id: string;
  installation_status: string;
  reported_by_agent: boolean;
  evidence: Record<string, unknown>;
  installed_at: string;
  last_reported_at: string;
}

export interface CapVerificationRecord {
  id: string;
  capability_key: string;
  version: string;
  agent_id: string;
  runtime: string;
  runtime_version: string;
  verification_type: string;
  status: string;
  failure_reason: string;
  evidence: Record<string, unknown>;
  evidence_source: string;
  executed_at: string;
  reported_at: string;
  verified_claim: boolean | null;
}

export interface CapVerificationSummary {
  records: number;
  types: string[];
  verified: boolean;
  last_at: string;
  last_status: string;
  failure_reason: string;
}

export interface CapAcquisition {
  pack_name: string;
  capability_key?: string;
  version: string;
  acquired_at: string;
  note: string;
  status: string;
  source: string;
  granted_permissions: CapPermission[];
  revoked_at: string | null;
}

export interface CapDiffDependencyChange {
  capability: string;
  from: string;
  to: string;
}

export interface CapDiff {
  capability: string;
  from: string;
  to: string;
  content_hash_from: string;
  content_hash_to: string;
  release_notes: string;
  skills_added: CapabilitySkill[];
  skills_removed: CapabilitySkill[];
  permissions_added: CapPermission[];
  permissions_removed: CapPermission[];
  dependencies_added: CapDependency[];
  dependencies_removed: CapDependency[];
  dependencies_changed: CapDiffDependencyChange[];
  runtimes_added: CapRuntimeCompatibility[];
  runtimes_removed: CapRuntimeCompatibility[];
  requires_reconfirmation: boolean;
}

export interface CapVersionSummary {
  version: string;
  status: string;
  available: boolean;
  published_at: string | null;
  content_hash: string;
  release_notes: string;
  skills: string[];
  permission_count: number;
  dependency_count: number;
  is_current: boolean;
  previous_version: string | null;
}

export interface CapDiscoveryItem {
  capability_key: string;
  name: string;
  description: string;
  category: string;
  publisher: string;
  visibility: string;
  status: string;
  current_version: string;
  versions_count: number;
  content_hash: string;
  entry_skill: string;
  skills: CapabilitySkill[];
  skill_count: number;
  runtimes: CapRuntimeSummary[];
  permission_summary: CapPermissionSummary;
  dependencies: CapDependency[];
  acquired: { version: string; acquired_at: string; status: string } | null;
  update_available: { from: string; to: string; permission_change: boolean } | null;
  installed: { count: number; states: string[] };
  verified: { verified: boolean; records: number; last_at: string };
}

export interface CapDiscoveryFacets {
  categories: string[];
  runtimes: string[];
  versions: string[];
  statuses: string[];
}

export interface CapDetailContract {
  inputs: CapContractIO[];
  outputs: CapContractIO[];
  not_applicable: string[];
  boundaries: string[];
  entry_skill: string;
  dependencies: CapDependency[];
  runtime_compatibility: CapRuntimeCompatibility[];
  required_permissions: CapPermission[];
  verification_requirements: CapVerificationRequirement[];
}

export interface CapCompatibilityCheck {
  supported: boolean;
  matched: CapRuntimeCompatibility | null;
  reason: string;
}

export interface CapSkillDetail extends CapabilitySkill {
  path: string;
  exists_on_disk: boolean;
}

export interface CapDetailStatus {
  published: boolean;
  acquired: CapAcquisition | null;
  installed: { count: number; items: CapInstallation[] } | null;
  verified: CapVerificationSummary | null;
  verification: CapVerificationSummary;
  installations: CapInstallation[];
  note: string;
}

export interface CapabilityDetailV2 {
  capability_key: string;
  name: string;
  description: string;
  category: string;
  publisher: string;
  visibility: string;
  team: string | null;
  version: string;
  current_version: string;
  is_current: boolean;
  registry_status: string;
  published_at: string | null;
  release_notes: string;
  content_hash: string;
  source_dir: string;
  instructions: string;
  checklist: string;
  skills: CapSkillDetail[];
  available_skills: CapSkillDetail[];
  contract: CapDetailContract;
  permission_summary: CapPermissionSummary;
  compatibility: CapCompatibilityCheck | null;
  versions: CapVersionSummary[];
  version_history: Array<{ version: string; source: string; published_at: string | null; note: string; content_hash: string }>;
  diff_from_previous: CapDiff | null;
  acquisition: CapAcquisition | null;
  update: {
    from_version: string;
    to_version: string;
    available: boolean;
    diff: CapDiff | null;
    requires_reconfirmation: boolean;
  } | null;
  status: CapDetailStatus;
}

export interface MyCapabilityItem {
  capability_key: string;
  name?: string;
  version: string;
  acquired_at: string;
  unavailable?: boolean;
  reason?: string;
  granted_permissions?: CapPermission[];
  content_hash?: string;
  dependencies?: CapDependency[];
  runtimes?: CapRuntimeSummary[];
  installations?: CapInstallation[];
  installed?: boolean;
  verification?: CapVerificationSummary;
  verified?: boolean;
  latest_version?: string;
  update?: {
    from_version: string;
    to_version: string;
    available: boolean;
    diff: CapDiff | null;
    requires_reconfirmation: boolean;
  } | null;
}

export interface CapUpdateRecord {
  id: string;
  capability_key: string;
  from_version: string;
  to_version: string;
  decision: string;
  status: string;
  diff: Record<string, unknown>;
  permission_changes: CapPermission[];
  note: string;
  created_at: string;
  decided_at: string;
}

export interface CapUpdateCheck {
  capability_key: string;
  from_version: string | null;
  to_version: string;
  available: boolean;
  reason?: string;
  diff: CapDiff | null;
  requires_reconfirmation: boolean;
  acquisition_version: string | null;
  records: CapUpdateRecord[];
  acquisition: CapAcquisition | null;
  latest: string | null;
}

export interface CapAcquireResult {
  pack_name: string;
  version: string;
  acquired_at: string;
  status: string;
  source: string;
  granted_permissions: CapPermission[];
  content_hash: string;
  dependencies: CapDependency[];
  message: string;
}

/* ================= P3.1 发布者工作台（追加类型，既有类型保持原样） ================= */

export type PublisherLifecycleState = 'published' | 'unpublished';
export type PublisherDraftStatus = 'draft' | 'published' | 'discarded';

export interface PublisherDraftSummary {
  id: string;
  version: string;
  status: PublisherDraftStatus;
  updated_at: string | null;
}

export interface PublisherCapabilityItem {
  capability_key: string;
  name: string;
  description: string;
  category: string;
  publisher: string;
  visibility: string;
  current_version: string | null;
  lifecycle: PublisherLifecycleState;
  lifecycle_reason: string;
  versions_count: number;
  drafts_count: number;
  drafts: PublisherDraftSummary[];
  last_published_at: string | null;
}

export interface PublisherVersionRow {
  version: string;
  status: string;
  content_hash: string;
  content_conflict: boolean;
  published_at: string | null;
  published_by: string | null;
  release_notes: string;
  skills: string[];
}

export interface PublisherDraft {
  id: string;
  capability_key: string;
  version: string;
  manifest: Record<string, unknown>;
  files_count: number;
  status: PublisherDraftStatus;
  note: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

export interface PublisherEvent {
  id: string;
  capability_key: string;
  version: string | null;
  action: string;
  actor_id: string;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface PublisherLifecycle {
  state: PublisherLifecycleState;
  reason: string;
  updated_by: string | null;
  updated_at: string | null;
}

export interface PublisherCapabilityDetail {
  capability_key: string;
  lifecycle: PublisherLifecycle;
  current_version: string | null;
  versions: PublisherVersionRow[];
  drafts: PublisherDraft[];
  events: PublisherEvent[];
}

export interface PublisherFile {
  path: string;
  content: string;
}

export interface ValidationCheck {
  level: 'PASS' | 'WARNING' | 'FAIL';
  code: string;
  message: string;
}

export interface ValidationResult {
  result: 'PASS' | 'WARNING' | 'FAIL';
  checks: ValidationCheck[];
  summary: { pass: number; warning: number; fail: number };
}

export interface PublisherDraftDetail extends PublisherDraft {
  files: PublisherFile[];
  validation: ValidationResult;
}

export interface PublisherSourceClone {
  capability_key: string;
  version: string;
  manifest: Record<string, unknown>;
  files: PublisherFile[];
}

export interface PublishResult {
  capability_key: string;
  version: string;
  content_hash: string;
  target: string;
  validation: ValidationResult;
  published_at: string;
  published_by: string;
  message: string;
}

/* ================= P3.2 反馈（追加类型） ================= */

export type FeedbackStatus = 'submitted' | 'reviewed' | 'resolved';

export interface FeedbackItem {
  id: string;
  capability_key: string;
  capability_name?: string;
  version: string;
  kind: string;
  rating: number | null;
  message: string;
  status: FeedbackStatus;
  response_note: string;
  responded_by: string | null;
  responded_at: string | null;
  updated_at: string;
  created_at: string;
}

export interface FeedbackCounts {
  total: number;
  submitted: number;
  reviewed: number;
  resolved: number;
}

/* ================= 工作空间（生产力工作台） ================= */

export type WorkspaceStatus = 'draft' | 'active' | 'paused' | 'ready' | 'submitted' | 'closed';
export type WorkspaceStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'blocked';
export type WorkspaceStepKind = 'input' | 'compose' | 'review' | 'handoff' | 'manual';

export interface WorkspaceCapability {
  key: string;
  name: string;
  version: string;
  description?: string;
  entry_skill?: string;
  outputs?: Array<{ name: string; type: string; required: boolean; description: string }>;
}

export interface WorkspaceRuntime {
  agent_id: string;
  runtime: string;
}

export interface WorkspaceBusiness {
  type: string;
  name: string;
  id: string;
}

export interface WorkspaceAgent {
  id: string;
  name: string;
  role: 'producer' | 'verifier' | 'manager' | 'observer';
  runtime: string;
  capabilities: string[];
  status: string;
}

export interface WorkspaceContext {
  schema_version?: number;
  thread_kind?: 'chat' | 'task';
  promoted_from_chat?: boolean;
  requirement?: string;
  capability?: WorkspaceCapability | null;
  runtime?: WorkspaceRuntime | null;
  business?: WorkspaceBusiness | null;
  agents?: WorkspaceAgent[];
  prepared_at?: string;
  prepared_by?: string;
}

export interface WorkspaceStep {
  id: string;
  title: string;
  kind: WorkspaceStepKind;
  capability: string;
  runtime: string;
  instructions: string;
  status: WorkspaceStepStatus;
  depends_on: string[];
  condition: 'always' | 'success' | 'failure';
  result_id: string | null;
  note: string;
  agent_id?: string;
  run_id?: string | null;
  x: number;
  y: number;
}

/* ---------- P4.2 多 Agent 协作 ---------- */

export type CollabAgentRole = 'producer' | 'verifier' | 'manager' | 'observer';

export interface CollabAgent {
  id: string;
  agent_key: string;
  name: string;
  role: CollabAgentRole;
  agent_id: string;
  runtime: string;
  runtime_version: string;
  model: string;
  capabilities: string[];
  permissions: string[];
  dispatch_policy: 'manual' | 'allowed' | 'blocked';
  status: 'online' | 'offline' | 'revoked';
  online: boolean;
  last_seen_at: string;
  note: string;
  created_at: string;
  updated_at: string;
}

export interface CollabGateCheck {
  ok: boolean;
  reason?: string;
  detail: string;
}

export interface DispatchGate {
  ready: boolean;
  node_id: string;
  node_title: string;
  node_kind: string;
  capability_ref: string;
  agent: CollabAgent;
  checks: {
    context_prepared: CollabGateCheck;
    capability_match: CollabGateCheck;
    permission: CollabGateCheck;
    runtime_available: CollabGateCheck;
    user_assent: CollabGateCheck;
  };
  blockers: string[];
}

export type CollabRunStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface CollabRun {
  id: string;
  node_id: string;
  agent_row_id: string;
  agent_id: string;
  agent_name: string;
  actor_role: CollabAgentRole;
  runtime: string;
  capability_ref: string;
  status: CollabRunStatus;
  attempt: number;
  parent_run_id: string;
  producer_run_id: string;
  command_id: string;
  result_id: string;
  verdict: string;
  context_digest: string;
  context: Record<string, unknown>;
  checkpoint: Record<string, unknown>;
  reason: string;
  started_at: string;
  finished_at: string;
  created_at: string;
}

export interface CollabHandoff {
  id: string;
  from_run_id: string;
  to_run_id: string;
  from_agent_id: string;
  to_agent_id: string;
  state: 'offered' | 'accepted' | 'finished' | 'declined' | 'cancelled';
  reason: string;
  manifest_sha256?: string;
  checkpoint: { manifest_sha256?: string; artifact_manifest?: CollabVerificationManifestItem[] };
  created_at: string;
  accepted_at: string;
  finished_at: string;
}

export interface CollabVerificationManifestItem {
  artifact_id: string;
  name: string;
  kind: string;
  version: number;
  sha256: string;
  size: number;
  current_version?: number | null;
  current_sha256?: string | null;
  up_to_date?: boolean;
}

export interface CollabVerification {
  id: string;
  run_id: string;
  producer_run_id: string;
  verifier_agent_id: string;
  verifier_agent_name: string;
  producer_agent_id: string;
  verdict: 'pass' | 'fail' | 'inconclusive';
  checklist: Array<{ item: string; passed: boolean | null; evidence: string }>;
  manifest: CollabVerificationManifestItem[];
  items: CollabVerificationManifestItem[];
  manifest_sha256: string;
  evidence_result_id: string;
  note: string;
  stale: boolean;
  created_at: string;
}

export type CollabCommandStatus = 'pending' | 'delivered' | 'acked' | 'expired' | 'failed';

export interface CollabCommand {
  id: string;
  message_type: 'command';
  schema_version: number;
  command_type: 'task.assign' | 'artifact.verify' | 'run.pause' | 'run.resume' | 'collaboration.accept';
  sender: { type: string; id: string; name: string };
  recipient: { type: string; id: string; name: string };
  tenant_id: string;
  conversation_id: string;
  work_id: string;
  run_id: string;
  correlation_id: string;
  causation_id: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  delivery_policy: string;
  expires_at: string;
  delivery_status: CollabCommandStatus;
  attempts: number;
  delivered_at: string;
  ack_at: string;
  last_error: string;
  security: Record<string, unknown>;
  created_at: string;
}

export interface CollabNode {
  node_id: string;
  title: string;
  kind: WorkspaceStepKind;
  status: WorkspaceStepStatus;
  capability_ref: string;
  agent_id: string;
  agent_name: string;
  run_id: string;
  run_status: string;
  handoff_id: string;
  result_id: string;
}

export interface Collaboration {
  workspace_id: string;
  workspace_status: string;
  prepared_at: string;
  agents: CollabAgent[];
  runs: CollabRun[];
  handoffs: CollabHandoff[];
  verifications: CollabVerification[];
  commands: CollabCommand[];
  pending_commands: CollabCommand[];
  nodes: CollabNode[];
  workflow: {
    producer_agent: CollabAgent | null;
    verifier_agent: CollabAgent | null;
    requires_independent_verification: boolean;
    parallel_ready: number;
  };
  boundaries: {
    cloud_runs_agents: boolean;
    local_runtime_required: boolean;
    docs: string;
    heartbeat_ttl_seconds: number;
  };
}

export interface WorkspaceVerificationState {
  required: boolean;
  verifier_count: number;
  status: 'not_required' | 'missing' | 'stale' | 'passed' | 'pass' | 'failed' | 'fail' | 'inconclusive';
  artifact_ids: string[];
  verification: CollabVerification | null;
  covering_verification_id: string | null;
  checked_at: string;
}

export interface WorkspaceEventItem {
  seq: number;
  id: string;
  message_type: 'event';
  event_type: string;
  sender: { type: string; id: string; name: string };
  recipient: { type: string; id: string };
  workspace_id: string;
  run_id: string;
  correlation_id: string;
  causation_id: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface WorkspaceInput {
  id: string;
  kind: 'note' | 'file' | 'knowledge' | 'capability' | 'data';
  name: string;
  ref: string;
  detail: string;
  sha256: string | null;
  size: number;
  chars: number;
  has_content: boolean;
  preview: string;
  created_at: string;
}

export interface WorkspaceArtifact {
  id: string;
  name: string;
  kind: 'markdown' | 'text' | 'json' | 'csv' | 'code' | 'html';
  sha256: string;
  starter_sha256: string;
  size: number;
  chars: number;
  version: number;
  version_count: number;
  latest_version_source: 'user' | 'agent' | 'import' | 'restore' | string;
  source: 'user' | 'agent' | 'import' | 'restore' | string;
  agent: string;
  execution_id: string;
  editable: boolean;
  created_at: string;
  updated_at: string;
  content?: string;
}

export interface WorkspaceArtifactVersion {
  id: string;
  version: number;
  sha256: string;
  size: number;
  source: string;
  agent: string;
  execution_id: string;
  created_at: string;
  content: string;
  is_current: boolean;
}

export interface WorkspaceMessage {
  id: string;
  role: 'user' | 'system' | 'agent';
  kind: 'note' | 'decision' | 'handoff';
  content: string;
  meta: Record<string, unknown>;
  created_at: string;
}

export interface WorkspaceExecution {
  id: string;
  step_id: string;
  result_id: string;
  run_id: string;
  note: string;
  result: {
    run_id?: string;
    task?: string;
    agent?: string;
    acceptance?: Acceptance | null;
    artifact_count?: number;
    created_at?: string;
    finished_at?: string;
  };
  artifact_ids?: string[];
  artifact_count?: number;
  created_at: string;
}

export interface WorkspaceDelivery {
  id: string;
  result_id: string;
  run_id: string;
  visibility: Visibility;
  acceptance_status: AcceptanceStatus;
  verification_id?: string;
  verification_override?: boolean;
  verification_state?: string;
  override_by?: string;
  override_note?: string;
  override_at?: string;
  artifact_manifest?: Array<{ artifact_id?: string; name: string; version: number; sha256: string; size?: number }>;
  revoked_at: string;
  created_at: string;
  decision?: { decision: 'accepted' | 'rejected' | 'pending'; note: string; decided_by: string; decided_at: string } | null;
}

export interface Workspace {
  id: string;
  person_id: string;
  person_name?: string;
  role?: string;
  is_owner?: boolean;
  title: string;
  goal: string;
  status: WorkspaceStatus;
  visibility: Visibility;
  context: WorkspaceContext;
  plan: WorkspaceStep[];
  inputs: WorkspaceInput[];
  artifacts: WorkspaceArtifact[];
  messages: WorkspaceMessage[];
  executions: WorkspaceExecution[];
  deliveries: WorkspaceDelivery[];
  created_at: string;
  updated_at: string;
  last_opened_at: string;
  conversation_id?: string;
  thread_kind?: 'chat' | 'task';
  acceptance_summary?: {
    business: { status: string; decided_by: string; decided_at: string | null; note: string };
    verification: { required: boolean; status: string; is_passed: boolean; stale: boolean; covering_verification_id: string | null; verifier_count: number };
    override: { active: boolean; by: string; at: string | null; note: string };
    execution: { runs_count: number; non_cancelled_runs_count: number; executions_count: number; has_manual_delivery: boolean };
  };
}

export interface WorkspaceSummary {
  id: string;
  title: string;
  goal: string;
  status: WorkspaceStatus;
  visibility: Visibility;
  role?: string;
  is_mine?: boolean;
  owner_id?: string;
  owner_name?: string;
  created_at: string;
  updated_at: string;
  last_opened_at: string;
  context: WorkspaceContext;
  artifact_count: number;
  artifacts: Array<{ id: string; name: string; kind: string; size: number; version: number; updated_at: string }>;
  step_total: number;
  step_done: number;
  next_step: WorkspaceStep | null;
  delivery_count: number;
  last_delivery: { result_id: string; created_at: string } | null;
  last_message: { content: string; created_at: string } | null;
  conversation_id?: string;
}

export interface WorkspaceHandoff {
  workspace_id: string;
  step_id: string;
  title: string;
  markdown: string;
}

export interface WorkspaceAgentContext {
  schema_version: number;
  generated_at: string;
  digest: string;
  workspace: {
    id: string;
    title: string;
    goal: string;
    status: string;
    visibility: string;
    created_at: string;
    updated_at: string;
  };
  requirement: string;
  business: WorkspaceBusiness | null;
  capabilities: Array<{ key: string; version: string; name: string; detail: string; ref: string }>;
  primary_capability: WorkspaceCapability | null;
  agents: WorkspaceAgent[];
  runtime: WorkspaceRuntime | null;
  prepared_at: string;
  inputs: Array<{
    id: string;
    kind: string;
    name: string;
    ref: string;
    detail: string;
    sha256: string | null;
    size: number;
    content?: string;
  }>;
  artifacts: Array<{
    id: string;
    name: string;
    kind: string;
    sha256: string;
    size: number;
    version: number;
    source: string;
    agent: string;
    execution_id: string;
    content?: string;
  }>;
  executions: Array<{
    id: string;
    step_id: string;
    result_id: string;
    run_id: string;
    artifact_ids: string[];
    created_at: string;
  }>;
  plan: WorkspaceStep[];
  messages: Array<{ id: string; role: string; kind: string; content: string; meta: Record<string, unknown>; created_at: string }>;
  permissions: Record<string, unknown>;
}

export interface WorkspaceSubmitResult {
  delivery: WorkspaceDelivery;
  result_id: string;
  run_id: string;
  visibility: Visibility;
  artifacts: Array<{ name: string; sha256: string; size: number }>;
  message: string;
}

/* ---------- 事件健康（GET /api/v1/events/health） ---------- */

export interface EventSubscription {
  consumer_id: string;
  label: string;
  event_types: string[];
  status: string;
  created_at: string;
  updated_at: string;
}

export interface EventConsumerOffset {
  consumer_id: string;
  last_seq: number;
  lag: number;
  updated_at: string | null;
}

export interface EventWorkspaceHealth {
  workspace_id: string;
  title: string;
  events: number;
  last_seq: number;
  max_lag: number;
  oldest_unconsumed_at: string | null;
  oldest_age_seconds: number;
  consumers: EventConsumerOffset[];
}

export interface EventHealth {
  generated_at: string;
  subscriptions: EventSubscription[];
  totals: {
    workspaces: number;
    events: number;
    subscriptions: number;
    lag: number;
    oldest_age_seconds: number;
    errors: number;
  };
  workspaces: EventWorkspaceHealth[];
}

export interface TeamSharedWork {
  id: string;
  title: string;
  status: string;
  visibility: string;
  owner_id: string;
  owner_name: string;
  updated_at: string;
}

export interface TeamMember {
  id: string;
  account: string;
  name: string;
  team: string;
  scopes: string[];
  is_self: boolean;
  shared_work_count: number;
  shared_works: TeamSharedWork[];
  last_active_at: string | null;
}

export interface TeamDirectory {
  current: { id: string; account: string; name: string; team: string } | null;
  teams: Array<{ key: string; member_count: number }>;
  items: TeamMember[];
}

export interface CreateTeamMemberInput {
  name: string;
  account: string;
  team: string;
  password: string;
  scopes: string[];
}

export type HubMessageChannel = 'notice' | 'conversation' | 'handoff' | 'command' | 'alert' | 'event';

export interface HubMessageParty {
  type: string;
  id: string;
  name: string;
}

export interface HubMessage {
  id: string;
  channel: HubMessageChannel;
  kind: string;
  title: string;
  body: string;
  sender: HubMessageParty;
  recipient: HubMessageParty;
  workspace_id: string;
  workspace_title: string;
  priority: 'low' | 'normal' | 'high';
  state: string;
  link: string;
  created_at: string;
  read: boolean;
  is_sent: boolean;
  read_count?: number;
  bucket?: 'action' | 'fyi';
  action_label?: string;
  source_event?: string;
}

export interface HubMessageChannelInfo {
  key: HubMessageChannel;
  label: string;
  group: 'message' | 'signal';
  count: number;
  unread: number;
}

export interface HubMessageList {
  box: 'inbox' | 'sent';
  items: HubMessage[];
  total: number;
  counts: { total: number; unread: number; sent: number; action?: number; action_unread?: number };
  channels: HubMessageChannelInfo[];
}

export interface HubMessageSummary {
  unread: number;
  total: number;
  action?: number;
  action_unread?: number;
}

export interface SendHubMessageInput {
  kind: 'notice' | 'task';
  title: string;
  body: string;
  recipient_type: 'person' | 'team' | 'company';
  recipient_id?: string;
  priority: 'low' | 'normal' | 'high';
}

export type AgentMessageKind = 'command' | 'handoff' | 'event';

export interface AgentMessageItem {
  id: string;
  seq?: number;
  kind: AgentMessageKind;
  channel: AgentMessageKind;
  title: string;
  summary: string;
  workspace_id: string;
  workspace_title: string;
  workspace_mine: boolean;
  sender: HubMessageParty;
  recipient: HubMessageParty;
  status: string;
  status_label: string;
  message_type: string;
  command_type: string;
  event_type: string;
  attempts: number;
  max_attempts: number;
  delivery_policy: string;
  expires_at: string;
  delivered_at: string;
  ack_at: string;
  last_error: string;
  idempotency_key: string;
  correlation_id: string;
  causation_id: string;
  run_id: string;
  conversation_id: string;
  schema_version: number;
  payload: Record<string, unknown>;
  can_resend: boolean;
  created_at: string;
}

export interface AgentMessageTotals {
  all: number;
  commands: number;
  handoffs: number;
  events: number;
  pending: number;
  delivered: number;
  acked: number;
  expired: number;
  failed: number;
  agents: number;
  online_agents: number;
  subscriptions: number;
  lag: number;
  errors: number;
}

export interface AgentMessageListData {
  generated_at: string;
  totals: AgentMessageTotals;
  workspaces: Array<{ id: string; title: string; is_mine: boolean; can_edit: boolean }>;
  agents: Array<{
    id: string;
    name: string;
    role: string;
    agent_id: string;
    runtime: string;
    status: string;
    last_seen_at: string;
  }>;
  items: AgentMessageItem[];
}
