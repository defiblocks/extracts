'use client';

import { signOut } from 'next-auth/react';
import { Button } from '@/components/ui/button';

/**
 * Small client-side logout button extracted so the parent server component
 * (`page.tsx`) can stay server-only and run the redirect guards. Splitting
 * server + client also keeps `signOut` (which needs the React context)
 * out of the server render path.
 */
export function PendingApprovalLogoutButton() {
  return (
    <Button
      variant="outline"
      onClick={() => signOut({ callbackUrl: '/login' })}
    >
      Log Out
    </Button>
  );
}
