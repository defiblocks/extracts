'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';

const NAV_ITEMS = [
  { href: '/rift-admin', label: 'Dashboard' },
  { href: '/rift-admin/merchants', label: 'Merchants' },
  { href: '/rift-admin/terms', label: 'Terms & Conditions' },
];

export function AdminSidebar() {
  const pathname = usePathname();
  const router = useRouter();

  async function handleLogout() {
    await fetch('/api/rift-admin/auth/logout', { method: 'POST' });
    router.push('/rift-admin/login');
  }

  return (
    <aside className="w-64 shrink-0 border-r border-gray-light bg-white flex flex-col h-full">
      <div className="p-6 border-b border-gray-light">
        <span className="text-sm font-semibold tracking-wider text-gray-dark uppercase">
          RIFT Admin
        </span>
      </div>
      <nav className="flex-1 p-3 space-y-1">
        {NAV_ITEMS.map((item) => {
          const isActive =
            item.href === '/rift-admin'
              ? pathname === '/rift-admin'
              : pathname.startsWith(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`block px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
                isActive
                  ? 'bg-primary text-black'
                  : 'text-gray-dark hover:bg-gray-light'
              }`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
      <div className="p-3 border-t border-gray-light">
        <button
          onClick={handleLogout}
          className="w-full text-left px-3 py-2 rounded-lg text-sm text-gray-dark hover:bg-gray-light transition-colors"
        >
          Logout
        </button>
      </div>
    </aside>
  );
}
