import { useState, useEffect, useRef } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from './ui/Card';
import { Alert } from './ui/Alert';
import * as api from '../api/client';

interface TwoFactorSetupProps {
  securityStatus?: api.SecurityStatusResponse;
}

export function TwoFactorSetup({ securityStatus }: TwoFactorSetupProps = {}) {
  const [totpProvisioned, setTotpProvisioned] = useState(false);
  const [loading, setLoading] = useState(true);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (securityStatus) {
      setTotpProvisioned(securityStatus.totpProvisioned ?? false);
      setLoading(false);
    } else {
      fetchStatus();
    }
    const interval = setInterval(fetchStatus, 15_000);
    return () => { mountedRef.current = false; clearInterval(interval); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function fetchStatus() {
    try {
      const sec = await api.getSecurityStatus();
      if (mountedRef.current) {
        setTotpProvisioned(sec.totpProvisioned ?? false);
      }
    } catch {
      // ignore
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Two-Factor Authentication</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray">Loading...</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle>Two-Factor Authentication</CardTitle>
            <CardDescription>
              Managed by the enclave — TOTP secret generated and stored securely inside the hardware enclave.
            </CardDescription>
          </div>
          {totpProvisioned && (
            <div className="flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-green-600" />
              <span className="text-xs font-medium text-green-700">Active</span>
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {totpProvisioned ? (
          <Alert type="success">
            <p className="font-medium">2FA active — enclave-verified on every login and sensitive operation</p>
            <p className="text-xs mt-1">If you lose your authenticator, recover via email verification + RIFT dashboard approval.</p>
          </Alert>
        ) : (
          <Alert type="warning">
            <p className="font-medium">2FA not configured — start the agent to generate TOTP</p>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}
