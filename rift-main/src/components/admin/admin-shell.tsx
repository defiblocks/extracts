'use client';

import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { AdminSidebar } from './admin-sidebar';
import { AdminHeader } from './admin-header';

export function AdminShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const isPublicPage = pathname === '/rift-admin/login' || pathname === '/rift-admin/setup-2fa';
  const [checked, setChecked] = useState(isPublicPage);

  useEffect(() => {
    if (isPublicPage) return;

    fetch('/api/rift-admin/auth/session')
      .then((res) => {
        if (!res.ok) {
          router.replace('/rift-admin/login');
        } else {
          setChecked(true);
        }
      })
      .catch(() => {
        router.replace('/rift-admin/login');
      });
  }, [isPublicPage, pathname, router]);

  if (isPublicPage) {
    return <>{children}</>;
  }

  if (!checked) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-gray text-sm">Loading...</div>
      </div>
    );
  }

  return (
    <div className="flex h-screen bg-gray-light">
      <AdminSidebar />
      <div className="flex-1 flex flex-col overflow-hidden">
        <AdminHeader />
        <main className="flex-1 overflow-y-auto p-6">{children}</main>
      </div>
    </div>
  );
}
