# Enclave Wallet Web UI — Implementation Plan

## Overview

Replace the Python TUI with a browser-based React web UI. The agent Fastify server already has all 41 API endpoints. We add a React SPA served via Caddy (auto-HTTPS) on port 443, with the same functionality as the TUI but with modern web design matching the RIFT dashboard.

## Security Invariant — MUST NOT CHANGE

The following components are **frozen** — zero modifications allowed:
- `enclave/src/` — Rust enclave (signing, policy, TOTP, cosign verification, KMS)
- `agent/src/enclave/` — vsock client, attestation verifier, KMS relay
- `agent/src/agent/` — API client, poller, executor, gas manager
- `agent/src/wallet/` — keystore, HD wallet, signer
- `agent/src/config/store.ts` — encrypted config store

The web UI is a **display-only frontend** that calls the same HTTP API the TUI calls. The agent processes requests identically regardless of whether they come from a Python TUI or a React browser.

**Allowed modifications to `agent/src/api/server.ts`:**
- Add CORS headers for Caddy proxy
- Return Bearer token in auth responses (for browser storage)
- Add `GET /update-status` and `POST /update` endpoints
- No changes to existing endpoint logic, auth gates, or cosign flow

**Merchant flow after implementation:**
1. Deploy CloudFormation (enter API key + allowed IP + optional domain)
2. Open `https://<elastic-ip>` or `https://wallet.merchant.com` in browser
3. Login with password + 2FA → use wallet

**No local software. No terminal. No bat file. Just a browser.**

---

## Architecture

```
Internet (merchant's browser)
    │
    │ HTTPS (port 443, IP-locked in security group)
    ▼
┌─────────────────────────────────────────────┐
│  EC2 Instance                               │
│                                             │
│  Caddy (port 443, auto-HTTPS)               │
│    ├── /api/* → reverse proxy → localhost:3100 (Fastify agent) │
│    └── /* → serve React SPA static files    │
│                                             │
│  Fastify Agent (port 3100, localhost only)   │
│    └── vsock proxy → Nitro Enclave          │
└─────────────────────────────────────────────┘
```

- **Caddy** handles HTTPS (Let's Encrypt auto-cert or self-signed), serves the React SPA, proxies API calls to Fastify
- **Fastify** stays on `127.0.0.1:3100` (unchanged) — never exposed to internet
- **Security group** opens port 443, locked to merchant's IP

---

## Phase 0: Documentation & Patterns Reference

### Agent API (41 endpoints)
- Full endpoint map in research report (server.ts lines 291-1669)
- Auth: Bearer token from `~/.rift-agent/.api-token` (auto-generated)
- All JSON, no CORS currently configured
- 5 cosign-gated endpoints: POST /exchange-config, DELETE /exchange-config/:id, POST /transfer-policy, POST /conversion, POST /reset-wallet

### RIFT Dashboard Design System (copy these patterns)
- **Tailwind v4** with CSS variables: primary=#b6e0d3, black=#000, gray=#666, gray-light=#f4f4f4
- **Fonts**: Inter (body), Playfair Display (headings), JetBrains Mono (code/addresses)
- **Icons**: lucide-react exclusively
- **Layout**: Card-based sections with CardHeader/CardContent, stacked with space-y-6
- **No modals** in dashboard — use inline forms. Exception: confirmation dialogs, 2FA setup
- **Button** component: variant (primary/outline/ghost/danger), size (sm/md/lg), isLoading
- **Input** component: label, error, hint props, password toggle
- **Status badges**: colored pills (bg-amber-100 text-amber-800, bg-green-100 text-green-800)
- **Alert banners**: bg-{color}-50 border-{color}-200 text-{color}-800
- **cn()** utility from clsx + tailwind-merge
- **Polling**: useEffect + setInterval for live data

### HTTPS (Caddy approach)
- Caddy binary download (no package manager needed on AL2023)
- Caddyfile: `domain { reverse_proxy localhost:3100 }` — auto HTTPS
- For IP-only (no domain): self-signed cert via Caddy's `tls internal`
- Static file serving: `file_server` + `try_files {path} /index.html` for SPA

---

## Phase 1: Infrastructure — CloudFormation + Caddy + Elastic IP

### What to implement

**1a. Update CloudFormation template:**
- Add `AllowedIP` parameter (CIDR, e.g. `203.0.113.5/32`)
- Add optional `DomainName` parameter (e.g. `wallet.merchant.com`, default empty)
- Add `AWS::EC2::EIP` + `AWS::EC2::EIPAssociation` (Elastic IP)
- Change security group: open port 443 from `AllowedIP` only, open port 80 from `AllowedIP` (for Let's Encrypt ACME challenge)
- Remove `CLIUser` and `CLIAccessKey` resources (no longer needed)
- Remove SSM-related outputs
- Add outputs: `WalletURL` (`https://<ElasticIP>` or `https://<domain>`), `ElasticIP`
- Update UserData to install Caddy and generate Caddyfile

**1b. Update install.sh:**
- Install Caddy binary (`curl -sL https://caddyserver.com/api/download...`)
- Generate Caddyfile based on domain config:
  - If domain set: `domain.com { reverse_proxy localhost:3100 }`
  - If IP only: `https://<IP> { tls internal; reverse_proxy localhost:3100 }` (self-signed)
- Caddy serves static files from `~/enclave-wallet/web/dist/`
- Create systemd service for Caddy

**1c. Update start-wallet.sh:**
- Remove TUI launch (`python3.11 -m wallet_tui`)
- Start agent as background daemon (not interactive TUI)
- Start/restart Caddy
- Agent logs to `~/.rift-agent/agent.log`
- The script becomes a service manager, not an interactive launcher

**1d. Create systemd services:**
- `enclave-wallet.service` — starts enclave + vsock proxy + agent
- `caddy.service` — serves HTTPS (auto-restarts)
- Both enabled on boot — wallet runs unattended

### Files to modify
- `enclave-wallet/cloudformation.yml`
- `enclave-wallet/install.sh`

### Files to create
- `enclave-wallet/Caddyfile.template`

### Files to remove (later, in cleanup phase)
- `enclave-wallet/rift-connect.bat`
- `enclave-wallet/rift-connect.ps1`
- `enclave-wallet/connect.ps1`

### Verification
- Deploy stack → Elastic IP in outputs
- `curl -k https://<ElasticIP>/api/health` returns `{"ok":true}` (via Caddy proxy)
- Port 443 accessible from allowed IP only
- Port 22, 3100 not accessible from internet

---

## Phase 2: Web Frontend — Project Setup + Auth Screens

### What to implement

**2a. Initialize React project:**
- Vite + React + TypeScript in `enclave-wallet/web/`
- Tailwind v4 with RIFT dashboard CSS variables (copy from `src/app/globals.css`)
- Copy fonts: Inter, Playfair Display, JetBrains Mono
- Install: lucide-react, clsx, tailwind-merge
- Create `cn()` utility
- Create base components: Button, Card, Input, Alert, Badge, Spinner

**2b. API client module:**
- `web/src/api/client.ts` — fetch wrapper that reads auth token from cookie/localStorage
- Auto-attaches `Authorization: Bearer <token>` header
- Error handling: 401 → redirect to login, 403 → show error
- Typed response interfaces for all 41 endpoints

**2c. Auth flow (Login/Setup/Unlock):**
- Route: `/` — checks `/api/status`:
  - `setupComplete: false` → show Setup page
  - `unlocked: false` → show Unlock page
  - Otherwise → show Dashboard
- **Setup page** (3-step wizard matching TUI):
  1. Seed + password (textarea + two password inputs + "Generate" button)
  2. Server connection (URL + API key inputs + "Connect" button)
  3. Done (gas wallet address + first deposit address display)
- **Unlock page**: password input + "Unlock" button + lockout display
- **Auth token**: Bearer token from `GET /api/health` is not auth-gated, but the token itself comes from the agent's `.api-token` file. For web UI, the agent will need to return the token after successful unlock (or use a session cookie).

**2d. Agent auth adapter:**
- Currently: TUI reads `~/.rift-agent/.api-token` from disk
- Web UI can't read files → agent returns the token after `/unlock` or `/setup-seed`
- Add to Fastify: set an HTTP-only secure cookie with the bearer token on successful auth
- Or: return the token in the response and store in localStorage (simpler)

### Files to create
- `enclave-wallet/web/` — entire Vite project
- `enclave-wallet/web/src/api/client.ts`
- `enclave-wallet/web/src/components/ui/` — Button, Card, Input, Alert, Badge, Spinner
- `enclave-wallet/web/src/pages/Setup.tsx`
- `enclave-wallet/web/src/pages/Unlock.tsx`
- `enclave-wallet/web/src/App.tsx` — router + auth state

### Files to modify
- `enclave-wallet/agent/src/api/server.ts` — add token return on auth, add CORS for localhost dev

### Verification
- `cd web && npm run dev` → opens in browser
- Setup flow: generate seed → enter password → connect → shows addresses
- Unlock flow: enter password → redirects to dashboard
- Wrong password → error message + lockout after 5 attempts

---

## Phase 3: Web Frontend — Dashboard + Tasks

### What to implement

**3a. Dashboard page:**
- Agent status bar: Running/Stopped indicator + Start/Stop button
- Metric cards: Forward count, Refund count (colored by urgency)
- Gas wallet balances: ETH, MATIC, TRX with LOW warnings
- Warning banner: "No exchange provider configured" when applicable
- Activity feed: last 15 tasks grouped by taskId, status icons, tx hashes with explorer links
- Auto-refresh every 10 seconds
- Endpoints: GET /status, GET /agent-status, GET /gas-wallet, GET /exchange-config/whitebit, GET /exchange-config/coinmania, GET /activity-history, POST /start, POST /stop

**3b. Tasks page:**
- Task list with filter (All / Forwards / Refunds)
- Each task: status icon, task ID, amount/asset, last message
- Task detail panel: header, timeline, tx hashes with explorer links
- Action buttons: Dismiss (running/error tasks), Resume (dismissed tasks)
- Auto-refresh every 10 seconds
- Endpoints: GET /activity-history, POST /dismiss-task, POST /reopen-task

**3c. Reauth modal:**
- Inline dialog (or modal): password + optional 2FA code
- Used by: Start agent, save provider, delete provider, toggle conversion, save policy, reset vault
- Endpoint: POST /reauth-sensitive

### Files to create
- `web/src/pages/Dashboard.tsx`
- `web/src/pages/Tasks.tsx`
- `web/src/components/StatusBar.tsx`
- `web/src/components/GasWallet.tsx`
- `web/src/components/ActivityFeed.tsx`
- `web/src/components/TaskList.tsx`
- `web/src/components/TaskDetail.tsx`
- `web/src/components/ReauthDialog.tsx`

### Verification
- Dashboard shows agent status, metrics, gas balances, activity
- Start/Stop agent works
- Tasks list shows with filters
- Dismiss/Resume tasks works
- Auto-refresh updates data

---

## Phase 4: Web Frontend — Settings + Security

### What to implement

**4a. Settings page (4 sections as Cards):**
- **Connection**: URL + API key, status indicator (✓ Connected / ○ Not configured), Save/Test buttons
- **WhiteBIT**: URL + key + secret, conversion toggle, status indicator, Save/Test/Delete
- **Coinmania**: URL + key, conversion toggle, status indicator, Save/Test/Delete
- **Auto-Lock**: minutes input + Save
- Cosign-aware: Save/Delete/Toggle show "Approval requested" alerts with link to Security page
- Endpoints: all exchange-config, conversion, api-config, auto-lock-minutes endpoints

**4b. Security page (4 sections as Cards):**
- **Two-Factor Authentication**: status display, Enable/Disable buttons
  - Enable: shows TOTP secret + QR code (use `qrcode` npm package), confirm with password + code
  - Disable: password + TOTP code
- **Transfer Policy**: enforce checkboxes, 9 cap rows (per-tx + daily), Save button
- **Co-Sign Approvals**: status, pending list with Apply/Dismiss buttons, 15s polling
  - Apply: inline form with two TOTP code inputs
- **Danger Zone**: Reset Vault button with confirmation dialog (checkbox + "RESET" input)
- Endpoints: all security, 2FA, transfer-policy, cosign, reset-wallet endpoints

**4c. Layout shell:**
- Sidebar navigation: Dashboard, Tasks, Settings, Security icons + labels
- Header: wallet name + lock button
- Active nav item highlighted
- Auto-lock detection: poll /status every 10s, redirect to Unlock if locked

### Files to create
- `web/src/pages/Settings.tsx`
- `web/src/pages/Security.tsx`
- `web/src/components/Layout.tsx` — sidebar + header shell
- `web/src/components/ProviderCard.tsx` — reusable exchange provider form
- `web/src/components/TransferPolicy.tsx` — cap editor grid
- `web/src/components/CosignApprovals.tsx` — approval list + apply/dismiss
- `web/src/components/TwoFactorSetup.tsx` — QR code + confirm flow
- `web/src/components/ResetVault.tsx` — confirmation dialog

### Verification
- All 4 settings sections work (save, test, delete providers)
- 2FA enable/disable with QR code
- Transfer policy save with caps
- Cosign approvals: list, apply (two TOTP codes), dismiss
- Reset vault: full cosign flow → redirect to setup
- Auto-lock → redirect to unlock page

---

## Phase 5: Auto-Update from Web UI

### What to implement

**5a. Update check in agent:**
- Background timer: check `latestAgentVersion` from RIFT server every hour
- Store result in memory: `{ available: boolean, currentVersion: string, latestVersion: string }`
- New endpoint: `GET /update-status` → returns update availability
- New endpoint: `POST /update` → triggers install script, restarts agent + Caddy

**5b. Update UI in web frontend:**
- Settings page: "Check for updates" button
- If update available: amber banner at top of every page
- "Update now" button → shows progress, restarts services, page auto-refreshes

**5c. Update mechanism:**
- `POST /update` runs: `curl -fsSL $apiUrl/api/agent/install-script | bash -s -- $apiKey`
- Then restarts systemd services: `sudo systemctl restart enclave-wallet caddy`
- Agent sends progress via response before dying (or uses a flag file)
- Web UI polls `/health` after triggering update, shows "Restarting..." until it responds

### Files to modify
- `enclave-wallet/agent/src/api/server.ts` — add /update-status, /update endpoints
- `enclave-wallet/web/src/components/UpdateBanner.tsx`
- `enclave-wallet/web/src/pages/Settings.tsx` — add update section

### Verification
- GET /update-status returns correct version info
- "Check for updates" button works
- Update banner appears when update available
- "Update now" triggers install + restart, page recovers

---

## Phase 6: Cleanup + Polish

### What to implement

**6a. Remove TUI dependency:**
- Remove `enclave-wallet/tui/` from release tarball (or keep for fallback)
- Update install.sh: skip TUI pip install, add Caddy install, build web assets
- Update start-wallet.sh → becomes a systemd service manager

**6b. Remove connect scripts:**
- Delete `rift-connect.bat`, `rift-connect.ps1`, `connect.ps1`
- Update CloudFormation: remove CLIUser, CLIAccessKey, SSM outputs
- Security group: only port 443 + 80 (for ACME), locked to merchant IP

**6c. No source code on EC2 — compiled-only release:**
- GitHub Actions builds everything BEFORE creating the release tarball:
  - **Agent**: `esbuild` bundles all TypeScript into a single minified `agent.js` (no source files shipped)
  - **Web UI**: `vite build` produces minified `web/dist/` (no React source shipped)
  - **Enclave**: Rust source stays in Docker image only — EC2 runs `nitro-cli build-enclave` from the image (no .rs files on disk)
- Release tarball contains:
  ```
  agent.js              # single minified bundle
  agent/package.json    # for version tracking only
  agent/node_modules/   # runtime dependencies
  web/dist/             # built SPA (minified HTML/CSS/JS)
  enclave/Dockerfile.enclave  # Docker image definition (built on EC2)
  install.sh
  Caddyfile.template
  ```
- **No TypeScript, no React source, no Rust source** on the merchant's EC2
- Variable names mangled, comments stripped, files merged — practically unreadable
- Caddy serves from `~/enclave-wallet/web/dist/`

**6d. Domain management:**
- CloudFormation parameter: optional `DomainName`
- If set: Caddy uses real domain (Let's Encrypt auto-cert)
- If not: Caddy uses Elastic IP with `tls internal` (self-signed, browser warning)
- Merchant can update domain later by editing Caddyfile and restarting Caddy

### Verification
- Full flow: CloudFormation deploy → open URL → setup → use wallet
- No terminal access needed at any point
- Auto-update works from browser
- Domain with HTTPS works (no browser warning)
- IP-only with self-signed works (browser warning accepted once)

---

## Phase 7: Final Verification

### Security checklist
- [ ] Port 443 locked to merchant IP in security group
- [ ] Port 3100 (Fastify) NOT accessible from internet (localhost only)
- [ ] Bearer token required for all API calls (except /health)
- [ ] Password + 2FA required for sensitive operations
- [ ] Cosign required for 5 sensitive config changes
- [ ] HTTPS enabled (Let's Encrypt or self-signed)
- [ ] No credentials stored on merchant's local machine
- [ ] Auto-lock works (redirect to unlock after timeout)
- [ ] Agent log doesn't expose secrets
- [ ] No source code on EC2 (only minified bundles + compiled binaries)
- [ ] `grep -r "function " ~/enclave-wallet/agent.js` returns mangled names only

### Feature parity checklist (TUI → Web)
- [ ] Setup: generate seed, enter password, connect server
- [ ] Unlock: password with lockout
- [ ] Dashboard: status, metrics, gas wallet, activity feed
- [ ] Tasks: list, filter, detail, dismiss, resume
- [ ] Settings: connection, WhiteBIT, Coinmania, auto-lock
- [ ] Security: 2FA enable/disable, transfer policy, cosign approvals, reset vault
- [ ] Cosign flow: approval created → approve in RIFT dashboard → apply with TOTP
- [ ] Reset flow: full wipe → redirect to setup
- [ ] Auto-update: check + update from browser

### Performance checklist
- [ ] SPA loads in < 2 seconds
- [ ] API responses < 500ms
- [ ] Polling doesn't cause memory leaks
- [ ] Caddy handles HTTPS termination without latency

---

## File Structure (Final)

```
enclave-wallet/
├── agent/              # Fastify API server (unchanged, stays on localhost:3100)
├── enclave/            # Rust Nitro enclave (unchanged)
├── web/                # NEW: React SPA
│   ├── src/
│   │   ├── api/        # API client
│   │   ├── components/ # UI components (Button, Card, Input, etc.)
│   │   ├── pages/      # Setup, Unlock, Dashboard, Tasks, Settings, Security
│   │   └── App.tsx     # Router + auth state
│   ├── dist/           # Vite build output (served by Caddy)
│   └── package.json
├── cloudformation.yml  # Updated: Elastic IP, port 443, Caddy
├── install.sh          # Updated: installs Caddy, builds web, creates systemd services
├── Caddyfile.template  # NEW: template for Caddy config
└── tui/                # DEPRECATED: kept for fallback/SSH access
```

---

## Implementation Order

1. **Phase 1** (Infrastructure) — CloudFormation + Caddy + systemd. Unblocks browser access.
2. **Phase 2** (Auth screens) — Setup + Unlock. Merchant can access and configure.
3. **Phase 3** (Dashboard + Tasks) — Core operational view.
4. **Phase 4** (Settings + Security) — Full feature parity with TUI.
5. **Phase 5** (Auto-update) — Self-service updates from browser.
6. **Phase 6** (Cleanup) — Remove TUI dependency, polish build pipeline.
7. **Phase 7** (Verification) — Full security + feature audit.

Each phase is independently deployable and testable.
