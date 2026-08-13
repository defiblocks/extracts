'use client';

import { useState, useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { formatDate } from '@/lib/format-date';
import { useRouter } from 'next/navigation';
import { hasPermission } from '@/lib/role-permissions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Plus, Pencil, Ban, Check, RefreshCw } from 'lucide-react';

interface Member {
  id: string;
  email: string;
  name: string;
  role: string;
  isActive: boolean;
  inviteAccepted: boolean;
  inviteExpiresAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
}

const ROLES = ['ADMIN', 'OPERATOR', 'ACCOUNTANT', 'AUDITOR', 'VIEWER'] as const;

const ROLE_LABELS: Record<string, string> = {
  ADMIN: 'Administrator',
  OPERATOR: 'Operator',
  ACCOUNTANT: 'Accountant',
  AUDITOR: 'Auditor',
  VIEWER: 'Viewer',
};

const ROLE_DESCRIPTIONS: Record<string, string> = {
  ADMIN: 'Full access except wallet management',
  OPERATOR: 'Create requisites, review KYT/refunds',
  ACCOUNTANT: 'View billing, settlements, audit logs',
  AUDITOR: 'Read-only access to billing and audit logs',
  VIEWER: 'Read-only dashboard access',
};

export default function TeamPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [members, setMembers] = useState<Member[]>([]);
  const [owner, setOwner] = useState<{ name: string; email: string } | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Permission gate: manage_team required
  useEffect(() => {
    if (status === 'authenticated' && !hasPermission(session?.user?.role, 'manage_team', session?.user?.memberId)) {
      router.replace('/dashboard/settings');
    }
  }, [status, session, router]);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Invite modal state
  const [showInvite, setShowInvite] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<string>('OPERATOR');
  const [isInviting, setIsInviting] = useState(false);

  // Edit role state
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [editRole, setEditRole] = useState<string>('');

  const isOwner = !session?.user?.memberId;
  const allowed = status === 'authenticated' && hasPermission(session?.user?.role, 'manage_team', session?.user?.memberId);

  useEffect(() => {
    if (allowed) fetchMembers();
  }, [allowed]);

  const fetchMembers = async () => {
    try {
      const res = await fetch('/api/team/members');
      if (res.ok) {
        const data = await res.json();
        setMembers(data.members);
        if (data.owner) setOwner(data.owner);
      }
    } catch {
      console.error('Failed to fetch members');
    } finally {
      setIsLoading(false);
    }
  };

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsInviting(true);
    setMessage(null);

    try {
      const res = await fetch('/api/team/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: inviteEmail,
          name: inviteName,
          role: inviteRole,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Failed to invite member');
      }

      setShowInvite(false);
      setInviteEmail('');
      setInviteName('');
      setInviteRole('OPERATOR');
      setMessage({ type: 'success', text: `Invitation sent to ${inviteEmail}` });
      fetchMembers();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed to invite' });
    } finally {
      setIsInviting(false);
    }
  };

  const handleUpdateRole = async (memberId: string, role: string) => {
    setMessage(null);
    try {
      const res = await fetch(`/api/team/members/${memberId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update role');

      setEditingMemberId(null);
      setMessage({ type: 'success', text: 'Role updated' });
      fetchMembers();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed to update' });
    }
  };

  const handleToggleActive = async (memberId: string, currentlyActive: boolean) => {
    setMessage(null);
    try {
      const res = await fetch(`/api/team/members/${memberId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !currentlyActive }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update member');

      setMessage({ type: 'success', text: currentlyActive ? 'Member deactivated' : 'Member reactivated' });
      fetchMembers();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed to update' });
    }
  };

  const handleResendInvite = async (memberId: string) => {
    setMessage(null);
    try {
      const res = await fetch(`/api/team/members/${memberId}/resend-invite`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to resend invite');
      setMessage({ type: 'success', text: 'Invite resent successfully' });
      fetchMembers();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed to resend' });
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">Team Members</h1>
          <p className="text-gray mt-1">Manage who has access to your merchant account</p>
        </div>
        <Button variant="primary" onClick={() => setShowInvite(true)}>
          <Plus className="w-4 h-4 mr-2" />
          Invite Member
        </Button>
      </div>

      {message && (
        <div className={`p-4 rounded-lg ${
          message.type === 'success'
            ? 'bg-green-50 text-success border border-green-200'
            : 'bg-red-50 text-error border border-red-200'
        }`}>
          {message.text}
        </div>
      )}

      {/* Invite Modal */}
      {showInvite && (
        <Card>
          <CardHeader>
            <CardTitle>Invite Team Member</CardTitle>
            <CardDescription>Send an invitation email to add a new team member</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleInvite} className="space-y-4">
              <Input
                label="Email"
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="member@company.com"
                required
              />
              <Input
                label="Name"
                type="text"
                value={inviteName}
                onChange={(e) => setInviteName(e.target.value)}
                placeholder="Full name"
                required
              />
              <div>
                <label className="block text-sm font-medium text-black mb-2">Role</label>
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value)}
                  className="w-full px-4 py-2.5 border border-gray-light rounded-lg focus:outline-none focus:ring-2 focus:ring-primary"
                >
                  {ROLES.map((role) => (
                    <option key={role} value={role} disabled={role === 'ADMIN' && !isOwner}>
                      {ROLE_LABELS[role]} — {ROLE_DESCRIPTIONS[role]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex gap-3">
                <Button type="submit" variant="primary" isLoading={isInviting}>
                  Send Invitation
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setShowInvite(false);
                    setInviteEmail('');
                    setInviteName('');
                    setInviteRole('OPERATOR');
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {/* Owner row */}
      <Card>
        <CardContent className="p-0">
          <div className="divide-y divide-gray-light">
            {/* Owner */}
            <div className="flex items-center justify-between px-6 py-4">
              <div className="flex items-center gap-4">
                <div className="w-10 h-10 bg-primary rounded-full flex items-center justify-center">
                  <span className="text-sm font-medium text-black">
                    {owner?.name?.charAt(0).toUpperCase() || 'O'}
                  </span>
                </div>
                <div>
                  <p className="text-sm font-medium text-black">{owner?.name || 'Owner'}</p>
                  <p className="text-xs text-gray">{owner?.email}</p>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className="px-2.5 py-1 bg-black text-white text-xs font-medium rounded-full">
                  Owner
                </span>
              </div>
            </div>

            {/* Members */}
            {members.map((member) => (
              <div key={member.id} className="flex items-center justify-between px-6 py-4">
                <div className="flex items-center gap-4">
                  <div className={`w-10 h-10 rounded-full flex items-center justify-center ${
                    member.isActive ? 'bg-gray-100' : 'bg-red-50'
                  }`}>
                    <span className={`text-sm font-medium ${member.isActive ? 'text-gray-600' : 'text-red-400'}`}>
                      {member.name.charAt(0).toUpperCase()}
                    </span>
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <p className={`text-sm font-medium ${member.isActive ? 'text-black' : 'text-gray line-through'}`}>
                        {member.name}
                      </p>
                      {!member.inviteAccepted && (() => {
                        const expired = member.inviteExpiresAt && new Date(member.inviteExpiresAt) < new Date();
                        return expired ? (
                          <span className="px-2 py-0.5 bg-red-50 text-red-600 text-xs rounded-full border border-red-200">
                            Invite Expired
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 bg-amber-50 text-amber-700 text-xs rounded-full border border-amber-200">
                            Pending
                          </span>
                        );
                      })()}
                      {!member.isActive && (
                        <span className="px-2 py-0.5 bg-red-50 text-red-600 text-xs rounded-full border border-red-200">
                          Deactivated
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-gray">{member.email}</p>
                    {member.lastLoginAt && (
                      <p className="text-xs text-gray">
                        Last login: {formatDate(member.lastLoginAt, undefined)}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  {editingMemberId === member.id ? (
                    <div className="flex items-center gap-2">
                      <select
                        value={editRole}
                        onChange={(e) => setEditRole(e.target.value)}
                        className="px-3 py-1.5 border border-gray-light rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
                      >
                        {ROLES.map((role) => (
                          <option key={role} value={role} disabled={role === 'ADMIN' && !isOwner}>
                            {ROLE_LABELS[role]}
                          </option>
                        ))}
                      </select>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => handleUpdateRole(member.id, editRole)}
                      >
                        Save
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setEditingMemberId(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <>
                      <span className="px-2.5 py-1 bg-gray-100 text-gray-700 text-xs font-medium rounded-full">
                        {ROLE_LABELS[member.role] || member.role}
                      </span>
                      <button
                        onClick={() => {
                          setEditingMemberId(member.id);
                          setEditRole(member.role);
                        }}
                        className="p-1.5 text-gray hover:text-black hover:bg-gray-light rounded transition-colors"
                        title="Edit role"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      {!member.inviteAccepted && (
                        <button
                          onClick={() => handleResendInvite(member.id)}
                          className="p-1.5 text-gray hover:text-blue-600 hover:bg-blue-50 rounded transition-colors"
                          title="Resend invite"
                        >
                          <RefreshCw className="w-4 h-4" />
                        </button>
                      )}
                      <button
                        onClick={() => handleToggleActive(member.id, member.isActive)}
                        className={`p-1.5 rounded transition-colors ${
                          member.isActive
                            ? 'text-gray hover:text-error hover:bg-red-50'
                            : 'text-gray hover:text-success hover:bg-green-50'
                        }`}
                        title={member.isActive ? 'Deactivate' : 'Reactivate'}
                      >
                        {member.isActive ? (
                          <Ban className="w-4 h-4" />
                        ) : (
                          <Check className="w-4 h-4" />
                        )}
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}

            {members.length === 0 && (
              <div className="px-6 py-8 text-center text-gray text-sm">
                No team members yet. Invite someone to get started.
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Role descriptions */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Role Permissions</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-3">
            {ROLES.map((role) => (
              <div key={role} className="flex items-start gap-3">
                <span className="px-2.5 py-1 bg-gray-100 text-gray-700 text-xs font-medium rounded-full shrink-0 mt-0.5">
                  {ROLE_LABELS[role]}
                </span>
                <p className="text-sm text-gray">{ROLE_DESCRIPTIONS[role]}</p>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
