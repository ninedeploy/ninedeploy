import { lazy, Suspense, type ReactNode } from 'react';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { Compass } from 'lucide-react';
import { Layout } from './components/Layout.js';
import { Logo } from './components/Logo.js';
import { TwoFactorGate } from './components/TwoFactorGate.js';
import { Button, Card, EmptyState, FullScreenSpinner } from './components/ui.js';
import { useAuth } from './lib/auth.js';
import { useT } from './lib/i18n.js';
import { usePanelLayout } from './lib/layout.js';
import { WorkspaceProvider } from './lib/workspace.js';
import { TagScopeProvider } from './lib/projects.js';
import { ModeProvider } from './lib/mode.js';

/**
 * Every route is code-split. The landing bundle carries only the shell
 * (router, providers, layout); each page — with its charts, terminals and
 * wizards — is fetched on first navigation. Before this, the single index
 * chunk shipped all 30+ routes to every first paint (~1 MB raw).
 */
const Login = lazy(() => import('./routes/Login.js').then((m) => ({ default: m.Login })));
const ForgotPassword = lazy(() => import('./routes/ForgotPassword.js').then((m) => ({ default: m.ForgotPassword })));
const ResetPassword = lazy(() => import('./routes/ResetPassword.js').then((m) => ({ default: m.ResetPassword })));
const AcceptInvite = lazy(() => import('./routes/AcceptInvite.js').then((m) => ({ default: m.AcceptInvite })));
const OAuthAuthorize = lazy(() => import('./routes/OAuthAuthorize.js').then((m) => ({ default: m.OAuthAuthorize })));
const ForwardAuthPage = lazy(() => import('./routes/forwardAuth/ForwardAuthPage.js').then((m) => ({ default: m.ForwardAuthPage })));
const Monitoring = lazy(() => import('./routes/Monitoring.js').then((m) => ({ default: m.Monitoring })));
const About = lazy(() => import('./routes/About.js').then((m) => ({ default: m.About })));
const Backups = lazy(() => import('./routes/Backups.js').then((m) => ({ default: m.Backups })));
const Dashboard = lazy(() => import('./routes/Dashboard.js').then((m) => ({ default: m.Dashboard })));
const Databases = lazy(() => import('./routes/Databases.js').then((m) => ({ default: m.Databases })));
const DatabaseDetail = lazy(() => import('./routes/DatabaseDetail.js').then((m) => ({ default: m.DatabaseDetail })));
const Domains = lazy(() => import('./routes/Domains.js').then((m) => ({ default: m.Domains })));
const DomainTransferAccept = lazy(() =>
  import('./routes/DomainTransferAccept.js').then((m) => ({ default: m.DomainTransferAccept })),
);
const Home = lazy(() => import('./routes/Home.js').then((m) => ({ default: m.Home })));
const NewStart = lazy(() => import('./routes/NewStart.js').then((m) => ({ default: m.NewStart })));
const NewResource = lazy(() => import('./routes/NewResource.js').then((m) => ({ default: m.NewResource })));
const Hub = lazy(() => import('./routes/Hub.js').then((m) => ({ default: m.Hub })));
const ManifestCreator = lazy(() => import('./routes/ManifestCreator.js').then((m) => ({ default: m.ManifestCreator })));
const ServiceDetail = lazy(() => import('./routes/service/index.js').then((m) => ({ default: m.ServiceDetail })));
const ServicesList = lazy(() => import('./routes/ServicesList.js').then((m) => ({ default: m.ServicesList })));
const Servers = lazy(() => import('./routes/Servers.js').then((m) => ({ default: m.Servers })));
const Settings = lazy(() => import('./routes/settings/index.js').then((m) => ({ default: m.Settings })));
const Sources = lazy(() => import('./routes/Sources.js').then((m) => ({ default: m.Sources })));
const Topology = lazy(() => import('./routes/Topology.js').then((m) => ({ default: m.Topology })));
const Tunnels = lazy(() => import('./routes/Tunnels.js').then((m) => ({ default: m.Tunnels })));
const Users = lazy(() => import('./routes/Users.js').then((m) => ({ default: m.Users })));
const Workspaces = lazy(() => import('./routes/Workspaces.js').then((m) => ({ default: m.Workspaces })));
const Volumes = lazy(() => import('./routes/Volumes.js').then((m) => ({ default: m.Volumes })));
const Networks = lazy(() => import('./routes/Networks.js').then((m) => ({ default: m.Networks })));
const DockerDashboard = lazy(() => import('./routes/Docker.js').then((m) => ({ default: m.DockerDashboard })));
const Traefik = lazy(() => import('./routes/Traefik.js').then((m) => ({ default: m.Traefik })));
const Terminals = lazy(() => import('./routes/Terminals.js').then((m) => ({ default: m.Terminals })));
const Activity = lazy(() => import('./routes/Activity.js').then((m) => ({ default: m.Activity })));
const Projects = lazy(() => import('./routes/Projects.js').then((m) => ({ default: m.Projects })));
const Labels = lazy(() => import('./routes/Labels.js').then((m) => ({ default: m.Labels })));
const Deploys = lazy(() => import('./routes/Deploys.js').then((m) => ({ default: m.Deploys })));
const Doctor = lazy(() => import('./routes/Doctor.js').then((m) => ({ default: m.Doctor })));
const GithubAppCallback = lazy(() => import('./routes/githubApps/GithubAppPages.js').then((m) => ({ default: m.GithubAppCallback })));
const GithubAppInstalled = lazy(() => import('./routes/githubApps/GithubAppPages.js').then((m) => ({ default: m.GithubAppInstalled })));

function RequireAuth({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const location = useLocation();
  // 0.13: the query string travels too — GitHub's redirect to
  // /github-apps/callback carries its single-use `code` and `state` there.
  if (!user) return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  // G1.4: a workspace that requires 2FA holds the session to enrolment.
  return <TwoFactorGate>{children}</TwoFactorGate>;
}

/**
 * r505: the only route that accepts SSO tokens (lib/sso.ts took them during
 * the auth provider's first render, nonce-checked). Once the session has
 * loaded it forwards to the validated return path; a refused or empty
 * hand-off goes to the login page, which explains why.
 */
function SsoCallback() {
  const { user, ssoReturnTo } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  return <Navigate to={ssoReturnTo ?? '/'} replace />;
}

/** The two pages that the compact layout draws its own way. */
function ByLayout({ compact, classic }: { compact: ReactNode; classic: ReactNode }) {
  const { isCompact } = usePanelLayout();
  return isCompact ? compact : classic;
}

/** Wildcard fallback for unknown paths. */
function NotFound() {
  const t = useT();
  return (
    <Card>
      <EmptyState
        icon={<Compass size={26} />}
        title={t('Page not found')}
        hint={t('The page you are looking for does not exist.')}
        action={<Link to="/"><Button size="sm">{t('Back to dashboard')}</Button></Link>}
      />
    </Card>
  );
}

/** Signed in, but the panel does not answer. The address stays, so the page opens where it was. */
function PanelAway({ askAgain, signOut }: { askAgain: () => void; signOut: () => void }) {
  const t = useT();
  return (
    <main className="grid min-h-dvh place-items-center bg-page px-6 text-ink">
      <div role="status" className="flex max-w-md flex-col items-center text-center">
        <Logo className="h-12 w-12 animate-pulse" />
        <h1 className="mt-6 text-balance font-display text-2xl font-bold tracking-tight">{t('Waiting for the panel')}</h1>
        <p className="mt-2 text-dim">{t('It is not answering right now. It may be restarting or updating. You are still signed in, and this page opens as soon as it is back.')}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          <Button onClick={askAgain}>{t('Try now')}</Button>
          <Button variant="ghost" onClick={signOut}>{t('Sign out')}</Button>
        </div>
      </div>
    </main>
  );
}

export default function App() {
  const { loading, askAgain, logout } = useAuth();
  if (askAgain) return <PanelAway askAgain={askAgain} signOut={logout} />;
  if (loading) return <FullScreenSpinner />;

  return (
    // The Suspense boundary IS the navigation loading state: while a route
    // chunk is being fetched, the previous view is swapped for the spinner.
    <Suspense fallback={<FullScreenSpinner />}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/auth/callback" element={<SsoCallback />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        {/* Public invitation accept — shown to anonymous visitors and
            authenticated users alike; the page itself routes them through
            login/register if they are not yet a member. */}
        <Route path="/invite/:token" element={<AcceptInvite />} />
        {/* R4: the OAuth authorization endpoint for remote MCP clients. */}
        <Route
          path="/oauth/authorize"
          element={
            <RequireAuth>
              <OAuthAuthorize />
            </RequireAuth>
          }
        />
        {/* G2.3: a domain behind panel sign-in sends its visitors here. */}
        <Route
          path="/forward-auth"
          element={
            <RequireAuth>
              <ForwardAuthPage />
            </RequireAuth>
          }
        />
        <Route
          element={
            <RequireAuth>
              <WorkspaceProvider>
                <ModeProvider>
                  <TagScopeProvider>
                    <Layout />
                  </TagScopeProvider>
                </ModeProvider>
              </WorkspaceProvider>
            </RequireAuth>
          }
        >
          <Route index element={<ByLayout compact={<Home />} classic={<Dashboard />} />} />
          <Route path="dashboard" element={<Navigate to="/" replace />} />
          <Route path="workspaces" element={<Workspaces />} />
          <Route path="projects" element={<Projects />} />
          <Route path="labels" element={<Labels />} />
          <Route path="services" element={<ServicesList />} />
          <Route path="new" element={<ByLayout compact={<NewStart />} classic={<NewResource />} />} />
          <Route path="hub" element={<Hub />} />
          <Route path="manifest-creator" element={<ManifestCreator />} />
          <Route path="deploys" element={<Deploys />} />
          <Route path="doctor" element={<Doctor />} />
          <Route path="databases" element={<Databases />} />
          <Route path="domains" element={<Domains />} />
          {/* r358: the accept link `lib/domainTransfer.ts` builds and the CLI
              prints. Inside RequireAuth — accepting needs the addressed
              account — so a logged-out recipient goes via /login and back. */}
          <Route path="domains/transfers/:token/accept" element={<DomainTransferAccept />} />
          <Route path="tunnels" element={<Tunnels />} />
          <Route path="users" element={<Users />} />
          <Route path="volumes" element={<Volumes />} />
          <Route path="networks" element={<Networks />} />
          <Route path="docker" element={<DockerDashboard />} />
          <Route path="topology" element={<Topology />} />
          <Route path="backups" element={<Backups />} />
          <Route path="sources" element={<Sources />} />
          {/* 0.13: GitHub App setup redirects (manifest callback, post-install). */}
          <Route path="github-apps/callback" element={<GithubAppCallback />} />
          <Route path="github-apps/installed" element={<GithubAppInstalled />} />
          <Route path="servers" element={<Servers />} />
          <Route path="settings" element={<Settings />} />
          <Route path="about" element={<About />} />
          <Route path="monitoring" element={<Monitoring />} />
          <Route path="activity" element={<Activity />} />
          <Route path="traefik" element={<Traefik />} />
          <Route path="terminals" element={<Terminals />} />
          <Route path="services/:id" element={<ServiceDetail />} />
          <Route path="databases/:id" element={<DatabaseDetail />} />
          {/*
            The catch-all lives INSIDE the Layout so an unknown path
            inside the authed area still shows the sidebar (the second
            group is the default landing pad — see Layout.tsx) instead of
            dropping the user onto a bare "Not found" page. Anything that
            resolves before the authed parent (e.g. /login, /invite/:token)
            still routes normally.
          */}
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
