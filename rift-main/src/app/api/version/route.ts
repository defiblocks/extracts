/**
 * GET /api/version
 *
 * Returns the git SHA of the currently-deployed build. Used by the
 * cf-cache-purge GitHub Actions workflow to detect when Railway has
 * actually swapped to the new container before purging Cloudflare cache.
 *
 * `RAILWAY_GIT_COMMIT_SHA` is automatically set by Railway on every
 * deploy — points to the commit that triggered the build.
 *
 * Public endpoint, no secret. The SHA is not sensitive (it's already in
 * git history, which is the public source of truth). Cache-Control set
 * to no-store so each poll genuinely hits origin.
 *
 * IMPORTANT: do NOT rename to `_version` (with underscore prefix).
 * Next.js App Router treats folders starting with `_` as PRIVATE folders
 * and excludes them from routing — the route silently returns 404 with
 * a prerendered not-found page. We hit this on the first deploy of this
 * endpoint (Apr 27, 2026); cache-purge workflow timed out polling for a
 * route that didn't exist as a route.
 * Reference: https://nextjs.org/docs/app/getting-started/project-structure#private-folders
 */
import { NextResponse } from 'next/server';

export async function GET() {
  return NextResponse.json(
    {
      sha: process.env.RAILWAY_GIT_COMMIT_SHA ?? null,
      shortSha: (process.env.RAILWAY_GIT_COMMIT_SHA ?? '').slice(0, 7),
      branch: process.env.RAILWAY_GIT_BRANCH ?? null,
      deploymentId: process.env.RAILWAY_DEPLOYMENT_ID ?? null,
      timestamp: new Date().toISOString(),
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, max-age=0, must-revalidate',
      },
    },
  );
}
