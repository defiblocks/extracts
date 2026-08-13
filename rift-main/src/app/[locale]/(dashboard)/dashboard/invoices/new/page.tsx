import { redirect } from 'next/navigation';

/**
 * Backwards-compat stub for the renamed route
 * (/dashboard/invoices/new → /dashboard/requisites/new, 2026-06).
 */
export default function NewRequisiteRedirect() {
  redirect('/dashboard/requisites/new');
}
