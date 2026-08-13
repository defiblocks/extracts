'use client';

import { usePathname } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { Link } from '@/i18n/routing';
import Image from 'next/image';
import { cn } from '@/lib/utils';
import { hasPermission, ROLE_LABELS } from '@/lib/role-permissions';
import { Home, FileText, CreditCard, Undo2, Receipt, Settings, Plus } from 'lucide-react';

interface NavItem {
  href: string;
  label: string;
  icon: React.ReactNode;
  permission?: string; // if set, only visible to users with this permission
}

const navItems: NavItem[] = [
  {
    href: '/dashboard',
    label: 'Overview',
    icon: <Home className="w-5 h-5" />,
  },
  {
    href: '/dashboard/requisites',
    label: 'Requisites',
    icon: <FileText className="w-5 h-5" />,
  },
  {
    href: '/dashboard/payments',
    label: 'Transactions',
    icon: <CreditCard className="w-5 h-5" />,
  },
  {
    href: '/dashboard/refunds',
    label: 'Refunds',
    icon: <Undo2 className="w-5 h-5" />,
  },
  {
    href: '/dashboard/settings/billing',
    label: 'Billing',
    permission: 'view_billing',
    icon: <Receipt className="w-5 h-5" />,
  },
  {
    href: '/dashboard/settings',
    label: 'Settings',
    icon: <Settings className="w-5 h-5" />,
  },
];

export function Sidebar() {
  const pathname = usePathname();
  const { data: session } = useSession();
  const userRole = session?.user?.role;
  const memberId = session?.user?.memberId;

  // Remove locale prefix from pathname for comparison
  const pathWithoutLocale = pathname.replace(/^\/[a-z]{2}(?=\/|$)/, '') || '/';

  return (
    <aside className="w-64 bg-white border-r border-gray-light flex flex-col h-screen sticky top-0">
      {/* Logo */}
      <div className="p-6 border-b border-gray-light">
        <Link href="/dashboard">
          <Image
            src="/logos/logo-colored.png"
            alt="RIFT"
            width={100}
            height={33}
            priority
          />
        </Link>
      </div>

      {/* Navigation */}
      <nav className="flex-1 p-4">
        <ul className="space-y-1">
          {navItems
            .filter((item) => !item.permission || hasPermission(userRole, item.permission, memberId))
            .map((item) => {
              const isActive = pathWithoutLocale === item.href ||
                (item.href !== '/dashboard' && pathWithoutLocale.startsWith(item.href) &&
                  // Prevent Settings from highlighting when on Billing
                  !(item.href === '/dashboard/settings' && pathWithoutLocale.startsWith('/dashboard/settings/billing')));

              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className={cn(
                      'flex items-center gap-3 px-4 py-2.5 rounded-lg text-sm font-medium transition-colors',
                      isActive
                        ? 'bg-primary text-black'
                        : 'text-gray-dark hover:bg-gray-light'
                    )}
                  >
                    {item.icon}
                    {item.label}
                  </Link>
                </li>
              );
            })}
        </ul>

        {/* Role badge for team members */}
        {userRole && (
          <div className="mt-4 px-4">
            <span className="inline-flex items-center px-2.5 py-1 bg-gray-100 text-gray-700 text-xs font-medium rounded-full">
              {ROLE_LABELS[userRole] || userRole}
            </span>
          </div>
        )}
      </nav>

      {/* Bottom section — only show Create Requisites for users with permission */}
      {hasPermission(userRole, 'create_invoice', memberId) && (
        <div className="p-4 border-t border-gray-light">
          <Link
            href="/dashboard/requisites/new"
            className="flex items-center justify-center gap-2 w-full px-4 py-2.5 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-900 transition-colors"
          >
            <Plus className="w-5 h-5" />
            Create Requisites
          </Link>
        </div>
      )}
    </aside>
  );
}
