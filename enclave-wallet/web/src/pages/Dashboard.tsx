import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Play, Square, AlertTriangle, Shield, Zap } from 'lucide-react';
import { Card, CardContent } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import { GasWallet } from '../components/GasWallet';
import { ActivityFeed } from '../components/ActivityFeed';
import { PendingRefunds } from '../components/PendingRefunds';
import { ReauthDialog } from '../components/ReauthDialog';
import { cn } from '../lib/utils';
import * as api from '../api/client';
import type { ActivityEntry, GasWalletResponse } from '../api/client';
import { groupByTransaction } from '../lib/activity-helpers';

interface DashboardProps {
  agentRunning: boolean;
}

export function Dashboard({ agentRunning: agentRunningProp }: DashboardProps) {
  const [agentRunning, setAgentRunning] = useState(agentRunningProp);
  const [pendingForwards, setPendingForwards] = useState(0);
  const [pendingRefunds, setPendingRefunds] = useState(0);
  const [gasWallet, setGasWallet] = useState<GasWalletResponse | null>(null);
  const [gasLoading, setGasLoading] = useState(true);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [activityLoading, setActivityLoading] = useState(true);
  const [noExchangeProvider, setNoExchangeProvider] = useState(false);
  const [startStopLoading, setStartStopLoading] = useState(false);
  const [needs2fa, setNeeds2fa] = useState(false);
  const [showReauth, setShowReauth] = useState(false);
  const [error, setError] = useState('');
  const [totpSetup, setTotpSetup] = useState<{ totpUri: string } | null>(null);
  const [currentAgentState, setCurrentAgentState] = useState<string>('SETUP');
  const [activateError, setActivateError] = useState('');
  const [needsPcr0Approval, setNeedsPcr0Approval] = useState(false);
  const mountedRef = useRef(true);
  const autoStartAttempted = useRef(false);

  const fetchData = useCallback(async () => {
    if (!mountedRef.current) return;

    try {
      const [agentRes, gasRes, histRes] = await Promise.allSettled([
        api.getAgentStatus(),
        api.getGasWallet(),
        api.getLogs(),
      ]);

      if (!mountedRef.current) return;

      if (agentRes.status === 'fulfilled') {
        const data = agentRes.value;
        const pending = data.pendingTasks as { forwards?: number; refunds?: number } | undefined;
        setPendingForwards(pending?.forwards ?? 0);
        setPendingRefunds(pending?.refunds ?? 0);
        const state = (data as Record<string, unknown>).agentState as string | undefined;
        if (state) setCurrentAgentState(state);

        if ((state === 'INERT' || state === 'ACTIVE') && !totpSetup && !autoStartAttempted.current) {
          try {
            const totpRes = await api.getTotpSetup();
            if (totpRes.totpUri) {
              setTotpSetup({ totpUri: totpRes.totpUri });
            }
          } catch {
            // TOTP setup hasn't been generated yet — fine, user starts fresh.
          }
        }

        if (state === 'SETUP' && !autoStartAttempted.current) {
          autoStartAttempted.current = true;
          try {
            const result = await api.startAgent();
            if (result.totpUri) setTotpSetup({ totpUri: result.totpUri });
            setAgentRunning(true);
            setCurrentAgentState('INERT');
          } catch (err) {
            const msg = err instanceof api.ApiError ? err.message : String(err);
            const data = err instanceof api.ApiError ? err.data as { code?: string } : undefined;
            if (data?.code === 'UPDATE_APPROVAL_REQUIRED' || msg.includes('approval')) {
              setNeedsPcr0Approval(true);
            }
          }
        }
      }

      if (gasRes.status === 'fulfilled') setGasWallet(gasRes.value);
      setGasLoading(false);

      if (histRes.status === 'fulfilled') setActivity(Array.isArray(histRes.value) ? histRes.value : []);
      setActivityLoading(false);
    } catch {
      // Top-level fetch wrapper — individual try blocks below log specifics.
    }

    try {
      const [wb, cm] = await Promise.allSettled([
        api.getExchangeConfig('whitebit'),
        api.getExchangeConfig('coinmania'),
      ]);
      if (!mountedRef.current) return;
      const wbHas = wb.status === 'fulfilled' && wb.value && wb.value.hasApiKey;
      const cmHas = cm.status === 'fulfilled' && cm.value && cm.value.hasApiKey;
      setNoExchangeProvider(!wbHas && !cmHas);
    } catch {
      // Exchange config probe failure — leave the indicator alone until next refresh.
    }

    try {
      const sec = await api.getSecurityStatus();
      if (mountedRef.current) setNeeds2fa(sec.twoFactorEnforceable ?? sec.twoFactorEnabled);
    } catch {
      // Security-status probe failure — banner stays in its current state.
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    fetchData();
    const interval = setInterval(fetchData, 10_000);
    return () => { mountedRef.current = false; clearInterval(interval); };
  }, [fetchData]);

  useEffect(() => { setAgentRunning(agentRunningProp); }, [agentRunningProp]);

  function handleStartStop() {
    if (!agentRunning && currentAgentState !== 'INERT') {
      doStart();
      return;
    }
    doStop();
  }

  async function doStop() {
    setStartStopLoading(true);
    setError('');
    try { await api.stopAgent(); setAgentRunning(false); }
    catch (err) { setError(err instanceof api.ApiError ? err.message : 'Failed to stop agent.'); }
    finally { setStartStopLoading(false); }
  }

  async function doStart(password?: string, code?: string) {
    setStartStopLoading(true);
    setError('');
    try {
      const result = await api.startAgent(password, code);
      setAgentRunning(true);
      if (result.totpUri) setTotpSetup({ totpUri: result.totpUri });
    } catch (err) {
      if (err instanceof api.ApiError) {
        const data = err.data as { code?: string } | undefined;
        if (data?.code === 'SESSION_REQUIRED') setError('Session expired — please log in again.');
        else if (data?.code === 'UPDATE_APPROVAL_REQUIRED') setError('A new version needs your approval. Go to your RIFT Dashboard → Settings → DeFi Settings to approve, then try again.');
        else setError(err.message);
      } else setError('Failed to start agent.');
    } finally { setStartStopLoading(false); }
  }

  const transactions = useMemo(() => groupByTransaction(activity), [activity]);
  const completedForwards = useMemo(() => transactions.filter(t => t.type === 'forward' && (t.status === 'success' || t.status === 'completed')).length, [transactions]);
  const completedRefunds = useMemo(() => transactions.filter(t => t.type === 'refund' && (t.status === 'success' || t.status === 'completed')).length, [transactions]);

  // ── TOTP Setup Overlay ──
  if (totpSetup) {
    return (
      <div className="max-w-lg mx-auto space-y-6 p-2 sm:p-6">
        <h2 className="text-lg sm:text-xl font-bold">Set Up Two-Factor Authentication</h2>
        <p className="text-sm text-gray-600">
          Your DeFi Tracker has generated a unique authentication code. Scan the QR code with your authenticator app (Google Authenticator, Authy, etc.).
        </p>
        <div className="flex justify-center p-4 sm:p-6 bg-white rounded-lg border">
          <QRCodeSVG value={totpSetup.totpUri} size={180} className="max-w-[180px] w-full h-auto" />
        </div>
        <p className="text-[10px] sm:text-xs text-gray-500 text-center break-all font-mono px-2">{totpSetup.totpUri}</p>
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
          If you lose access to your authenticator, you can recover via email verification + RIFT dashboard approval.
        </p>
        <Button onClick={() => setTotpSetup(null)} className="w-full">
          Done — I&apos;ve set up my authenticator
        </Button>
      </div>
    );
  }

  // ── Agent state helpers ──
  const stateConfig = {
    ACTIVE: { label: 'Active', desc: 'Processing tasks. Signing enabled.', color: 'bg-green-500', textColor: 'text-green-700', bgColor: 'bg-green-50' },
    INERT: { label: 'Ready', desc: 'Connected. Task execution paused until activation.', color: 'bg-amber-500', textColor: 'text-amber-700', bgColor: 'bg-amber-50' },
    SETUP: { label: 'Setup', desc: 'Connecting to enclave...', color: 'bg-gray-400', textColor: 'text-gray', bgColor: 'bg-gray-50' },
    STOPPED: { label: 'Stopped', desc: 'No tasks will execute.', color: 'bg-gray-400', textColor: 'text-gray', bgColor: 'bg-gray-50' },
  };
  const stateKey = currentAgentState === 'ACTIVE' ? 'ACTIVE' : currentAgentState === 'INERT' ? 'INERT' : currentAgentState === 'SETUP' ? 'SETUP' : agentRunning ? 'ACTIVE' : 'STOPPED';
  const state = stateConfig[stateKey as keyof typeof stateConfig] ?? stateConfig.STOPPED;

  // ── Attention items ──
  const attentionItems: { key: string; severity: 'error' | 'warning'; text: string }[] = [];
  if (needsPcr0Approval) attentionItems.push({ key: 'pcr0', severity: 'error', text: 'Software update needs approval in RIFT Dashboard.' });
  if (noExchangeProvider) attentionItems.push({ key: 'provider', severity: 'warning', text: 'No exchange provider configured. Go to Settings.' });

  return (
    <div className="space-y-3 max-w-4xl mx-auto">
      <ReauthDialog open={showReauth} onClose={() => setShowReauth(false)} onSuccess={() => setShowReauth(false)} needs2fa={needs2fa} />

      {error && <Alert type="error">{error}</Alert>}

      {/* ── Hero: Agent Control Panel ── */}
      <div className={cn('rounded-xl border border-gray-200 shadow-sm p-4', state.bgColor)}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span className={cn('w-2.5 h-2.5 rounded-full', state.color)} />
            <div>
              <span className={cn('text-sm font-semibold', state.textColor)}>{state.label}</span>
              <p className="text-xs text-gray mt-0.5">{state.desc}</p>
            </div>
          </div>
          <div className="flex-shrink-0">
            {currentAgentState === 'INERT' && (
              <Button size="sm" isLoading={startStopLoading} onClick={async () => {
                setStartStopLoading(true);
                setActivateError('');
                try {
                  const res = await api.activateAgent();
                  if (res.code === 'UPDATE_APPROVAL_REQUIRED') {
                    setNeedsPcr0Approval(true);
                  } else if (res.error) {
                    setActivateError(res.error);
                  } else {
                    setCurrentAgentState('ACTIVE'); setAgentRunning(true);
                  }
                } catch (err) {
                  const msg = err instanceof api.ApiError ? err.message : 'Activation failed';
                  const data = err instanceof api.ApiError ? err.data as { code?: string } : undefined;
                  if (data?.code === 'UPDATE_APPROVAL_REQUIRED' || msg.includes('approval')) {
                    setNeedsPcr0Approval(true);
                  } else setActivateError(msg);
                } finally { setStartStopLoading(false); }
              }}>
                <Zap className="h-3.5 w-3.5" /> Activate
              </Button>
            )}
            {currentAgentState === 'ACTIVE' && (
              <Button variant="outline" size="sm" isLoading={startStopLoading} onClick={async () => {
                setStartStopLoading(true);
                try { await api.pauseAgent(); setCurrentAgentState('INERT'); } catch {
                  // Pause request failed — leave state untouched, next poll will reconcile.
                }
                finally { setStartStopLoading(false); }
              }}>
                <Square className="h-3.5 w-3.5" /> Pause
              </Button>
            )}
            {!agentRunning && currentAgentState !== 'INERT' && currentAgentState !== 'ACTIVE' && (
              <Button size="sm" isLoading={startStopLoading} disabled={showReauth} onClick={handleStartStop}>
                <Play className="h-3.5 w-3.5" /> Start
              </Button>
            )}
          </div>
        </div>

        {/* Activation error (one-click activate — no TOTP prompt) */}
        {currentAgentState === 'INERT' && activateError && (
          <div className="mt-3 pt-3 border-t border-gray-200/50">
            <p className="text-xs text-red-600">{activateError}</p>
          </div>
        )}

        {/* PCR0 approval inline */}
        {needsPcr0Approval && (
          <div className="mt-3 pt-3 border-t border-amber-200/50">
            <div className="flex items-start gap-2">
              <Shield className="h-4 w-4 text-amber-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="text-xs font-medium text-amber-800">Software update needs approval</p>
                <p className="text-[10px] text-amber-700 mt-0.5">Go to RIFT Dashboard → Settings → DeFi Settings, then come back.</p>
                <Button size="sm" className="mt-2" isLoading={startStopLoading} onClick={async () => {
                  setStartStopLoading(true); setNeedsPcr0Approval(false);
                  try {
                    const result = await api.startAgent();
                    if (result.totpUri) setTotpSetup({ totpUri: result.totpUri });
                    setAgentRunning(true); setCurrentAgentState('INERT');
                  } catch (err) {
                    const msg = err instanceof api.ApiError ? err.message : String(err);
                    const data = err instanceof api.ApiError ? err.data as { code?: string } : undefined;
                    if (data?.code === 'UPDATE_APPROVAL_REQUIRED' || msg.includes('approval')) setNeedsPcr0Approval(true);
                    else setError(msg);
                  } finally { setStartStopLoading(false); }
                }}>
                  I&apos;ve Approved — Continue
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ── Attention Queue ── */}
      {attentionItems.length > 0 && (
        <div className="space-y-1.5">
          {attentionItems.map(item => (
            <div key={item.key} className={cn(
              'flex items-center gap-2 px-3 py-2 rounded-lg text-xs',
              item.severity === 'error' ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-700'
            )}>
              <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
              {item.text}
            </div>
          ))}
        </div>
      )}

      {/* ── Operations Summary ── */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Card>
          <CardContent className="px-4 py-3">
            <div className="text-xs text-gray">Pending Forwards</div>
            <div className={cn('text-2xl font-bold mt-0.5', pendingForwards > 0 ? 'text-amber-600' : 'text-gray-dark')}>
              {pendingForwards}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="px-4 py-3">
            <div className="text-xs text-gray">Pending Refunds</div>
            <div className={cn('text-2xl font-bold mt-0.5', pendingRefunds > 0 ? 'text-amber-600' : 'text-gray-dark')}>
              {pendingRefunds}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="px-4 py-3">
            <div className="text-xs text-gray">Completed Forwards</div>
            <div className="text-2xl font-bold mt-0.5 text-green-600">{completedForwards}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="px-4 py-3">
            <div className="text-xs text-gray">Completed Refunds</div>
            <div className="text-2xl font-bold mt-0.5 text-green-600">{completedRefunds}</div>
          </CardContent>
        </Card>
      </div>

      {/* ── Refunds awaiting authorization (Pillar 8 TOTP) ── */}
      <PendingRefunds />

      {/* ── Gas Health ── */}
      <GasWallet data={gasWallet} loading={gasLoading} />

      {/* ── Activity ── */}
      <ActivityFeed entries={activity} loading={activityLoading} onClear={async () => {
        await api.clearRecentLogs();
        setActivity([]);
      }} />
    </div>
  );
}
