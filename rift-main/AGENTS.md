# Repository Guidelines

## Project Structure & Module Organization

- `src/`: Next.js (App Router). Pages/routes in `src/app/` (API: `src/app/api/**/route.ts`).
- `src/components/`, `src/lib/`, `src/services/`: UI + core logic (auth/permissions, vault/crypto, rate limits, VASP, domains).
- `src/i18n/`, `src/messages/`: Localization (most UI routes are under `src/app/[locale]/...`).
- `prisma/schema.prisma`, `prisma/migrations/`, `prisma/seed.ts`: DB schema, migrations, seed.
- `worker/`: BullMQ worker (build output: `worker/dist/`).
- `wallet-agent/`: Legacy Electron app (replaced by DeFi Tracker / enclave-wallet).

## Build, Test, and Development Commands

- Root: `npm run dev`, `npm run build` (includes `prisma generate`), `npm run lint`, `npm run db:seed`, `npm run start`.
- Worker: `cd worker && npm run dev|build|start|typecheck`.
- Legacy Wallet Agent: `cd wallet-agent && npm run dev|build|start|package|typecheck` (replaced by DeFi Tracker).

## Coding Style & Naming Conventions

- TypeScript `strict`; alias `@/*` -> `src/*`. Lint: ESLint v9 (`eslint.config.mjs`).
- Conventions: components `PascalCase.tsx`, hooks `useThing.ts`, Zod `*Schema`.

## Testing Guidelines

- No root test runner. Baseline checks: `npm run lint` and `npm run build`. Keep webhook/worker handlers idempotent.

## Commit & Pull Request Guidelines

- Commit messages are short, imperative, and verb-led (common verbs: `Fix`, `Add`, `Harden`, `Support`, `Gate`, `Bump`).
- PRs: summary + rationale + rollback notes; screenshots for UI; for APIs include example request/response and auth assumptions.

## Auth, Multi-Tenancy, and Security Notes

- Multi-tenancy is enforced in `middleware.ts`; treat tenant headers as spoofable on `rift.ge`.
- For privileged routes, use `requirePermission()` (`src/lib/permissions.ts`) and `hasPermission()` (`src/lib/role-permissions.ts`).
- Session model: `session.user.id` is always `merchantId`; members use `memberId` + `role` (`src/types/next-auth.d.ts`). Determine owner via `!memberId`.
- Member-facing security (2FA/password/reset) must operate on `MerchantMember` when `memberId` is present.
- Custom domains: when Railway is configured, show and follow Railway DNS requirements (`Merchant.railwayDnsRecords`, includes `_railway-verify` TXT); `_rift-verify` is a non-Railway fallback only.
- No secrets in git; avoid logging raw tokens (hash them for rate-limit keys).

## Database Changes (Prisma)

- Prefer migrations (`prisma/migrate deploy` in deploy environments). `npm run build` runs `prisma generate`.
- If `prisma db push` is used in dev, follow up with a migration + `migrate resolve` so environments stay consistent.
