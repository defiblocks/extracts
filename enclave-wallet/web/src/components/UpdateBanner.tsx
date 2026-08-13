import { useState, useEffect, useRef, useCallback } from 'react';
import { ArrowUpCircle } from 'lucide-react';
import * as api from '../api/client';

export function UpdateBanner() {
  const [available, setAvailable] = useState(false);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const check = useCallback(async () => {
    try {
      const res = await api.getUpdateStatus();
      if (!mountedRef.current) return;
      setCurrentVersion(res.currentVersion);
      setLatestVersion(res.latestVersion);
      setAvailable(res.updateAvailable);
    } catch { /* silent */ }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // Defer the first check to the next macrotask. Calling `check()` (which
    // triggers setState) synchronously inside the effect body trips
    // react-hooks/set-state-in-effect. setTimeout(..., 0) runs after the
    // commit phase so React treats it as an external-event update,
    // satisfying the rule without changing user-visible behaviour.
    const initial = setTimeout(check, 0);
    // Re-check every 30 min
    const interval = setInterval(check, 30 * 60 * 1000);
    return () => {
      mountedRef.current = false;
      clearTimeout(initial);
      clearInterval(interval);
    };
  }, [check]);

  if (!available || !currentVersion || !latestVersion) return null;

  return (
    <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-center gap-3">
      <ArrowUpCircle className="h-5 w-5 text-amber-600 flex-shrink-0" />
      <p className="text-sm text-amber-800">
        v{currentVersion} installed — <span className="font-semibold">v{latestVersion}</span> available.
        Go to <span className="font-medium">Settings → Software Update</span> to update.
      </p>
    </div>
  );
}
