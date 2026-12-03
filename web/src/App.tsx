import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from './components/toast';
import { useSession } from './lib/queries';
import { ApiError } from './lib/api';
import { Shell } from './app/Shell';
import { Login } from './pages/Login';
import { Workbench } from './pages/Workbench';
import { Capabilities } from './pages/Capabilities';
import { CapabilityDetail } from './pages/CapabilityDetail';
import { Packages } from './pages/Packages';
import { Skills } from './pages/Skills';
import { Standards } from './pages/Standards';
import { Tools } from './pages/Tools';
import { Knowledge } from './pages/Knowledge';
import { KnowledgeDocPage } from './pages/KnowledgeDoc';
import { Memory } from './pages/Memory';
import { Experience } from './pages/Experience';
import { AgentPage } from './pages/Agent';
import { IdentityPage } from './pages/Identity';
import { Deliveries } from './pages/Deliveries';
import { DeliveryDetail } from './pages/DeliveryDetail';
import { DeliveryNew } from './pages/DeliveryNew';
import { Settings } from './pages/Settings';
import { AuditPage } from './pages/Audit';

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
        <Route index element={<Workbench />} />
        <Route path="capabilities" element={<Capabilities />} />
        <Route path="capabilities/:name" element={<CapabilityDetail />} />
        <Route path="packages" element={<Packages />} />
        <Route path="skills" element={<Skills />} />
        <Route path="standards" element={<Standards />} />
        <Route path="tools" element={<Tools />} />
        <Route path="knowledge" element={<Knowledge />} />
        <Route path="knowledge/:docId" element={<KnowledgeDocPage />} />
        <Route path="memory" element={<Memory />} />
        <Route path="experience" element={<Experience />} />
        <Route path="agent" element={<AgentPage />} />
        <Route path="identity" element={<IdentityPage />} />
        <Route path="deliveries" element={<Deliveries />} />
        <Route path="deliveries/new" element={<DeliveryNew />} />
        <Route path="deliveries/:id" element={<DeliveryDetail />} />
        <Route path="settings" element={<Settings />} />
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
