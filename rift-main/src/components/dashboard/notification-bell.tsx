'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { Bell, Check, ExternalLink } from 'lucide-react';
import { formatDate } from '@/lib/format-date';
import { Link } from '@/i18n/routing';

interface Notification {
  id: string;
  type: string;
  title: string;
  message: string;
  invoiceId: string | null;
  isRead: boolean;
  createdAt: string;
}

function timeAgo(date: string): string {
  const seconds = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return formatDate(date, undefined);
}

const ACTION_TYPES = new Set([
  'OVERPAYMENT_ACTION_REQUIRED',
  'LATE_PAYMENT_ACTION_REQUIRED',
  'EXTRA_PAYMENT_ACTION_REQUIRED',
  'CONVERSION_REVIEW',
  'CONVERSION_FAILED',
  'REFUND_FAILED',
  'COSIGN_APPROVAL_REQUESTED',
]);

export function NotificationBell() {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const isInitialFetch = useRef(true);
  const prevUnreadCount = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const fetchNotifications = useCallback(async () => {
    try {
      const res = await fetch('/api/dashboard/notifications?limit=30');
      if (!res.ok) return;
      const data = await res.json();
      setNotifications(data.notifications);
      setUnreadCount(data.unreadCount);

      // Play sound when unread count increases (not on first load)
      if (isInitialFetch.current) {
        isInitialFetch.current = false;
        prevUnreadCount.current = data.unreadCount;
      } else if (data.unreadCount > prevUnreadCount.current) {
        try {
          if (!audioRef.current) {
            audioRef.current = new Audio('/sounds/notification.wav');
            audioRef.current.volume = 0.3;
          }
          audioRef.current.currentTime = 0;
          audioRef.current.play().catch(() => {});
        } catch {
          // Sound playback is best-effort
        }
      }
      prevUnreadCount.current = data.unreadCount;
    } catch {
      // Polling failure is non-fatal
    }
  }, []);

  // Poll every 30 seconds (initial fetch deferred to avoid sync setState in effect)
  useEffect(() => {
    const timeout = setTimeout(fetchNotifications, 0);
    const interval = setInterval(fetchNotifications, 30000);
    return () => {
      clearTimeout(timeout);
      clearInterval(interval);
    };
  }, [fetchNotifications]);

  // Close on outside click
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const markAllRead = async () => {
    try {
      await fetch('/api/dashboard/notifications/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      });
      setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
      setUnreadCount(0);
      prevUnreadCount.current = 0;
    } catch {
      // Best-effort
    }
  };

  const markRead = async (id: string) => {
    try {
      await fetch('/api/dashboard/notifications/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [id] }),
      });
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, isRead: true } : n))
      );
      setUnreadCount((prev) => Math.max(0, prev - 1));
      prevUnreadCount.current = Math.max(0, prevUnreadCount.current - 1);
    } catch {
      // Best-effort
    }
  };

  return (
    <div className="relative" ref={panelRef}>
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="p-2 text-gray-dark hover:bg-gray-light rounded-lg transition-colors relative"
      >
        <Bell className="w-5 h-5" />
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 bg-error text-white text-[10px] font-bold rounded-full flex items-center justify-center">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="absolute right-0 mt-2 w-96 bg-white border border-gray-light rounded-lg shadow-lg z-50 overflow-hidden">
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-light">
            <h3 className="text-sm font-semibold text-black">Notifications</h3>
            {unreadCount > 0 && (
              <button
                onClick={markAllRead}
                className="flex items-center gap-1 text-xs text-primary hover:text-primary/80 transition-colors"
              >
                <Check className="w-3 h-3" />
                Mark all read
              </button>
            )}
          </div>

          {/* List */}
          <div className="max-h-96 overflow-y-auto">
            {notifications.length === 0 ? (
              <div className="px-4 py-8 text-center text-sm text-gray">
                No notifications yet
              </div>
            ) : (
              notifications.map((n) => (
                <div
                  key={n.id}
                  className={`px-4 py-3 border-b border-gray-light last:border-b-0 hover:bg-gray-50 transition-colors ${
                    !n.isRead ? 'bg-blue-50/50' : ''
                  }`}
                >
                  <div className="flex items-start gap-3">
                    {/* Unread dot */}
                    <div className="mt-1.5 flex-shrink-0">
                      {!n.isRead ? (
                        <div className="w-2 h-2 bg-primary rounded-full" />
                      ) : (
                        <div className="w-2 h-2" />
                      )}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-sm font-medium text-black truncate">
                          {n.title}
                        </p>
                        <span className="text-[11px] text-gray flex-shrink-0">
                          {timeAgo(n.createdAt)}
                        </span>
                      </div>
                      <p className="text-xs text-gray-dark mt-0.5 line-clamp-2">
                        {n.message}
                      </p>
                      <div className="flex items-center gap-2 mt-1.5">
                        {ACTION_TYPES.has(n.type) && (
                          <span className="text-[10px] font-medium text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded">
                            Action needed
                          </span>
                        )}
                        {n.invoiceId && (
                          <Link
                            href={`/dashboard/requisites/${n.invoiceId}`}
                            onClick={() => {
                              if (!n.isRead) markRead(n.id);
                              setIsOpen(false);
                            }}
                            className="flex items-center gap-0.5 text-[10px] text-primary hover:underline"
                          >
                            View requisite <ExternalLink className="w-2.5 h-2.5" />
                          </Link>
                        )}
                        {n.type === 'COSIGN_APPROVAL_REQUESTED' && (
                          <Link
                            href="/dashboard/settings/agent"
                            onClick={() => {
                              if (!n.isRead) markRead(n.id);
                              setIsOpen(false);
                            }}
                            className="flex items-center gap-0.5 text-[10px] text-primary hover:underline"
                          >
                            Review &amp; approve <ExternalLink className="w-2.5 h-2.5" />
                          </Link>
                        )}
                        {!n.isRead && !n.invoiceId && n.type !== 'COSIGN_APPROVAL_REQUESTED' && (
                          <button
                            onClick={() => markRead(n.id)}
                            className="text-[10px] text-gray hover:text-gray-dark"
                          >
                            Mark read
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
