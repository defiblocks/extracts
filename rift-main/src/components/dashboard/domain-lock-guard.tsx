'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect } from 'react';

interface DomainLockGuardProps {
  merchantDomain: string;
  children: React.ReactNode;
}

/**
 * When a merchant with a verified custom domain logs in from rift.ge,
 * restrict them to the domain settings page only.
 * This prevents deadlocks when the custom domain is down.
 */
export function DomainLockGuard({ merchantDomain, children }: DomainLockGuardProps) {
  const pathname = usePathname();
  const router = useRouter();

  const isDomainSettingsPage = pathname?.includes('/settings/domain');

  useEffect(() => {
    if (!isDomainSettingsPage) {
      router.replace('/dashboard/settings/domain');
    }
  }, [pathname, isDomainSettingsPage, router]);

  // Show banner + children only on domain settings page
  if (!isDomainSettingsPage) {
    return null; // Will redirect via useEffect
  }

  return (
    <>
      <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
        Your full dashboard is available at{' '}
        <a href={`https://${merchantDomain}/dashboard`} className="font-medium underline">
          {merchantDomain}
        </a>
        . You can manage your domain configuration here, or remove the custom domain to regain full access from rift.ge.
      </div>
      {children}
    </>
  );
}
