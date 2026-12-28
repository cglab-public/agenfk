import { useEffect } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, MeResponse, ProvidersResponse } from './api';
import { LoginPage } from './pages/Login';
import { SetupPage } from './pages/Setup';
import { AdminAudit } from './pages/AdminAudit';
import { RecoverPage } from './pages/Recover';
import { OrgPage } from './pages/Org';
import { PrOverviewPage } from './pages/PrOverview';
import { AdherencePage } from './pages/Adherence';
import { UsagePage } from './pages/Usage';
import { UserDetailPage } from './pages/UserDetail';
import { ConnectPage } from './pages/Connect';
import { AdminLayout, AdminAuth, AdminKeys, AdminUsers, AdminInstallations } from './pages/Admin';
import { AdminFlows } from './pages/AdminFlows';
import { AdminUpgrades } from './pages/AdminUpgrades';
import { AdminRepoint } from './pages/AdminRepoint';
import { AdminIdentities } from './pages/AdminIdentities';
import { AdminModels } from './pages/AdminModels';
import { AdminOrg } from './pages/AdminOrg';
import { AdminJira } from './pages/AdminJira';
import { AdminRepos } from './pages/AdminRepos';
import { AdminAirlock } from './pages/AdminAirlock';
import { AdminOverview } from './pages/AdminOverview';
import { Layout } from './components/Layout';

function useMe() {
  return useQuery<MeResponse | null>({
    queryKey: ['me'],
    queryFn: async () => {
      try { return (await api.get('/auth/me')).data; }
      catch { return null; }
    },
  });
}

function useProviders() {
  return useQuery<ProvidersResponse>({
    queryKey: ['providers'],
    queryFn: async () => (await api.get('/auth/providers')).data,
  });
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const me = useMe();
  const providers = useProviders();
  const nav = useNavigate();
  const location = useLocation();
  useEffect(() => {
    if (!me.isLoading && !me.data) {
      if (providers.data?.requiresSetup) nav('/setup');
      else {
        const dest = `${location.pathname}${location.search}`;
        const nextQuery = dest && dest !== '/' ? `?next=${encodeURIComponent(dest)}` : '';
        nav(`/login${nextQuery}`);
      }
    }
  }, [me.isLoading, me.data, providers.data, nav, location.pathname, location.search]);
  if (me.isLoading || !me.data) return <div className="p-8 bg-canvas text-ink-tertiary min-h-screen">Loading…</div>;
  return <>{children}</>;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/setup" element={<SetupPage />} />
      <Route path="/recover" element={<RecoverPage />} />
      <Route path="/connect" element={<RequireAuth><ConnectPage /></RequireAuth>} />
      <Route path="/" element={<RequireAuth><Layout><OrgPage /></Layout></RequireAuth>} />
      <Route path="/prs" element={<RequireAuth><Layout><PrOverviewPage /></Layout></RequireAuth>} />
      <Route path="/adherence" element={<RequireAuth><Layout><AdherencePage /></Layout></RequireAuth>} />
      <Route path="/usage" element={<RequireAuth><Layout><UsagePage /></Layout></RequireAuth>} />
      <Route path="/users/:userKey" element={<RequireAuth><Layout><UserDetailPage /></Layout></RequireAuth>} />
      <Route path="/admin" element={<RequireAuth><Layout><AdminLayout /></Layout></RequireAuth>}>
        <Route path="auth" element={<AdminAuth />} />
        <Route path="keys" element={<AdminKeys />} />
        <Route path="users" element={<AdminUsers />} />
        <Route path="flows" element={<AdminFlows />} />
        <Route path="upgrades" element={<AdminUpgrades />} />
        <Route path="installations" element={<AdminInstallations />} />
        {/* Both now live inside Organization; the old URLs are kept so
            bookmarks and links in older docs do not dead-end. */}
        <Route path="child-hubs" element={<Navigate to="/admin/org#child-hubs" replace />} />
        <Route path="parent-hub" element={<Navigate to="/admin/org#parent-hub" replace />} />
        <Route path="repoint" element={<AdminRepoint />} />
        <Route path="identities" element={<AdminIdentities />} />
        <Route path="models" element={<AdminModels />} />
        <Route path="jira" element={<AdminJira />} />
        <Route path="repos" element={<AdminRepos />} />
        <Route path="airlock" element={<AdminAirlock />} />
        <Route path="audit" element={<AdminAudit />} />
        <Route path="org" element={<AdminOrg />} />
        <Route index element={<AdminOverview />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
