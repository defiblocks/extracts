export type Role = 'ADMIN' | 'OPERATOR' | 'ACCOUNTANT' | 'AUDITOR' | 'VIEWER';

export const ROLE_PERMISSIONS: Record<Role, string[]> = {
  ADMIN: [
    'read', 'write', 'create_invoice',
    'manage_settings', 'manage_team', 'manage_vasp', 'manage_vault',
    'view_billing', 'view_audit',
  ],
  OPERATOR: ['read', 'write', 'create_invoice'],
  ACCOUNTANT: ['read', 'view_billing', 'view_audit'],
  AUDITOR: ['read', 'view_billing', 'view_audit'],
  VIEWER: ['read'],
};

export const ROLE_LABELS: Record<string, string> = {
  ADMIN: 'Admin',
  OPERATOR: 'Operator',
  ACCOUNTANT: 'Accountant',
  AUDITOR: 'Auditor',
  VIEWER: 'Viewer',
};

/**
 * Check if a user has a specific permission.
 * Owner (memberId is null/undefined) has full access.
 * Member with no role fails closed (no access).
 */
export function hasPermission(
  role: string | null | undefined,
  permission: string,
  memberId?: string | null
): boolean {
  // Owner (no memberId) has full access
  if (!memberId) return true;
  // Member with missing role = fail closed
  if (!role) return false;
  return ROLE_PERMISSIONS[role as Role]?.includes(permission) ?? false;
}
