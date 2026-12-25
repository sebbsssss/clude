import { lazy, useEffect } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './hooks/useAuth';
import { AuthContext } from './hooks/AuthContext';
import { AgentProvider } from './context/AgentContext';
import { Layout } from './components/Layout';
import { Landing } from './pages/Landing';
import { Overview } from './pages/Overview';
import { PageBoundary } from './components/PageBoundary';
import { loadPage } from './lib/load-page';

// Only the overview and the landing page are in the main file; the other pages have their own. (The
// landing page has to stay: its style sheet imports a font from another host. Where that host is
// blocked, a style sheet that is loaded later counts as failed, and its page with it.)
//
// There is no <Suspense> on purpose: without it React keeps the present screen until the new page is
// there, while a fallback, once shown, would stay for at least 300 ms.
const loadExplore = () => import('./pages/ExploreScreen').then((m) => m.ExploreScreen);
const loadWiki = () => import('./pages/WikiScreen').then((m) => m.WikiScreen);
const loadExport = () => import('./pages/ExportScreen').then((m) => m.ExportScreen);
const loadSettings = () => import('./pages/SettingsScreen').then((m) => m.SettingsScreen);

const ExploreScreen = lazy(() => loadPage(loadExplore));
const WikiScreen = lazy(() => loadPage(loadWiki));
const ExportScreen = lazy(() => loadPage(loadExport));
const SettingsScreen = lazy(() => loadPage(loadSettings));
const Constellation = lazy(() => loadPage(() => import('./pages/Constellation').then((m) => m.Constellation)));
// Kept for the public /showcase routes (separate from the signed-in app).
const WikiPacks = lazy(() => loadPage(() => import('./pages/WikiPacks').then((m) => m.WikiPacks)));
const Wiki = lazy(() => loadPage(() => import('./pages/Wiki/Wiki').then((m) => m.Wiki)));
const LiveGraph = lazy(() => loadPage(() => import('./pages/showcase/LiveGraph').then((m) => m.default)));
const DashboardPreview = lazy(() => loadPage(() => import('./pages/showcase/DashboardPreview').then((m) => m.default)));

function AuthenticatedApp() {
  const { pathname } = useLocation();

  // Once the first screen is up, fetch the other pages of the menu: opening them then waits for no
  // download, and a tab that stays open across a deploy already has them. A failure does not matter
  // here, opening the page tries again.
  useEffect(() => {
    const timer = setTimeout(() => {
      for (const load of [loadExplore, loadWiki, loadExport, loadSettings]) load().catch(() => {});
    }, 2000);
    return () => clearTimeout(timer);
  }, []);

  return (
    <AgentProvider>
      <Layout>
        <PageBoundary path={pathname}>
          <Routes>
            <Route path="/" element={<Overview />} />
            <Route path="/explore" element={<ExploreScreen />} />
            <Route path="/wiki" element={<WikiScreen />} />
            <Route path="/export" element={<ExportScreen />} />
            <Route path="/settings" element={<SettingsScreen />} />
            {/* Private per-account view: gated inside the component (ansem@clude.io only). */}
            <Route path="/constellation" element={<Constellation />} />
            {/* Legacy paths → their new home, so nothing 404s. */}
            <Route path="/timeline" element={<Navigate to="/explore" replace />} />
            <Route path="/entities" element={<Navigate to="/explore" replace />} />
            <Route path="/brain" element={<Navigate to="/explore" replace />} />
            <Route path="/decay" element={<Navigate to="/explore" replace />} />
            <Route path="/packs" element={<Navigate to="/export" replace />} />
            <Route path="/wiki-packs" element={<Navigate to="/wiki" replace />} />
            <Route path="/file-memory" element={<Navigate to="/export" replace />} />
            <Route path="/setup" element={<Navigate to="/settings" replace />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </PageBoundary>
      </Layout>
    </AgentProvider>
  );
}

export default function App() {
  const auth = useAuth();
  const location = useLocation();

  // Public showcase routes — no auth required, bypasses Landing.
  // Judges / general visitors land here without needing a wallet.
  if (location.pathname.startsWith('/showcase')) {
    return (
      <PageBoundary path={location.pathname}>
        <Routes>
          <Route path="/showcase/graph" element={<LiveGraph />} />
          <Route path="/showcase/wiki" element={<Wiki showcase />} />
          <Route path="/showcase/dashboard" element={<DashboardPreview />} />
          <Route path="/showcase/packs" element={
            <div style={{
              minHeight: '100vh',
              background: 'var(--bg)',
              color: 'var(--text)',
              padding: '40px',
            }}>
              <WikiPacks />
            </div>
          } />
          <Route path="/showcase/*" element={<Navigate to="/showcase/graph" replace />} />
        </Routes>
      </PageBoundary>
    );
  }

  if (!auth.ready) return null;

  if (!auth.authenticated) {
    return (
      <AuthContext.Provider value={auth}>
        <Landing />
      </AuthContext.Provider>
    );
  }

  // Unique key per auth session — forces full unmount/remount of all children
  // when switching between wallet and API key login
  const identity = auth.authMode === 'cortex'
    ? `cortex-${localStorage.getItem('cortex_api_key')?.slice(-8) || ''}`
    : `privy-${auth.walletAddress || ''}`;

  return (
    <AuthContext.Provider value={auth} key={identity}>
      <AuthenticatedApp />
    </AuthContext.Provider>
  );
}
