import { NextResponse } from 'next/server';

const GITHUB_REPO = 'riftlab/EnclaveWallet';

/**
 * GET /api/agent/install-script
 *
 * Serves the install.sh script from the latest GitHub release tag.
 * Fetched from source at the release tag — not from main branch.
 *
 * Public endpoint — no auth required (the script itself asks for the API key).
 */
export async function GET() {
  const githubToken = process.env.GITHUB_TOKEN;
  if (!githubToken) {
    return new NextResponse('# Error: install not configured on server\nexit 1\n', {
      status: 503,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  try {
    // Find the latest release (same logic as /api/agent/download)
    const releasesRes = await fetch(
      `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=20`,
      {
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(10_000),
      },
    );

    if (!releasesRes.ok) {
      return new NextResponse('# Error: could not fetch releases\nexit 1\n', {
        status: 502,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    const releases = await releasesRes.json() as Array<{
      tag_name: string;
      draft: boolean;
      prerelease: boolean;
    }>;

    function semverParts(tag: string): number[] {
      return tag.replace(/^v/, '').split('.').map(Number);
    }
    const valid = releases
      .filter(r => !r.draft && !r.prerelease && /^v?\d+\.\d+\.\d+$/.test(r.tag_name))
      .sort((a, b) => {
        const ap = semverParts(a.tag_name);
        const bp = semverParts(b.tag_name);
        for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
          if ((bp[i] ?? 0) !== (ap[i] ?? 0)) return (bp[i] ?? 0) - (ap[i] ?? 0);
        }
        return 0;
      });

    const release = valid[0];
    if (!release) {
      return new NextResponse('# Error: no release available\nexit 1\n', {
        status: 404,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    // Fetch install.sh from the release tag (not main branch)
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_REPO}/contents/install.sh?ref=${release.tag_name}`,
      {
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: 'application/vnd.github.raw+json',
        },
        signal: AbortSignal.timeout(10_000),
      },
    );

    if (!res.ok) {
      return new NextResponse('# Error: could not fetch install script from release\nexit 1\n', {
        status: 502,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    const script = await res.text();

    return new NextResponse(script, {
      headers: {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-cache',
      },
    });
  } catch {
    return new NextResponse('# Error: install script fetch failed\nexit 1\n', {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    });
  }
}
