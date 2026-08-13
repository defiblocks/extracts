import NextAuth from 'next-auth';
import type { Provider } from 'next-auth/providers';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';
import bcrypt from 'bcryptjs';
import { headers } from 'next/headers';
import { prisma } from './prisma';
import { verifyTotpSecret } from './two-factor';

// Build providers array - only include OAuth if env vars are set
const providers: Provider[] = [
  Credentials({
    name: 'credentials',
    credentials: {
      email: { label: 'Email', type: 'email' },
      password: { label: 'Password', type: 'password' },
      totpCode: { label: '2FA Code', type: 'text' },
      recoveryMode: { label: 'Recovery Mode', type: 'text' },
    },
    async authorize(credentials) {
      if (!credentials?.email || !credentials?.password) {
        throw new Error('Email and password are required');
      }

      const email = credentials.email as string;
      const password = credentials.password as string;

      // Find merchant by email
      const merchant = await prisma.merchant.findUnique({
        where: { email: email.toLowerCase() },
      });

      // Domain isolation — fail closed (block login if headers unavailable)
      const reqHeaders = await headers();
      const domainMerchantId = reqHeaders.get('x-merchant-id');

      if (!merchant) {
        // Check if this is a team member login
        const member = await prisma.merchantMember.findUnique({
          where: { email: email.toLowerCase() },
          include: {
            merchant: {
              select: { id: true, businessName: true, customDomain: true, domainVerified: true, status: true },
            },
          },
        });

        if (!member || !member.isActive || !member.inviteAccepted) {
          throw new Error('Invalid email or password');
        }

        const isValidMember = await bcrypt.compare(password, member.passwordHash);
        if (!isValidMember) throw new Error('Invalid email or password');

        // Domain isolation for member: on a custom domain, only that merchant's members can log in
        if (domainMerchantId && domainMerchantId !== member.merchantId) {
          throw new Error('Invalid email or password');
        }
        // Members must use the custom domain — block login from rift.ge
        if (!domainMerchantId && member.merchant.customDomain && member.merchant.domainVerified) {
          throw new Error(`Please sign in at https://${member.merchant.customDomain}`);
        }

        if (member.merchant.status === 'SUSPENDED') {
          throw new Error('Your account has been suspended');
        }

        // 2FA check for member
        if (member.twoFactorEnabled) {
          const totpCode = credentials.totpCode as string | undefined;
          const recoveryMode = credentials.recoveryMode as string | undefined;

          if (recoveryMode === 'true') {
            return {
              id: member.merchantId,
              email: member.email,
              name: member.name,
              memberId: member.id,
              role: member.role,
              twoFactorPending: true,
            };
          }

          if (!totpCode) throw new Error('2FA_REQUIRED');
          if (!member.twoFactorSecret) throw new Error('2FA configuration error. Please contact support.');

          let totpValid = false;
          try {
            totpValid = verifyTotpSecret({
              encryptedSecret: member.twoFactorSecret,
              wrappedDek: member.twoFactorWrappedDek,
              salt: member.twoFactorSalt,
              code: totpCode,
              password, // required for v2; ignored for v1
            });
          } catch {
            totpValid = false;
          }
          if (!totpValid) {
            throw new Error('Invalid 2FA code');
          }
        }

        await prisma.merchantMember.update({
          where: { id: member.id },
          data: { lastLoginAt: new Date() },
        });

        return {
          id: member.merchantId,
          email: member.email,
          name: member.name,
          memberId: member.id,
          role: member.role,
        };
      }

      // Check if account uses OAuth only
      if (!merchant.passwordHash) {
        throw new Error('Please sign in with your OAuth provider');
      }

      // Verify password
      const isValid = await bcrypt.compare(password, merchant.passwordHash);
      if (!isValid) {
        throw new Error('Invalid email or password');
      }

      // Domain isolation: on a custom domain, only that merchant can log in
      if (domainMerchantId && domainMerchantId !== merchant.id) {
        throw new Error('Invalid email or password');
      }

      // Check if email is verified
      if (!merchant.emailVerified) {
        throw new Error('Please verify your email address');
      }

      // Check if account is active
      if (merchant.status === 'SUSPENDED') {
        throw new Error('Your account has been suspended');
      }

      // If 2FA is enabled, verify TOTP code
      if (merchant.twoFactorEnabled) {
        const totpCode = credentials.totpCode as string | undefined;
        const recoveryMode = credentials.recoveryMode as string | undefined;

        // Recovery mode: skip TOTP, create session with twoFactorPending.
        // User is redirected to /2fa which shows the email-OTP recovery flow.
        if (recoveryMode === 'true') {
          return {
            id: merchant.id,
            email: merchant.email,
            name: merchant.businessName,
            emailVerified: merchant.emailVerified,
            twoFactorEnabled: merchant.twoFactorEnabled,
            twoFactorPending: true,
          };
        }

        if (!totpCode) {
          throw new Error('2FA_REQUIRED');
        }

        if (!merchant.twoFactorSecret) {
          throw new Error('2FA configuration error. Please contact support.');
        }

        let totpValid = false;
        try {
          totpValid = verifyTotpSecret({
            encryptedSecret: merchant.twoFactorSecret,
            wrappedDek: merchant.twoFactorWrappedDek,
            salt: merchant.twoFactorSalt,
            code: totpCode,
            password, // required for v2; ignored for v1
          });
        } catch {
          totpValid = false;
        }
        if (!totpValid) {
          throw new Error('Invalid 2FA code');
        }

      }

      return {
        id: merchant.id,
        email: merchant.email,
        name: merchant.businessName,
        emailVerified: merchant.emailVerified,
        twoFactorEnabled: merchant.twoFactorEnabled,
      };
    },
  }),
];

// Only add Google OAuth if credentials are configured
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  providers.push(
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      // Auto-linking disabled — linking is governed explicitly in the signIn callback
      // so we can enforce additional checks (2FA requirement for CREDENTIALS accounts).
      allowDangerousEmailAccountLinking: false,
      authorization: { params: { prompt: 'select_account' } },
    })
  );
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers,
  pages: {
    signIn: '/login',
    signOut: '/logout',
    error: '/login',
    verifyRequest: '/verify-email',
    newUser: '/onboarding',
  },
  callbacks: {
    async signIn({ user, account }) {
      // For OAuth providers, handle account linking
      if (account?.provider !== 'credentials') {
        const normalizedEmail = user.email!.toLowerCase();
        const reqHeaders = await headers();
        const domainMerchantId = reqHeaders.get('x-merchant-id');

        // Check both Merchant and MerchantMember tables
        const [existingMerchant, existingMember] = await Promise.all([
          prisma.merchant.findUnique({
            where: { email: normalizedEmail },
          }),
          prisma.merchantMember.findUnique({
            where: { email: normalizedEmail },
            include: {
              merchant: {
                select: { id: true, customDomain: true, domainVerified: true, status: true },
              },
            },
          }),
        ]);

        // --- Team member OAuth login ---
        if (existingMember && !existingMerchant) {
          // Land the member at a useful login page with a precise error code
          // instead of NextAuth's generic /login?error=AccessDenied. If the
          // merchant has a verified custom domain, redirect there (where they
          // actually belong); otherwise rift.ge.
          const memberDomain = existingMember.merchant.customDomain && existingMember.merchant.domainVerified
            ? existingMember.merchant.customDomain
            : null;
          const errBase = memberDomain ? `https://${memberDomain}/login` : `/login`;

          if (!existingMember.inviteAccepted) {
            return `${errBase}?error=invite_pending`;
          }
          if (!existingMember.isActive) {
            return `${errBase}?error=member_deactivated`;
          }
          if (existingMember.merchant.status === 'SUSPENDED') {
            return `${errBase}?error=account_suspended`;
          }

          // OAuth-to-CREDENTIALS takeover defense (members always register via password).
          // Without 2FA, an OAuth account compromise is a direct account takeover.
          // With 2FA, OAuth + TOTP is required — safe.
          //
          // When blocking, return a redirect URL (NextAuth v5 supports
          // `string` return from signIn) instead of `false`. `false` lands the
          // user at /login?error=AccessDenied with a misleading message;
          // returning a URL routes them to:
          //   - their merchant's custom-domain /login (where they belong) IF
          //     the merchant has a verified domain, OR
          //   - rift.ge /login with a precise error code otherwise.
          if (!existingMember.twoFactorEnabled) {
            console.warn(
              `[auth] OAuth sign-in blocked for member without 2FA: ${existingMember.id} via ${account?.provider ?? 'unknown'}`
            );
            if (existingMember.merchant.customDomain && existingMember.merchant.domainVerified) {
              return `https://${existingMember.merchant.customDomain}/login?error=oauth_requires_2fa`;
            }
            return `/login?error=oauth_requires_2fa`;
          }

          // v2 2FA is supported via OAuth: the /2fa verify page will ask for
          // password on top of the TOTP code so the DEK can be unwrapped.

          // Domain isolation for member
          if (domainMerchantId && domainMerchantId !== existingMember.merchantId) {
            return false;
          }

          user.id = existingMember.merchantId;
          user.memberId = existingMember.id;
          user.role = existingMember.role;
          user.twoFactorPending = existingMember.twoFactorEnabled;

          // Allow OAuth on rift.ge for members — the handoff flow requires OAuth
          // to complete on rift.ge (where callback URLs are registered), then
          // /api/auth/oauth-handoff-generate redirects to the custom domain.
          // Credentials login still blocks members on rift.ge (see authorize()).

          return true;
        }

        // --- Merchant owner OAuth login ---
        if (domainMerchantId) {
          // On custom domain: only the domain's merchant can sign in
          if (existingMerchant && existingMerchant.id !== domainMerchantId) {
            return false;
          }
          // New OAuth user on custom domain — block (registration only on rift.ge)
          if (!existingMerchant) {
            return false;
          }
        }

        if (existingMerchant) {
          // OAuth-single-factor defense: if the account HAS A PASSWORD and has
          // no 2FA enabled, reject OAuth sign-in. Otherwise OAuth alone would
          // bypass the password entirely, and anyone with a Google session
          // could walk in with one factor.
          //
          // Covers two scenarios:
          //   - CREDENTIALS-original accounts (password is the primary auth)
          //   - OAuth-original accounts that later added a password and then
          //     had 2FA wiped by a password reset (reset clears 2FA because
          //     the DEK was password-wrapped).
          //
          // Accounts with no password (pure OAuth) are allowed — OAuth is
          // their only factor by design. They should enable 2FA ASAP.
          if (existingMerchant.passwordHash && !existingMerchant.twoFactorEnabled) {
            console.warn(
              `[auth] OAuth sign-in blocked for password-holding merchant without 2FA: ${existingMerchant.id} via ${account?.provider ?? 'unknown'} (authProvider=${existingMerchant.authProvider})`
            );
            // Land the owner at the same surface they came from (rift.ge OR
            // their custom domain) with a precise error code, instead of
            // NextAuth's generic AccessDenied. Owners are allowed on rift.ge
            // even with a verified custom domain (to fix domain issues), so
            // we DON'T force them to the custom domain — they may have come
            // to rift.ge intentionally.
            if (domainMerchantId && existingMerchant.customDomain && existingMerchant.domainVerified) {
              return `https://${existingMerchant.customDomain}/login?error=oauth_requires_2fa`;
            }
            return `/login?error=oauth_requires_2fa`;
          }

          // v2 2FA is supported via OAuth: the /2fa verify page will ask for
          // password on top of the TOTP code so the DEK can be unwrapped.

          // Link OAuth to existing account (update emailVerified if needed)
          if (existingMerchant.authProvider === 'CREDENTIALS') {
            await prisma.merchant.update({
              where: { id: existingMerchant.id },
              data: {
                emailVerified: existingMerchant.emailVerified || new Date(),
              },
            });
          }
          user.id = existingMerchant.id;
          user.twoFactorPending = existingMerchant.twoFactorEnabled;

          // Owner can sign in from rift.ge — dashboard layout locks to domain settings only
        } else {
          // Create new Merchant record for OAuth users (no existing merchant or member).
          // Only Google is supported (GitHub OAuth was removed).
          const newMerchant = await prisma.merchant.create({
            data: {
              email: normalizedEmail,
              businessName: user.name || 'My Business',
              country: 'US',
              authProvider: 'GOOGLE',
              emailVerified: new Date(),
              status: 'PENDING_ONBOARDING',
            },
          });
          user.id = newMerchant.id;
        }
      }

      return true;
    },
    async redirect({ url, baseUrl }) {
      // Allow OAuth handoff redirects to verified merchant custom domains.
      // The default redirect callback blocks cross-origin redirects.
      // Only allow handoff URLs to domains that belong to a verified merchant.
      if (url.includes('/api/auth/oauth-handoff')) {
        try {
          const handoffHost = new URL(url).hostname;
          const merchant = await prisma.merchant.findUnique({
            where: { customDomain: handoffHost },
            select: { domainVerified: true },
          });
          if (merchant?.domainVerified) return url;
        } catch {}
      }
      // Allow redirect to a verified merchant's custom domain /login page
      // with an error query string. This is the escape hatch the signIn
      // callback uses to land team members (whose OAuth was blocked due
      // to missing 2FA) at the right login page with a useful error code,
      // rather than dumping them on rift.ge with a misleading message.
      try {
        const parsed = new URL(url);
        if (parsed.pathname === '/login' && parsed.searchParams.has('error')) {
          const merchant = await prisma.merchant.findUnique({
            where: { customDomain: parsed.hostname },
            select: { domainVerified: true },
          });
          if (merchant?.domainVerified) return url;
        }
      } catch {}
      // Default behavior: allow same-origin, reject cross-origin
      if (url.startsWith('/')) return `${baseUrl}${url}`;
      if (new URL(url).origin === baseUrl) return url;
      // Allow redirects to any verified custom-merchant domain. Without this,
      // logout callbackUrl from a custom domain gets stripped back to rift.ge.
      try {
        const host = new URL(url).hostname;
        const merchant = await prisma.merchant.findUnique({
          where: { customDomain: host },
          select: { domainVerified: true },
        });
        if (merchant?.domainVerified) return url;
      } catch {}
      return baseUrl;
    },
    async jwt({ token, user, account }) {
      if (user) {
        token.id = user.id;
        token.email = user.email;
        token.name = user.name;
        token.provider = account?.provider ?? 'credentials';
        token.memberId = user.memberId ?? null;
        token.role = user.role ?? null;
        token.twoFactorPending = user.twoFactorPending ?? false;
        // Anchor the token to issuance time for session-invalidation checks.
        // Stored in ms to match DB DateTime.getTime().
        token.issuedAtMs = Date.now();
      }

      // For existing sessions (not initial sign-in), refresh state from DB.
      // Two checks:
      //   1. Session-invalidation checkpoint — rejects tokens issued before
      //      the principal's last sessionsInvalidatedAt (password reset, 2FA
      //      disable, deactivation, etc.). JWT strategy is stateless, so this
      //      is how we kick active sessions server-side.
      //   2. Member role/active refresh — so role changes take effect without
      //      requiring re-login.
      if (!user && token.id) {
        try {
          const issuedAtMs = typeof token.issuedAtMs === 'number' ? token.issuedAtMs : 0;

          if (token.memberId) {
            const member = await prisma.merchantMember.findFirst({
              where: { id: token.memberId as string, merchantId: token.id as string },
              select: { role: true, isActive: true, sessionsInvalidatedAt: true },
            });
            if (!member || !member.isActive) {
              token.role = null;
              token.disabled = true;
            } else if (member.sessionsInvalidatedAt && member.sessionsInvalidatedAt.getTime() > issuedAtMs) {
              // Token was issued before the member's sessions were invalidated
              token.role = null;
              token.disabled = true;
            } else {
              token.role = member.role;
              token.disabled = false;
            }
          } else {
            // Owner session — check Merchant.sessionsInvalidatedAt
            const merchant = await prisma.merchant.findUnique({
              where: { id: token.id as string },
              select: { sessionsInvalidatedAt: true },
            });
            if (merchant?.sessionsInvalidatedAt && merchant.sessionsInvalidatedAt.getTime() > issuedAtMs) {
              token.disabled = true;
            }
          }
        } catch {
          // DB error — keep existing token values, requirePermission() has its own check
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (token && session.user) {
        // Disabled tokens (deactivated member, or any principal whose sessions
        // were invalidated server-side) get no usable session. Wipe id so every
        // route's session?.user?.id check fails.
        if (token.disabled) {
          session.user.id = '';
          session.user.email = '';
          session.user.name = '';
          session.user.memberId = (token.memberId as string) ?? null;
          session.user.role = null;
          session.user.disabled = true;
          return session;
        }
        session.user.id = token.id as string;
        session.user.email = token.email as string;
        session.user.name = token.name as string;
        session.user.memberId = (token.memberId as string) ?? null;
        session.user.role = (token.role as string) ?? null;
        session.user.twoFactorPending = token.twoFactorPending ?? false;
      }
      return session;
    },
  },
  session: {
    strategy: 'jwt',
    maxAge: 7 * 24 * 60 * 60, // 7 days
  },
  trustHost: true,
});

// Password hashing utilities
const SALT_ROUNDS = 12;

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export async function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

// Password validation
export function validatePassword(password: string): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (password.length < 8) {
    errors.push('Password must be at least 8 characters');
  }
  if (!/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter');
  }
  if (!/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter');
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least one number');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
