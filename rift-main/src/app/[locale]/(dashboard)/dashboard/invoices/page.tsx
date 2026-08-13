import { redirect } from 'next/navigation';

/**
 * Backwards-compat stub. The requisites list moved from
 * /dashboard/invoices to /dashboard/requisites (2026-06). Old bookmarks
 * and already-sent email links land here and forward. Safe to remove
 * after a deprecation window once those links have aged out.
 */
export default function InvoicesListRedirect() {
  redirect('/dashboard/requisites');
}
