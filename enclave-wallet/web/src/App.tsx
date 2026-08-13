import { useState, useEffect, useCallback, useRef } from 'react';
import { Spinner } from './components/ui/Spinner';
import { Alert } from './components/ui/Alert';
import { Button } from './components/ui/Button';
import { Layout, type Page } from './components/Layout';
import { Setup } from './pages/Setup';
import { Unlock } from './pages/Unlock';
import { Dashboard } from './pages/Dashboard';
import { Tasks } from './pages/Tasks';
import { Settings } from './pages/Settings';
import { Security } from './pages/Security';
import { Devices } from './pages/Devices';
import { Notifications } from './pages/Notifications';
import * as api from './api/client';

type AppState = 'loading' | 'error' | 'setup' | 'setup-2fa' | 'unlock' | 'main';

function App() {
  const [state, setState] = useState<AppState>('loading');
  const [errorMessage, setErrorMessage] = useState('');
  const [activePage, setActivePage] = useState<Page>('dashboard');
  const [merchantName, setMerchantName] = useState<string | undefined>();
  const [agentRunning, setAgentRunning] = useState(false);
  const mountedRef = useRef(true);

  const checkStatus = useCallback(async () => {
    setState('loading');
    setErrorMessage('');

    try {
      const h = await api.getHealth();
      if (!h.ok) {
        setState('error');
        setErrorMessage('Server returned unhealthy status.');
        return;
      }
    } catch {
      setState('error');
      setErrorMessage('Cannot reach the server. Make sure it is running.');
      return;
    }

    try {
      // /status is public — no auth needed
      const s = await api.getStatus();

      if (!s.setupComplete) {
        setState('setup');
        return;
      }

      if (!s.unlocked) {
        setState('unlock');
        return;
      }

      // Guard: if TOTP exists in enclave but user never saw the QR
      // (e.g. PCR0 approval interrupted setup flow and user refreshed).
      // Only triggers when wallet is unlocked (same session) — if locked,
      // the unlock page requires TOTP code, and user goes through recovery
      // if they don't have it.
      if (s.totpSetupPending) {
        setState('setup-2fa');
        return;
      }

      // Wallet is unlocked — check if we have a valid session token
      if (!api.getAuthToken()) {
        // No token (closed tab / expired) — need to re-authenticate
        // Agent keeps running, just need a new UI session
        setState('unlock');
        return;
      }

      // Verify the token is still valid by making an authenticated request
      try {
        await api.getSecurityStatus();
      } catch (err) {
        if (err instanceof api.ApiError && err.status === 401) {
          api.clearAuthToken();
          setState('unlock');
          return;
        }
      }

      setAgentRunning(s.agentRunning);
      setState('main');

      // Fetch merchant name in background
      try {
        const agentStatus = await api.getAgentStatus();
        if (mountedRef.current) {
          const merchant = agentStatus.merchant as { businessName?: string } | undefined;
          setMerchantName(merchant?.businessName ?? undefined);
        }
      } catch {
        // ignore — merchant name is optional
      }
    } catch {
      setState('error');
      setErrorMessage('Failed to check status.');
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // Defer the initial status fetch to the next macrotask. checkStatus
    // calls setState synchronously; calling it directly inside the effect
    // body trips react-hooks/set-state-in-effect.
    const initial = setTimeout(checkStatus, 0);
    return () => {
      mountedRef.current = false;
      clearTimeout(initial);
    };
  }, [checkStatus]);

  // Poll status for auto-lock and session expiry detection when in main state
  useEffect(() => {
    if (state !== 'main') return;

    const interval = setInterval(async () => {
      try {
        const s = await api.getStatus();
        if (!mountedRef.current) return;
        setAgentRunning(s.agentRunning);
        if (!s.unlocked) {
          api.clearAuthToken();
          setState('unlock');
          return;
        }
        // Also verify session token is still valid
        if (!api.getAuthToken()) {
          setState('unlock');
        }
      } catch {
        // ignore
      }
    }, 10_000);

    return () => clearInterval(interval);
  }, [state]);

  // Idle logout: 20 minutes of no user interaction → clear session and redirect to login.
  // Server-side background polling doesn't count — only real user input (mouse/keyboard/touch)
  // resets the timer. Works together with the server's 12h absolute session max.
  const IDLE_TIMEOUT_MS = 20 * 60 * 1000;
  // Lazy-initialise the idle-clock ref. Calling Date.now() directly as a
  // useRef argument trips react-hooks/purity even though the value is only
  // captured on first render. The lazy initializer pattern (function passed
  // to useState) defers the call until React decides to evaluate it, which
  // satisfies the rule. The setter is discarded — we only need the ref.
  const [lastActivityRef] = useState<{ current: number }>(() => ({ current: Date.now() }));
  useEffect(() => {
    if (state !== 'main') return;

    const markActive = () => { lastActivityRef.current = Date.now(); };
    const events = ['mousedown', 'keydown', 'touchstart', 'scroll'] as const;
    for (const ev of events) window.addEventListener(ev, markActive, { passive: true });

    const idleInterval = setInterval(() => {
      if (!mountedRef.current) return;
      if (Date.now() - lastActivityRef.current >= IDLE_TIMEOUT_MS) {
        api.clearAuthToken();
        setState('unlock');
      }
    }, 30_000);

    // Reset timer when (re)entering main state
    lastActivityRef.current = Date.now();

    return () => {
      for (const ev of events) window.removeEventListener(ev, markActive);
      clearInterval(idleInterval);
    };
  }, [state]);

  async function handleLock() {
    // Logout: clear session only — do NOT stop the agent (it should keep running 24/7)
    // The /lock endpoint pauses task execution; logout should only end the UI session.
    api.clearAuthToken();
    setState('unlock');
  }

  if (state === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center space-y-3">
          <Spinner className="h-8 w-8 mx-auto text-primary-dark" />
          <p className="text-sm text-gray">Connecting...</p>
        </div>
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <div className="w-full max-w-sm space-y-4">
          <Alert type="error">{errorMessage}</Alert>
          <Button variant="outline" className="w-full" onClick={checkStatus}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (state === 'setup') {
    return <Setup onComplete={checkStatus} />;
  }

  if (state === 'setup-2fa') {
    return <Setup onComplete={checkStatus} resumeTwoFactor onNeedRecovery={() => setState('unlock')} />;
  }

  if (state === 'unlock') {
    return <Unlock onUnlock={checkStatus} />;
  }

  // state === 'main'
  return (
    <Layout
      activePage={activePage}
      onNavigate={setActivePage}
      merchantName={merchantName}
      agentRunning={agentRunning}
      onLock={handleLock}
    >
      {activePage === 'dashboard' && <Dashboard agentRunning={agentRunning} />}
      {activePage === 'tasks' && <Tasks />}
      {activePage === 'settings' && (
        <Settings onNavigateToSecurity={() => setActivePage('security')} onNavigateToNotifications={() => setActivePage('notifications')} />
      )}
      {activePage === 'devices' && <Devices />}
      {activePage === 'notifications' && <Notifications onBack={() => setActivePage('settings')} />}
      {activePage === 'security' && (
        <Security onResetComplete={checkStatus} onBack={() => setActivePage('settings')} />
      )}
    </Layout>
  );
}

export default App;
