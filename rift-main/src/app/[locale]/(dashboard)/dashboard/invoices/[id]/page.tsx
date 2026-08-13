import { redirect } from 'next/navigation';

/**
 * Backwards-compat stub for the renamed route
 * (/dashboard/invoices/{id} → /dashboard/requisites/{id}, 2026-06).
 * This is the link shape used in older notification emails, so keep it
 * for a full deprecation window before removing.
 */
export default async function RequisiteDetailRedirect({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  redirect(`/dashboard/requisites/${id}`);
}
