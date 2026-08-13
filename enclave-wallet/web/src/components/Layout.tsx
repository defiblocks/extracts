import type { ReactNode } from 'react';
import { LayoutDashboard, ListTodo, Settings, Shield, Smartphone, Mail, LogOut, Bell } from 'lucide-react';
import { cn } from '../lib/utils';
import { UpdateBanner } from './UpdateBanner';

export type Page = 'dashboard' | 'tasks' | 'devices' | 'notifications' | 'settings' | 'security';

interface LayoutProps {
  children: ReactNode;
  activePage: Page;
  merchantName?: string;
  agentRunning: boolean;
  onNavigate: (page: Page) => void;
  onLock: () => void;
}

// Desktop sidebar: all 6 pages
const sidebarItems: Array<{ page: Page; label: string; icon: typeof LayoutDashboard }> = [
  { page: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { page: 'tasks', label: 'Tasks', icon: ListTodo },
  { page: 'devices', label: 'Devices', icon: Smartphone },
  { page: 'notifications', label: 'Notifications', icon: Mail },
  { page: 'settings', label: 'Settings', icon: Settings },
  { page: 'security', label: 'Security', icon: Shield },
];

// Mobile bottom nav: 4 tabs (notifications + security accessible from settings)
const mobileNavItems: Array<{ page: Page; label: string; icon: typeof LayoutDashboard }> = [
  { page: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { page: 'tasks', label: 'Tasks', icon: ListTodo },
  { page: 'devices', label: 'Devices', icon: Smartphone },
  { page: 'settings', label: 'Settings', icon: Settings },
];

/** On mobile, notifications + security highlight the Settings tab */
function mobileActiveTab(activePage: Page): Page {
  if (activePage === 'notifications' || activePage === 'security') return 'settings';
  return activePage;
}

export function Layout({
  children,
  activePage,
  merchantName,
  agentRunning,
  onNavigate,
  onLock,
}: LayoutProps) {
  return (
    <div className="min-h-screen flex flex-col md:flex-row">
      {/* ─── Desktop Sidebar (hidden on mobile) ─── */}
      <aside className="hidden md:flex w-64 bg-white border-r border-gray-200 flex-col flex-shrink-0 h-screen sticky top-0">
        {/* Logo */}
        <div className="px-6 py-5 border-b border-gray-200">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-primary flex items-center justify-center">
              <span className="text-sm font-bold text-gray-dark">{merchantName ? merchantName.charAt(0).toUpperCase() : 'R'}</span>
            </div>
            <div>
              <div className="text-base font-semibold text-gray-dark">{merchantName || 'RIFT'}</div>
              <div className="text-xs text-gray">DeFi Tracker</div>
            </div>
          </div>
        </div>

        {/* Nav */}
        <nav className="flex-1 px-3 py-4 space-y-1">
          {sidebarItems.map(({ page, label, icon: Icon }) => {
            const active = activePage === page;
            return (
              <button
                key={page}
                onClick={() => onNavigate(page)}
                className={cn(
                  'w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors',
                  active
                    ? 'bg-primary text-black'
                    : 'text-gray hover:text-black hover:bg-gray-light',
                )}
              >
                <Icon className="h-4.5 w-4.5" />
                {label}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* ─── Main area ─── */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Desktop Header (hidden on mobile) */}
        <header className="hidden md:flex h-14 bg-white border-b border-gray-200 items-center justify-between px-6 flex-shrink-0">
          <div className="text-sm font-medium text-gray-dark">
            {merchantName || 'DeFi Tracker'}
          </div>
          <div className="flex items-center gap-3">
            <span
              className={cn(
                'text-xs font-medium px-2 py-0.5 rounded',
                agentRunning
                  ? 'bg-green-50 text-green-700'
                  : 'bg-amber-50 text-amber-700',
              )}
            >
              {agentRunning ? 'Running' : 'Stopped'}
            </span>
            <button
              onClick={onLock}
              className="p-1.5 rounded-lg text-gray hover:text-black hover:bg-gray-light transition-colors"
              title="Lock"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Mobile Header (hidden on desktop) */}
        <header className="md:hidden flex h-12 bg-white border-b border-gray-200 items-center justify-between px-4 flex-shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-md bg-primary flex items-center justify-center flex-shrink-0">
              <span className="text-xs font-bold text-gray-dark">{merchantName ? merchantName.charAt(0).toUpperCase() : 'R'}</span>
            </div>
            <span className="text-sm font-semibold text-gray-dark truncate">{merchantName || 'DeFi Tracker'}</span>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <button
              onClick={() => onNavigate('notifications')}
              className="p-1.5 rounded-lg text-gray hover:text-black hover:bg-gray-light transition-colors"
              title="Notifications"
            >
              <Bell className="h-5 w-5" />
            </button>
            <span
              className={cn(
                'text-[10px] font-medium px-1.5 py-0.5 rounded',
                agentRunning
                  ? 'bg-green-50 text-green-700'
                  : 'bg-amber-50 text-amber-700',
              )}
            >
              {agentRunning ? 'On' : 'Off'}
            </span>
            <button
              onClick={onLock}
              className="p-1.5 rounded-lg text-gray hover:text-black hover:bg-gray-light transition-colors"
              title="Lock"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Content */}
        <main className="flex-1 p-4 md:p-6 pb-20 md:pb-6 bg-gray-light overflow-y-auto">
          <UpdateBanner />
          {children}
        </main>
      </div>

      {/* ─── Mobile Bottom Nav (hidden on desktop) ─── */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 h-16 bg-white border-t border-gray-200 flex items-center justify-around z-50 safe-area-pb">
        {mobileNavItems.map(({ page, label, icon: Icon }) => {
          const isActive = mobileActiveTab(activePage) === page;
          return (
            <button
              key={page}
              onClick={() => onNavigate(page)}
              className={cn(
                'flex flex-col items-center justify-center gap-0.5 flex-1 py-2 transition-colors',
                isActive
                  ? 'text-black'
                  : 'text-gray',
              )}
            >
              <div className={cn(
                'p-1 rounded-lg transition-colors',
                isActive ? 'bg-primary' : '',
              )}>
                <Icon className="h-5 w-5" />
              </div>
              <span className={cn('text-[10px]', isActive ? 'font-semibold' : 'font-medium')}>
                {label}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
