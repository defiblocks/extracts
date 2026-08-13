'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';

interface TermsRow {
  id: string;
  version: string;
  content: string;
  isActive: boolean;
  publishedAt: string | null;
  createdAt: string;
  createdBy: string | null;
  acceptanceCount: number;
}

/**
 * /rift-admin/terms
 *
 * Admin-only view for managing the Terms & Conditions versions that
 * verified merchants must accept. Three things on this page:
 *   - the list of all versions (active row pinned on top, then drafts
 *     + historical), with an inline preview of each one's markdown
 *   - a "New version" form (version label + markdown content + publish
 *     toggle) that creates a new row
 *   - per-row actions: publish a draft, delete a draft
 *
 * Published rows are intentionally not editable here — once accepted,
 * the content is part of the legal record. Typo or wording change =
 * publish a new version (v1 → v1.1).
 */
export default function AdminTermsPage() {
  const [rows, setRows] = useState<TermsRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [draftVersion, setDraftVersion] = useState('');
  const [draftContent, setDraftContent] = useState('');
  const [publishNow, setPublishNow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/rift-admin/terms', { cache: 'no-store' });
      if (!res.ok) throw new Error('Failed to load');
      const data = await res.json();
      setRows(data.versions || []);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onCreate = async () => {
    setSubmitting(true);
    setError('');
    try {
      const res = await fetch('/api/rift-admin/terms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: draftVersion.trim(),
          content: draftContent,
          publish: publishNow,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body.error || 'Failed to create version');
        return;
      }
      setDraftVersion('');
      setDraftContent('');
      setPublishNow(false);
      setShowForm(false);
      await load();
    } finally {
      setSubmitting(false);
    }
  };

  const onPublish = async (id: string) => {
    if (
      !window.confirm(
        'Publish this version? All verified merchants will be re-prompted to accept on next interaction.',
      )
    ) {
      return;
    }
    const res = await fetch(`/api/rift-admin/terms/${id}/publish`, { method: 'POST' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setError(body.error || 'Publish failed');
      return;
    }
    await load();
  };

  const onDelete = async (id: string) => {
    if (!window.confirm('Delete this draft? This cannot be undone.')) return;
    const res = await fetch(`/api/rift-admin/terms/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setError(body.error || 'Delete failed');
      return;
    }
    await load();
  };

  if (loading) {
    return <p className="text-gray text-sm">Loading terms…</p>;
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-serif font-semibold text-black">
            Terms &amp; Conditions
          </h1>
          <p className="text-gray text-sm mt-1">
            Manage the T&amp;C versions verified merchants must accept. Publishing a
            new version supersedes prior acceptances and re-prompts every merchant.
          </p>
        </div>
        <button
          onClick={() => setShowForm((v) => !v)}
          className="px-4 py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-dark"
        >
          {showForm ? 'Cancel' : 'New version'}
        </button>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-100 rounded-lg text-sm text-error">
          {error}
        </div>
      )}

      {showForm && (
        <div className="bg-white rounded-2xl border border-gray-light p-6 space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-dark mb-1">
              Version label
            </label>
            <input
              type="text"
              value={draftVersion}
              onChange={(e) => setDraftVersion(e.target.value)}
              placeholder="e.g. v1.0, v2.1, 2026-Q2"
              maxLength={64}
              className="w-full px-3 py-2 border border-gray-light rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
            <p className="text-xs text-gray mt-1">
              Must be unique. Published versions are immutable — bump the label
              for any change (typo, wording, legal review, etc.).
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-dark mb-1">
              Content (Markdown)
            </label>
            <textarea
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              rows={16}
              className="w-full px-3 py-2 border border-gray-light rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-primary"
              placeholder={'# Terms & Conditions\n\n1. ...\n'}
            />
          </div>
          <label className="flex items-center gap-2 text-sm text-gray-dark">
            <input
              type="checkbox"
              checked={publishNow}
              onChange={(e) => setPublishNow(e.target.checked)}
              className="w-4 h-4"
            />
            Publish immediately (otherwise save as draft)
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onCreate}
              disabled={submitting || !draftVersion.trim() || !draftContent.trim()}
              className="px-4 py-2 bg-primary text-black rounded-lg text-sm font-medium hover:bg-primary-dark disabled:opacity-50"
            >
              {submitting ? 'Saving…' : publishNow ? 'Create & publish' : 'Save draft'}
            </button>
          </div>
        </div>
      )}

      <div className="bg-white rounded-2xl border border-gray-light overflow-hidden">
        {rows.length === 0 ? (
          <div className="p-8 text-center text-sm text-gray">
            No terms versions yet. Create the first one above.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50">
              <tr>
                <th className="text-left p-3 font-medium text-gray">Version</th>
                <th className="text-left p-3 font-medium text-gray">Status</th>
                <th className="text-left p-3 font-medium text-gray">Published</th>
                <th className="text-right p-3 font-medium text-gray">Acceptances</th>
                <th className="text-right p-3 font-medium text-gray">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-light">
              {rows.map((row) => (
                // Fragment carries the per-row key. Anonymous <> fragments
                // can't take a key prop, so each pair of (row + optional
                // preview row) sits inside a keyed Fragment instead.
                <Fragment key={row.id}>
                  <tr>
                    <td className="p-3 font-mono">{row.version}</td>
                    <td className="p-3">
                      {row.isActive ? (
                        <span className="inline-block px-2 py-0.5 text-xs font-medium rounded bg-green-100 text-green-700">
                          Active
                        </span>
                      ) : row.publishedAt ? (
                        <span className="inline-block px-2 py-0.5 text-xs font-medium rounded bg-gray-100 text-gray-dark">
                          Historical
                        </span>
                      ) : (
                        <span className="inline-block px-2 py-0.5 text-xs font-medium rounded bg-amber-100 text-amber-700">
                          Draft
                        </span>
                      )}
                    </td>
                    <td className="p-3 text-gray-dark">
                      {row.publishedAt ? new Date(row.publishedAt).toLocaleString() : '—'}
                    </td>
                    <td className="p-3 text-right text-gray-dark">{row.acceptanceCount}</td>
                    <td className="p-3 text-right space-x-2">
                      <button
                        onClick={() => setPreviewId((cur) => (cur === row.id ? null : row.id))}
                        className="text-primary-dark hover:underline"
                      >
                        {previewId === row.id ? 'Hide' : 'Preview'}
                      </button>
                      {!row.isActive && row.publishedAt === null && (
                        <>
                          <button onClick={() => onPublish(row.id)} className="text-primary-dark hover:underline">
                            Publish
                          </button>
                          {row.acceptanceCount === 0 && (
                            <button onClick={() => onDelete(row.id)} className="text-error hover:underline">
                              Delete
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                  {previewId === row.id && (
                    <tr>
                      <td colSpan={5} className="bg-gray-50 p-4">
                        <div className="prose prose-sm max-w-none">
                          <ReactMarkdown>{row.content}</ReactMarkdown>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
