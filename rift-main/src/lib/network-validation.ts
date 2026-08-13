/**
 * Network validation utilities — shared SSRF protection.
 *
 * Used by webhook URL validation and vault DB URL validation.
 * Blocks private IPs, cloud metadata endpoints, and DNS rebinding.
 */

import { resolve4, resolve6 } from 'dns/promises';

/**
 * Check if an IP address is private, loopback, link-local, or otherwise non-public.
 * Blocks SSRF via merchant-configurable URLs.
 */
export function isPrivateIp(ip: string): boolean {
  // IPv4
  if (ip.startsWith('127.')) return true;         // loopback
  if (ip.startsWith('10.')) return true;           // RFC1918
  if (ip.startsWith('192.168.')) return true;      // RFC1918
  if (ip.startsWith('169.254.')) return true;      // link-local
  if (ip === '0.0.0.0') return true;
  // 172.16.0.0 - 172.31.255.255
  if (ip.startsWith('172.')) {
    const second = parseInt(ip.split('.')[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  // Cloud metadata endpoints
  if (ip === '169.254.169.254') return true;        // AWS/GCP/Azure metadata
  if (ip.startsWith('100.')) {                      // 100.64.0.0/10 (CGNAT / Tailscale)
    const second = parseInt(ip.split('.')[1], 10);
    if (second >= 64 && second <= 127) return true;
  }
  // IPv6
  const ipLower = ip.toLowerCase();
  if (ipLower === '::1' || ipLower === '::') return true;    // loopback / unspecified
  if (ipLower.startsWith('fc') || ipLower.startsWith('fd')) return true; // unique local (fc00::/7)
  // fe80::/10 = fe80:: through febf:: (link-local)
  if (ipLower.startsWith('fe')) {
    const thirdChar = ipLower.charAt(2);
    if ('89ab'.includes(thirdChar)) return true;
  }
  // IPv6-mapped IPv4 — ::ffff:127.0.0.1
  if (ipLower.startsWith('::ffff:')) {
    const ipv4 = ipLower.slice(7);
    return isPrivateIp(ipv4);
  }
  return false;
}

/**
 * Validate a database hostname for SSRF safety.
 * Parses the URL, checks the scheme, blocks localhost, resolves DNS,
 * and checks all resolved IPs against isPrivateIp().
 */
export async function validateDbHostname(
  dbUrl: string
): Promise<{ valid: boolean; error?: string }> {
  let url: URL;
  try {
    url = new URL(dbUrl);
  } catch {
    return { valid: false, error: 'Invalid database URL' };
  }

  // Must be postgres:// or postgresql://
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return { valid: false, error: 'Only PostgreSQL databases are supported (postgres:// or postgresql://)' };
  }

  // Enforce SSL — reject explicit sslmode=disable
  if (dbUrl.includes('sslmode=disable')) {
    return { valid: false, error: 'SSL is required for vault database connections. Remove sslmode=disable from the URL.' };
  }

  // Block localhost hostnames explicitly
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '127.0.0.1') {
    return { valid: false, error: 'Database URL must not point to localhost' };
  }

  // Resolve ALL DNS records (A + AAAA) and block if ANY resolve to a private IP
  try {
    const allIps: string[] = [];
    try { allIps.push(...await resolve4(hostname)); } catch { /* no A records */ }
    try { allIps.push(...await resolve6(hostname)); } catch { /* no AAAA records */ }

    if (allIps.length === 0) {
      return { valid: false, error: 'Database hostname could not be resolved' };
    }

    for (const ip of allIps) {
      if (isPrivateIp(ip)) {
        return { valid: false, error: 'Database URL must resolve to a public IP address' };
      }
    }

    return { valid: true };
  } catch {
    return { valid: false, error: 'Database hostname could not be resolved' };
  }
}
