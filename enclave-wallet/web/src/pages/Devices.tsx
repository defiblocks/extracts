import { useState, useEffect, useRef } from 'react';
import { Smartphone, Laptop, Globe, Clock, Fingerprint, ShieldAlert, ShieldCheck, Trash2, Loader2, ChevronDown, ChevronUp } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import { CosignApprovals } from '../components/CosignApprovals';
import * as api from '../api/client';

/** Parse device label OR raw User-Agent string into structured info */
function parseLabel(label: string): { browser: string; os: string; device: 'Mobile' | 'Tablet' | 'Desktop' } {
  // New format: "Chrome on Windows (Desktop)"
  const match = label.match(/^(.+?) on (.+?) \((Mobile|Tablet|Desktop)\)$/);
  if (match) return { browser: match[1], os: match[2], device: match[3] as 'Mobile' | 'Tablet' | 'Desktop' };

  // Old format: raw User-Agent string or custom labels
  let browser = 'Unknown';
  let os = 'Unknown';
  let device: 'Mobile' | 'Tablet' | 'Desktop' = 'Desktop';

  // Special labels
  if (label.includes('auto-trusted') || label.includes('Setup')) {
    return { browser: 'Setup Browser', os: 'Initial Setup', device: 'Desktop' };
  }

  // Parse raw UA
  if (/iPhone|iPad|iPod/.test(label)) { os = /iPad/.test(label) ? 'iPadOS' : 'iOS'; device = /iPad/.test(label) ? 'Tablet' : 'Mobile'; }
  else if (/Android/.test(label)) { os = 'Android'; device = /Mobile/.test(label) ? 'Mobile' : 'Tablet'; }
  else if (/Windows/.test(label)) os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(label)) os = 'macOS';
  else if (/Linux/.test(label)) os = 'Linux';
  else if (/CrOS/.test(label)) os = 'ChromeOS';

  if (/Edg\//.test(label)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(label)) browser = 'Opera';
  else if (/Brave/.test(label)) browser = 'Brave';
  else if (/Chrome\//.test(label)) browser = 'Chrome';
  else if (/Firefox\//.test(label)) browser = 'Firefox';
  else if (/Safari\//.test(label) && !/Chrome/.test(label)) browser = 'Safari';

  return { browser, os, device };
}

function timeAgo(epochSecs: number): string {
  if (!epochSecs) return 'Unknown';
  const now = Math.floor(Date.now() / 1000);
  const diff = now - epochSecs;
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(epochSecs * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function formatFullDate(epochSecs: number): string {
  if (!epochSecs) return 'Unknown';
  return new Date(epochSecs * 1000).toLocaleString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
}

export function Devices() {
  const [devices, setDevices] = useState<api.TrustedDeviceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revoking, setRevoking] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState(false);
  const [expandedDevice, setExpandedDevice] = useState<string | null>(null);
  const [currentDevicePubkey, setCurrentDevicePubkey] = useState<string>('');
  const fetchedRef = useRef(false);
  const cosignRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    loadDevices();
    import('../lib/device-keys').then(m => m.getOrCreateDeviceKeys()).then(setCurrentDevicePubkey).catch(() => {});
  }, []);

  async function loadDevices() {
    try {
      setLoading(true);
      const res = await api.getDevices();
      setDevices(res.devices || []);
    } catch {
      setError('Failed to load devices');
    } finally {
      setLoading(false);
    }
  }

  async function handleRevoke(pubkey: string) {
    if (pubkey === currentDevicePubkey) {
      if (!window.confirm('This is your current device. You will be logged out after revocation. Continue?')) return;
    }
    setRevoking(pubkey);
    setError('');
    try {
      await api.revokeDevice(pubkey);
      // cosignGate returns 202 — approval pending, scroll to cosign section
      setPendingRevoke(true);
      setTimeout(() => cosignRef.current?.scrollIntoView({ behavior: 'smooth' }), 200);
    } catch (err) {
      setError(err instanceof api.ApiError ? err.message : 'Failed to revoke device');
    } finally {
      setRevoking(null);
    }
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-blue-600" />
                Trusted Devices
              </CardTitle>
              <CardDescription>
                Devices verified via email OTP. Revoking a device requires co-sign approval + TOTP.
              </CardDescription>
            </div>
            <Button variant="outline" size="sm" onClick={loadDevices} disabled={loading}>
              Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {error && <Alert type="error" className="mb-4">{error}</Alert>}
          {pendingRevoke && (
            <Alert type="warning" className="mb-4">
              Device revocation requested. Scroll down to approve with your TOTP code.
            </Alert>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
              <span className="ml-2 text-sm text-gray-500">Loading devices...</span>
            </div>
          ) : devices.length === 0 ? (
            <div className="text-center py-12 space-y-2">
              <Smartphone className="w-12 h-12 text-gray-300 mx-auto" />
              <p className="text-gray-500">No trusted devices</p>
              <p className="text-xs text-gray-400">Devices are added when you log in from a new browser and verify via email</p>
            </div>
          ) : (
            <div className="space-y-3">
              {devices.map(d => {
                const info = parseLabel(d.label);
                const DeviceIcon = info.device === 'Mobile' || info.device === 'Tablet' ? Smartphone : Laptop;
                const isCurrentDevice = d.pubkey === currentDevicePubkey;
                const isRevoking = revoking === d.pubkey;
                const isExpanded = expandedDevice === d.pubkey;

                return (
                  <div key={d.pubkey} className={`rounded-xl border transition-all ${isCurrentDevice ? 'bg-blue-50/50 border-blue-200' : 'bg-white border-gray-200'}`}>
                    {/* Main row — clickable to expand */}
                    <div
                      className="flex items-center justify-between gap-4 p-4 cursor-pointer"
                      onClick={() => setExpandedDevice(isExpanded ? null : d.pubkey)}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className={`p-2 rounded-lg flex-shrink-0 ${isCurrentDevice ? 'bg-blue-100' : 'bg-gray-100'}`}>
                          <DeviceIcon className={`w-5 h-5 ${isCurrentDevice ? 'text-blue-600' : 'text-gray-500'}`} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="text-sm font-semibold text-gray-900">
                              {info.browser} <span className="font-normal text-gray-500">on</span> {info.os}
                            </p>
                            {isCurrentDevice && (
                              <span className="text-[10px] px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded font-medium whitespace-nowrap">This device</span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-xs text-gray-500 mt-0.5">
                            <span>{info.device}</span>
                            <span className="text-gray-300">|</span>
                            <span>{timeAgo(d.addedAt)}</span>
                            {d.ip && d.ip !== 'setup' && d.ip !== 'unknown' && (
                              <>
                                <span className="text-gray-300">|</span>
                                <span>{d.ip}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={(e) => { e.stopPropagation(); handleRevoke(d.pubkey); }}
                          disabled={isRevoking || pendingRevoke}
                          className="text-red-600 border-red-200 hover:bg-red-50 hover:border-red-300"
                        >
                          {isRevoking ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                          <span className="ml-1.5 hidden sm:inline">Revoke</span>
                        </Button>
                        {isExpanded ? (
                          <ChevronUp className="w-4 h-4 text-gray-400" />
                        ) : (
                          <ChevronDown className="w-4 h-4 text-gray-400" />
                        )}
                      </div>
                    </div>

                    {/* Expanded details */}
                    {isExpanded && (
                      <div className="px-4 pb-4 border-t border-gray-100 pt-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                          <div>
                            <p className="text-xs text-gray-400 uppercase tracking-wide mb-1">Browser</p>
                            <p className="text-gray-900 font-medium">{info.browser}</p>
                          </div>
                          <div>
                            <p className="text-xs text-gray-400 uppercase tracking-wide mb-1">Operating System</p>
                            <p className="text-gray-900 font-medium">{info.os}</p>
                          </div>
                          <div>
                            <p className="text-xs text-gray-400 uppercase tracking-wide mb-1">Device Type</p>
                            <p className="text-gray-900 font-medium flex items-center gap-1.5">
                              <DeviceIcon className="w-4 h-4 text-gray-500" />
                              {info.device}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs text-gray-400 uppercase tracking-wide mb-1">IP Address</p>
                            <p className="text-gray-900 font-medium font-mono flex items-center gap-1.5">
                              <Globe className="w-4 h-4 text-gray-500" />
                              {d.ip && d.ip !== 'setup' && d.ip !== 'unknown' ? d.ip : 'Not recorded'}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs text-gray-400 uppercase tracking-wide mb-1">Trusted Since</p>
                            <p className="text-gray-900 font-medium flex items-center gap-1.5">
                              <Clock className="w-4 h-4 text-gray-500" />
                              {formatFullDate(d.addedAt)}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs text-gray-400 uppercase tracking-wide mb-1">Device Key Fingerprint</p>
                            <p className="text-gray-900 font-medium font-mono text-xs flex items-center gap-1.5">
                              <Fingerprint className="w-4 h-4 text-gray-500" />
                              {d.pubkey.slice(0, 16)}...{d.pubkey.slice(-8)}
                            </p>
                          </div>
                          <div className="sm:col-span-2">
                            <p className="text-xs text-gray-400 uppercase tracking-wide mb-1">Raw Label</p>
                            <p className="text-gray-600 text-xs font-mono break-all">{d.label}</p>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              <p className="text-xs text-gray-400 text-center pt-2">
                {devices.length} device{devices.length !== 1 ? 's' : ''} trusted
              </p>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Cosign approvals — always visible, polls for pending approvals */}
      <div ref={cosignRef}>
        <CosignApprovals onResetComplete={() => { setPendingRevoke(false); loadDevices(); }} />
      </div>

      {/* Info card */}
      <Card>
        <CardContent className="py-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
            <div className="text-sm text-gray-600 space-y-1">
              <p className="font-medium text-gray-800">How device trust works</p>
              <p>Each browser generates a unique cryptographic key stored locally. When you log in from a new device, a verification code is sent to your registered email.</p>
              <p>Revoking a device requires co-sign approval from RIFT and your TOTP code. A revoked device must re-verify via email to regain access.</p>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
