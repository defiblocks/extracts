import { useState, useEffect, useRef } from 'react';
import { Mail, Key, AtSign, Shield, Loader2, Pencil, Check, X, ChevronLeft } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { Button } from '../components/ui/Button';
import { Alert } from '../components/ui/Alert';
import { CosignApprovals } from '../components/CosignApprovals';
import * as api from '../api/client';

interface NotificationsProps {
  onBack?: () => void;
}

export function Notifications({ onBack }: NotificationsProps = {}) {
  const [config, setConfig] = useState<api.NotificationConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingCosign, setPendingCosign] = useState(false);

  // Edit form state
  const [email, setEmail] = useState('');
  const [fromAddress, setFromAddress] = useState('');
  const [resendApiKey, setResendApiKey] = useState('');

  const fetchedRef = useRef(false);

  useEffect(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    loadConfig();
  }, []);

  async function loadConfig() {
    try {
      setLoading(true);
      const res = await api.getNotificationConfig();
      setConfig(res);
      setEmail(res.merchantEmail || '');
      setFromAddress(res.fromAddress || '');
    } catch {
      setError('Failed to load notification config');
    } finally {
      setLoading(false);
    }
  }

  async function handleSave() {
    if (!email || !email.includes('@')) {
      setError('Valid email address required');
      return;
    }
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      await api.setNotificationConfig({
        merchantEmail: email.trim(),
        fromAddress: fromAddress.trim() || undefined,
        resendApiKey: resendApiKey.trim() || undefined,
      });
      // Cosign required — approval will appear below
      setPendingCosign(true);
      setEditing(false);
    } catch (err) {
      setError(err instanceof api.ApiError ? err.message : 'Failed to update notification config');
    } finally {
      setSaving(false);
    }
  }

  function handleCosignComplete() {
    setPendingCosign(false);
    setSuccess('Notification config updated successfully');
    setResendApiKey(''); // Clear sensitive field
    loadConfig(); // Refresh
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      {/* Mobile back link */}
      {onBack && (
        <button onClick={onBack} className="md:hidden flex items-center gap-1 text-sm text-gray hover:text-black -mb-3">
          <ChevronLeft className="h-4 w-4" />
          Settings
        </button>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mail className="w-5 h-5 text-blue-600" />
            Notification Settings
          </CardTitle>
          <CardDescription>
            Email configuration for device verification OTPs and security alerts.
            Changes require co-sign approval + TOTP.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {error && <Alert type="error" className="mb-4">{error}</Alert>}
          {success && <Alert type="success" className="mb-4">{success}</Alert>}

          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
              <span className="ml-2 text-sm text-gray-500">Loading config from enclave...</span>
            </div>
          ) : editing ? (
            <div className="space-y-4">
              <Input
                label="Notification Email"
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="merchant@example.com"
                autoFocus
              />
              <Input
                label="From Address (optional)"
                type="text"
                value={fromAddress}
                onChange={e => setFromAddress(e.target.value)}
                placeholder="noreply@yourdomain.com"
              />
              <Input
                label="Resend API Key (leave blank to keep current)"
                type="password"
                value={resendApiKey}
                onChange={e => setResendApiKey(e.target.value)}
                placeholder="re_••••••••"
              />
              <div className="flex gap-3 pt-2">
                <Button
                  variant="outline"
                  onClick={() => { setEditing(false); setError(''); setResendApiKey(''); }}
                  disabled={saving}
                >
                  <X className="w-4 h-4 mr-1" />
                  Cancel
                </Button>
                <Button
                  onClick={handleSave}
                  isLoading={saving}
                  disabled={!email.includes('@')}
                >
                  <Check className="w-4 h-4 mr-1" />
                  Save Changes
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="rounded-lg border bg-gray-50 p-4">
                  <div className="flex items-center gap-2 mb-1">
                    <AtSign className="w-4 h-4 text-gray-400" />
                    <p className="text-xs text-gray-500 uppercase tracking-wide font-medium">Notification Email</p>
                  </div>
                  <p className="text-sm font-semibold text-gray-900">
                    {config?.merchantEmail || <span className="text-gray-400 font-normal">Not configured</span>}
                  </p>
                </div>

                <div className="rounded-lg border bg-gray-50 p-4">
                  <div className="flex items-center gap-2 mb-1">
                    <Mail className="w-4 h-4 text-gray-400" />
                    <p className="text-xs text-gray-500 uppercase tracking-wide font-medium">From Address</p>
                  </div>
                  <p className="text-sm font-semibold text-gray-900">
                    {config?.fromAddress || <span className="text-gray-400 font-normal">Default</span>}
                  </p>
                </div>

                <div className="rounded-lg border bg-gray-50 p-4">
                  <div className="flex items-center gap-2 mb-1">
                    <Key className="w-4 h-4 text-gray-400" />
                    <p className="text-xs text-gray-500 uppercase tracking-wide font-medium">Resend API Key</p>
                  </div>
                  <p className="text-sm font-semibold text-gray-900">
                    {config?.hasResendKey ? (
                      <span className="text-emerald-600 flex items-center gap-1">
                        <span className="w-2 h-2 rounded-full bg-emerald-500" />
                        Configured
                      </span>
                    ) : (
                      <span className="text-red-500 flex items-center gap-1">
                        <span className="w-2 h-2 rounded-full bg-red-500" />
                        Not configured
                      </span>
                    )}
                  </p>
                </div>
              </div>

              <Button variant="outline" onClick={() => { setEditing(true); setError(''); setSuccess(''); }}>
                <Pencil className="w-4 h-4 mr-1" />
                Edit Configuration
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Cosign approvals for pending config changes */}
      {pendingCosign && (
        <div>
          <Alert type="warning" className="mb-3">
            Email config change requires co-sign approval. Approve with your TOTP code below.
          </Alert>
          <CosignApprovals onResetComplete={handleCosignComplete} />
        </div>
      )}

      {/* Info card */}
      <Card>
        <CardContent className="py-4">
          <div className="flex items-start gap-3">
            <Shield className="w-5 h-5 text-blue-500 flex-shrink-0 mt-0.5" />
            <div className="text-sm text-gray-600 space-y-1">
              <p className="font-medium text-gray-800">How notification config works</p>
              <p>Email settings are stored inside the hardware enclave. The Resend API key is never exposed — only a "configured" status is shown.</p>
              <p>Changing these settings requires RIFT co-sign approval + your TOTP code. This prevents unauthorized email redirection.</p>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
