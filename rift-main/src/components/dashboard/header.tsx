'use client';

import { useState, useRef, useEffect } from 'react';
import { signOut, useSession } from 'next-auth/react';
import { usePathname } from 'next/navigation';
import { Link } from '@/i18n/routing';
import { Search, Settings, LogOut, ChevronDown } from 'lucide-react';
import { NotificationBell } from './notification-bell';
import { useDashboardSearch } from './dashboard-search-context';

// Pages where the header search is meaningful. On other dashboard pages
// (invoice detail, settings sub-pages, etc.) we just hide it to avoid
// dead UI. Match is by path SUFFIX so locale prefixes don't matter.
const SEARCHABLE_PATHS = [
  '/dashboard',
  '/dashboard/requisites',
  '/dashboard/payments',
  '/dashboard/refunds',
  '/dashboard/settings',
  '/dashboard/settings/billing',
];

export function Header() {
  const { data: session } = useSession();
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Page-scoped search query lives in React Context (DashboardSearchProvider
  // wraps the dashboard layout). Filtering is instant + client-side; the
  // query naturally resets to '' whenever the user navigates to a new page
  // because each page mount triggers the provider's pathname-change reset.
  const pathname = usePathname();
  const { query, setQuery } = useDashboardSearch();

  // Strip the leading locale segment (e.g. /en/dashboard → /dashboard)
  // so the suffix match works for both locale-prefixed and bare paths.
  const pathSuffix = pathname.replace(/^\/[a-z]{2}(?=\/|$)/, '') || '/';
  const showSearch = SEARCHABLE_PATHS.includes(pathSuffix);

  // Close dropdown when clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsDropdownOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleSignOut = () => {
    // Use absolute URL with current origin so logout stays on the current domain
    // (custom domain or rift.ge) instead of always redirecting to rift.ge
    signOut({ callbackUrl: `${window.location.origin}/login` });
  };

  return (
    <header className="bg-white border-b border-gray-light px-6 py-4">
      <div className="flex items-center justify-between">
        {/* Search — filters the current page's content via DashboardSearch
            context. Hidden on pages without content to filter. Each list
            page consumes useDashboardSearch() to apply the filter. */}
        {showSearch ? (
          <div className="flex-1 max-w-md">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search this page..."
                className="w-full pl-10 pr-4 py-2 text-sm border border-gray-light rounded-lg focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent"
              />
            </div>
          </div>
        ) : (
          <div className="flex-1" />
        )}

        {/* Right side */}
        <div className="flex items-center gap-4">
          {/* Notifications */}
          <NotificationBell />

          {/* User dropdown */}
          <div className="relative" ref={dropdownRef}>
            <button
              onClick={() => setIsDropdownOpen(!isDropdownOpen)}
              className="flex items-center gap-3 p-2 hover:bg-gray-light rounded-lg transition-colors"
            >
              <div className="w-8 h-8 bg-primary rounded-full flex items-center justify-center">
                <span className="text-sm font-medium text-black">
                  {session?.user?.name?.charAt(0).toUpperCase() || 'U'}
                </span>
              </div>
              <div className="text-left hidden sm:block">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-medium text-black">
                    {session?.user?.name || 'User'}
                  </p>
                  {session?.user?.role && (
                    <span className="px-1.5 py-0.5 bg-gray-100 text-gray-600 text-[10px] font-medium rounded">
                      {session.user.role}
                    </span>
                  )}
                </div>
                <p className="text-xs text-gray">
                  {session?.user?.email || ''}
                </p>
              </div>
              <ChevronDown className={`w-4 h-4 text-gray transition-transform ${isDropdownOpen ? 'rotate-180' : ''}`} />
            </button>

            {/* Dropdown menu */}
            {isDropdownOpen && (
              <div className="absolute right-0 mt-2 w-48 bg-white border border-gray-light rounded-lg shadow-lg py-1 z-50">
                <Link
                  href="/dashboard/settings"
                  className="flex items-center gap-2 px-4 py-2 text-sm text-gray-dark hover:bg-gray-light"
                  onClick={() => setIsDropdownOpen(false)}
                >
                  <Settings className="w-4 h-4" />
                  Settings
                </Link>
                <hr className="my-1 border-gray-light" />
                <button
                  onClick={handleSignOut}
                  className="flex items-center gap-2 w-full px-4 py-2 text-sm text-error hover:bg-red-50 text-left"
                >
                  <LogOut className="w-4 h-4" />
                  Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}
