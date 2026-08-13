import { NextRequest, NextResponse } from 'next/server';
import { authenticateAgent } from '@/lib/agent-auth';

const GITHUB_REPO = 'riftlab/EnclaveWallet';

/**
 * GET /api/agent/download
 *
 * Streams the latest enclave-wallet release tarball to authenticated agents.
 * The tarball is fetched from a private GitHub repo using a server-side token.
 */
export async function GET(request: NextRequest) {
  const auth = await authenticateAgent(request);
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const githubToken = process.env.GITHUB_TOKEN;
  if (!githubToken) {
    return NextResponse.json(
      { error: 'Download not configured' },
      { status: 503 },
    );
  }

  try {
    // Fetch all releases sorted by semver (not /releases/latest which may lag behind)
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
      console.error('[download] GitHub releases API error:', releasesRes.status);
      return NextResponse.json(
        { error: 'No release available' },
        { status: 404 },
      );
    }

    const releases = await releasesRes.json() as Array<{
      tag_name: string;
      draft: boolean;
      prerelease: boolean;
      assets: Array<{ name: string; url: string; size: number }>;
    }>;

    // Pick the highest semver release (not draft/prerelease)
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
      return NextResponse.json(
        { error: 'No release available' },
        { status: 404 },
      );
    }

    const wantChecksum = request.nextUrl.searchParams.get('checksum') === '1';

    const assetSuffix = wantChecksum ? '.sha256' : '.tar.gz';
    const asset = release.assets?.find(
      (a: { name: string }) => a.name.endsWith(assetSuffix),
    );

    if (!asset) {
      return NextResponse.json(
        { error: wantChecksum ? 'No checksum in latest release' : 'No tarball in latest release' },
        { status: 404 },
      );
    }

    // Stream the asset
    const assetRes = await fetch(asset.url, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/octet-stream',
      },
      signal: AbortSignal.timeout(60_000),
    });

    if (!assetRes.ok || !assetRes.body) {
      return NextResponse.json(
        { error: 'Failed to fetch release asset' },
        { status: 502 },
      );
    }

    return new NextResponse(assetRes.body, {
      headers: {
        'Content-Type': wantChecksum ? 'text/plain' : 'application/gzip',
        'Content-Disposition': `attachment; filename="enclave-wallet-${release.tag_name}${assetSuffix}"`,
        ...(asset.size ? { 'Content-Length': String(asset.size) } : {}),
      },
    });
  } catch (error) {
    console.error('[download] Error:', error);
    return NextResponse.json(
      { error: 'Download failed' },
      { status: 500 },
    );
  }
}
