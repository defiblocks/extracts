import { useState, useEffect } from 'react';
import { ChevronLeft } from 'lucide-react';
import { TwoFactorSetup } from '../components/TwoFactorSetup';
import { TransferPolicy } from '../components/TransferPolicy';
import { CosignApprovals } from '../components/CosignApprovals';
import { CosignRotation } from '../components/CosignRotation';
import { ResetVault } from '../components/ResetVault';
import * as api from '../api/client';

interface SecurityProps {
  onResetComplete?: () => void;
  onBack?: () => void;
}

export function Security({ onResetComplete, onBack }: SecurityProps) {
  const [securityStatus, setSecurityStatus] = useState<api.SecurityStatusResponse | undefined>();
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    api.getSecurityStatus()
      .then(setSecurityStatus)
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  if (!loaded) {
    return <div className="space-y-6 max-w-4xl mx-auto"><p className="text-sm text-gray">Loading...</p></div>;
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
      <TwoFactorSetup securityStatus={securityStatus} />
      <TransferPolicy securityStatus={securityStatus} />
      <CosignApprovals onResetComplete={onResetComplete} />
      <CosignRotation />
      <ResetVault />
    </div>
  );
}
