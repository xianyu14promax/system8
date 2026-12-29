import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from './components/toast';
import { Loading } from './components/ui';
import { useHandoff, useResult, useSession } from './lib/queries';
import { ApiError } from './lib/api';
import { Shell } from './app/Shell';
import { Login } from './pages/Login';
import { Home } from './pages/Home';
import { Connect } from './pages/Connect';
import { TaskThread } from './pages/TaskThread';
import { WorkList } from './pages/WorkList';
import { InboxPage } from './pages/Inbox';
import { Collaboration } from './pages/Collaboration';
import { TeamPage } from './pages/Team';
import { AutomationPage } from './pages/Automation';
import { DataOverview } from './pages/DataOverview';
import { DataAssetList, DataMetricRecord } from './pages/DataAssets';
import { DataImport } from './pages/DataImport';
import { DataExport } from './pages/DataExport';
import { PartiesPage, PartyRecordPage } from './pages/Parties';
import { ContractsPage, ContractRecordPage } from './pages/Contracts';
import { ModelsPage } from './pages/Models';
import { CapabilityHub, AgentHub, IdentityHub } from './pages/Hubs';
import { CapabilityDetail } from './pages/CapabilityDetail';
import { Knowledge } from './pages/Knowledge';
import { KnowledgeDocPage } from './pages/KnowledgeDoc';
import { Experience } from './pages/Experience';
import { AgentConnectionsPage } from './pages/AgentConnections';
import { LocalGatewayPage } from './pages/LocalGateway';
import { Deliveries } from './pages/Deliveries';
import { ArtifactVersions } from './pages/ArtifactVersions';
import { Governance } from './pages/Governance';
import { AuditPage } from './pages/Audit';
import { PublisherHome } from './pages/publisher/PublisherHome';
import { PublisherNew } from './pages/publisher/PublisherNew';
import { PublisherDetail } from './pages/publisher/PublisherDetail';
import { DraftEditor } from './pages/publisher/DraftEditor';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { refetchOnWindowFocus: false, staleTime: 15_000 },
  },
});

function Boot() {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>
      <div style={{ display: 'grid', gap: 10, width: 260 }}>
        <div className="kicker">SYSTEM 8 / CAPABILITY CLOUD</div>
        <div className="skeleton">
          <div className="skeleton-line" />
          <div className="skeleton-line" style={{ width: '70%' }} />
        </div>
      </div>
    </div>
  );
}

/** 全部任务：默认任务列表；?view=delivered 时就是原来的交付列表（旧 /deliveries 入口）。 */
function TasksRoute() {
  const [params] = useSearchParams();
  return params.get('view') === 'delivered' ? <Deliveries /> : <WorkList />;
}

/** 旧 /work/:id 深链并到 /tasks/:id，保留 ?tab= 等参数。 */
function LegacyWorkThreadRoute() {
  const { id = '' } = useParams();
  const location = useLocation();
  return <Navigate to={`/tasks/${encodeURIComponent(id)}${location.search}`} replace />;
}

/** 旧 /deliveries/:id 深链并到所属任务的「验收」页签。 */
function DeliveryRedirect() {
  const { id = '' } = useParams();
  const detail = useResult(id);
  if (detail.isLoading) return <div className="page"><Loading label="正在打开交付" /></div>;
  const data = detail.data as (typeof detail.data & { payload?: { workspace_id?: string }; delivery_id?: string; delivery_card_chat_id?: string }) | undefined;
  const workspaceId = data?.workspace_id || data?.payload?.workspace_id;
  if (!workspaceId) return <Navigate to="/tasks?view=delivered" replace />;
  // 落到包含这张交付卡的消息流会话，并带上 open_delivery 让会话页自动滚动定位到该卡
  const params = new URLSearchParams();
  if (data?.delivery_card_chat_id) params.set('chat', data.delivery_card_chat_id);
  if (data?.delivery_id) params.set('open_delivery', data.delivery_id);
  const qs = params.toString();
  return <Navigate to={`/tasks/${encodeURIComponent(workspaceId)}${qs ? `?${qs}` : ''}`} replace />;
}

/** 旧 /handoffs/:id 深链并到所属任务的「交接」页签。 */
function HandoffRedirect() {
  const { id = '' } = useParams();
  const detail = useHandoff(id);
  if (detail.isLoading) return <div className="page"><Loading label="正在打开交接单" /></div>;
  const workspaceId = detail.data?.handoff.workspace_id;
  return <Navigate to={workspaceId ? `/tasks/${encodeURIComponent(workspaceId)}?tab=handoffs` : '/tasks'} replace />;
}

function CollabRoute() {
  /* 旧 ?workspace= 深链仍然落到那件工作的「协作」tab；协作入口本身改为团队协作。 */
  const [params] = useSearchParams();
  const workspace = params.get('workspace');
  return <Navigate to={workspace ? `/tasks/${encodeURIComponent(workspace)}?tab=collab` : '/collab/team'} replace />;
}

function CapabilityUpdateRoute() {
  /* 升级是动作，走右侧抽屉，不做整页。 */
  const params = useParams();
  const name = params.name ?? '';
  return <Navigate to={`/capabilities/${encodeURIComponent(name)}?update=1`} replace />;
}

function LegacyKnowledgeDocRoute() {
  const { docId = '' } = useParams();
  return <Navigate to={`/data/knowledge/${encodeURIComponent(docId)}`} replace />;
}

/** 旧 /plan 并到任务线程的「计划」页签；?legacy=1 保留旧协作画布。 */
function PlanRoute() {
  const [params] = useSearchParams();
  const workspace = params.get('workspace');
  if (params.get('legacy') === '1') return <Collaboration />;
  return <Navigate to={workspace ? `/tasks/${encodeURIComponent(workspace)}?tab=plan` : '/tasks'} replace />;
}

function Root() {
  const [lost, setLost] = useState(false);
  const session = useSession();

  useEffect(() => {
    const handler = () => setLost(true);
    window.addEventListener('s8:unauth', handler);
    return () => window.removeEventListener('s8:unauth', handler);
  }, []);

  if (session.isLoading) return <Boot />;

  const unauthorized = lost || (session.isError && session.error instanceof ApiError && session.error.status === 401);

  if (unauthorized || !session.data) {
    return <Login onSuccess={() => setLost(false)} />;
  }

  return (
    <Shell session={session.data}>
      <Routes>
        {/* 任务主线 */}
        <Route index element={<Home />} />
        <Route path="tasks" element={<TasksRoute />} />
        <Route path="tasks/:id" element={<TaskThread />} />
        <Route path="inbox" element={<InboxPage />} />
        <Route path="chat" element={<Navigate to="/" replace />} />
        <Route path="chat/:id" element={<LegacyWorkThreadRoute />} />
        <Route path="work" element={<Navigate to="/tasks" replace />} />
        <Route path="work/:id" element={<LegacyWorkThreadRoute />} />
        <Route path="work/:id/artifacts/:artifactId" element={<ArtifactVersions />} />
        <Route path="deliveries" element={<Navigate to="/tasks?view=delivered" replace />} />
        <Route path="deliveries/new" element={<Navigate to="/tasks?view=delivered&new=1" replace />} />
        <Route path="deliveries/:id" element={<DeliveryRedirect />} />
        <Route path="handoffs/:id" element={<HandoffRedirect />} />
        <Route path="plan" element={<PlanRoute />} />

        {/* 收件箱的旧地址 */}
        <Route path="messages" element={<Navigate to="/inbox?tab=notices" replace />} />
        <Route path="messages/agents" element={<Navigate to="/inbox?tab=agents" replace />} />

        {/* 资料 */}
        <Route path="data" element={<DataOverview />} />
        <Route path="data/knowledge" element={<div className="page"><Knowledge /></div>} />
        <Route path="data/knowledge/:docId" element={<div className="page"><KnowledgeDocPage /></div>} />
        <Route path="data/assets" element={<DataAssetList />} />
        <Route path="data/assets/:name" element={<DataMetricRecord />} />
        <Route path="data/:name" element={<DataMetricRecord />} />
        <Route path="data/import" element={<DataImport />} />
        <Route path="data/export" element={<DataExport />} />
        <Route path="knowledge" element={<Navigate to="/data/knowledge" replace />} />
        <Route path="knowledge/:docId" element={<LegacyKnowledgeDocRoute />} />
        <Route path="collab/parties" element={<PartiesPage />} />
        <Route path="collab/parties/:id" element={<PartyRecordPage />} />
        <Route path="collab/contracts" element={<ContractsPage />} />
        <Route path="collab/contracts/:id" element={<ContractRecordPage />} />
        <Route path="parties" element={<PartiesPage />} />
        <Route path="memory" element={<IdentityHub defaultTab="memory" />} />
        <Route path="experience" element={<Experience />} />

        {/* 自动化 */}
        <Route path="automation" element={<AutomationPage />} />

        {/* 连接 */}
        <Route path="models" element={<ModelsPage />} />
        <Route path="capabilities" element={<CapabilityHub />} />
        <Route path="capabilities/mine" element={<CapabilityHub defaultTab="mine" />} />
        <Route path="capabilities/:name" element={<CapabilityDetail />} />
        <Route path="capabilities/:name/update" element={<CapabilityUpdateRoute />} />
        <Route path="verifications" element={<Navigate to="/capabilities?tab=verify" replace />} />
        <Route path="publisher" element={<PublisherHome />} />
        <Route path="publisher/new" element={<PublisherNew />} />
        <Route path="publisher/drafts/:id" element={<DraftEditor />} />
        <Route path="publisher/:name" element={<PublisherDetail />} />
        <Route path="feedback" element={<CapabilityHub defaultTab="feedback" />} />
        <Route path="packages" element={<CapabilityHub defaultTab="packages" />} />
        <Route path="skills" element={<CapabilityHub defaultTab="skills" />} />
        <Route path="standards" element={<CapabilityHub defaultTab="standards" />} />
        <Route path="tools" element={<AgentHub defaultTab="tools" />} />
        <Route path="agent" element={<AgentHub />} />
        <Route path="agents" element={<AgentConnectionsPage />} />
        <Route path="gateway" element={<LocalGatewayPage />} />
        <Route path="connect" element={<Connect />} />

        {/* 治理 */}
        <Route path="collab/team" element={<TeamPage />} />
        <Route path="collab" element={<CollabRoute />} />
        <Route path="team" element={<Navigate to="/collab/team" replace />} />
        <Route path="identity" element={<IdentityHub />} />
        <Route path="settings" element={<Navigate to="/identity" replace />} />
        <Route path="governance" element={<Governance />} />
        <Route path="audit" element={<AuditPage />} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Shell>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <BrowserRouter>
          <Root />
        </BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  );
}