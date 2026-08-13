# RIFT

RIFT is a multi-tenant crypto payments dashboard (Next.js App Router) with:
- Merchant checkout + dashboard
- Role-based team members (`MerchantMember`)
- Background jobs (BullMQ worker)
- DeFi Tracker (cloud-based, AWS Nitro Enclave) for non-custodial signing

## Getting Started

### Prerequisites

- Node.js + npm
- Postgres (Neon in production) and Redis (rate limiting + BullMQ)
- `.env` / `.env.local` configured (see `CLAUDE.md` for the current env list)

### Run Locally

Install deps and start Next.js:

```bash
npm install
npm run dev
```

Build checks:

```bash
npm run lint
npm run build
```

Seed data (VASP providers):

```bash
npm run db:seed
```

### Worker

```bash
cd worker
npm install
npm run dev
```

### Legacy Wallet Agent (Electron — replaced by DeFi Tracker)

```bash
cd wallet-agent
npm install
npm run dev
```

## Learn More

- Contributor guide: `AGENTS.md`
- Implementation notes: `CLAUDE.md`

## Custom Domains (Railway)

When Railway is configured, domain setup is Railway-first:
- Save domain in Settings -> Domain
- Use the exact DNS records returned by Railway (includes `_railway-verify` TXT)
- Cloudflare: set CNAME records to DNS-only (gray cloud) until verified
