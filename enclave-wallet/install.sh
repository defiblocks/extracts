#!/usr/bin/env bash
# RIFT Enclave Wallet — one-command installer for Amazon Linux 2023 (Nitro EC2)
# Usage: curl -fsSL https://rift.ge/api/agent/install-script | bash -s -- YOUR_API_KEY
#    or: bash install.sh YOUR_API_KEY

set -euo pipefail

RIFT_API_URL="${RIFT_API_URL:-https://rift.ge}"
API_KEY="${1:-}"
INSTALL_DIR="$HOME/enclave-wallet"

# ── Colors ──────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
info()  { echo -e "${BLUE}[rift]${NC} $*"; }
ok()    { echo -e "${GREEN}[rift]${NC} $*"; }
warn()  { echo -e "${YELLOW}[rift]${NC} $*"; }
fail()  { echo -e "${RED}[rift]${NC} $*"; rm -f /tmp/.rift-mfa-needed-* /tmp/.rift-mfa-code-* 2>/dev/null; rm -rf "${INSTALL_DIR}.staging."* 2>/dev/null; exit 1; }

# ── Pre-flight ──────────────────────────────────────────────────────
echo ""
echo -e "${BLUE}╔══════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║     RIFT Enclave Wallet Installer (Production)       ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════════════════╝${NC}"
echo ""

if [[ -z "$API_KEY" ]]; then
  echo -e "  Get your API key from the RIFT dashboard:"
  echo -e "  ${YELLOW}Dashboard → Settings → Agent → Create API Key${NC}"
  echo ""
  read -rp "  Enter your RIFT Agent API key: " API_KEY
  echo ""
  [[ -z "$API_KEY" ]] && fail "API key is required"
fi

info "Verifying API key..."
HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $API_KEY" \
  "$RIFT_API_URL/api/agent/status")

if [[ "$HTTP_CODE" != "200" ]]; then
  fail "Invalid API key (HTTP $HTTP_CODE). Check your key and try again."
fi
ok "API key verified"

# ── System dependencies ─────────────────────────────────────────────
info "Checking system dependencies..."

# Node.js 20
if ! command -v node &>/dev/null; then
  info "Installing Node.js..."
  sudo dnf install -y nodejs20 > /dev/null 2>&1
  ok "Node.js $(node -v) installed"
else
  ok "Node.js $(node -v) already installed"
fi

# Python 3.11
if ! command -v python3.11 &>/dev/null; then
  info "Installing Python 3.11..."
  sudo dnf install -y python3.11 python3.11-pip > /dev/null 2>&1
  ok "Python 3.11 installed"
else
  ok "Python 3.11 already installed"
fi

# Docker
if ! command -v docker &>/dev/null; then
  info "Installing Docker..."
  sudo dnf install -y docker > /dev/null 2>&1
  sudo systemctl enable --now docker > /dev/null 2>&1
  sudo usermod -aG docker "$USER" 2>/dev/null || true
  ok "Docker installed"
else
  ok "Docker already installed"
fi

# Nitro Enclaves CLI
if ! command -v nitro-cli &>/dev/null; then
  info "Installing Nitro Enclaves CLI..."
  sudo dnf install -y aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel > /dev/null 2>&1
  sudo usermod -aG ne "$USER" 2>/dev/null || true
  sudo mkdir -p /var/log/nitro_enclaves
  ok "Nitro Enclaves CLI installed"
else
  ok "Nitro Enclaves CLI already installed"
fi

# Journal read access (harmless extra). The on-demand admin log-fetch reads the
# agent's own rotating log at ~/.rift-agent/logs/agent.log — no journal needed —
# but keep group membership for ad-hoc `journalctl` use. Safe no-op if present.
sudo usermod -aG systemd-journal "$USER" 2>/dev/null || true

# Configure Nitro allocator (2 CPUs, 512MB for enclave)
if [[ -f /etc/nitro_enclaves/allocator.yaml ]]; then
  sudo sed -i 's/^memory_mib:.*/memory_mib: 512/' /etc/nitro_enclaves/allocator.yaml
  sudo systemctl enable --now nitro-enclaves-allocator > /dev/null 2>&1 || true
  sudo systemctl restart nitro-enclaves-allocator > /dev/null 2>&1 || true
  ok "Nitro allocator configured (512MB)"
else
  warn "Nitro allocator config not found — is this a Nitro-enabled instance?"
fi

# Ensure docker group is active (may need re-login)
if ! docker info &>/dev/null 2>&1; then
  warn "Docker requires group refresh. Running with sudo for this session."
  DOCKER_CMD="sudo docker"
else
  DOCKER_CMD="docker"
fi

# ── Check AWS CLI & KMS access ───────────────────────────────────────
info "Checking AWS credentials..."
if ! aws sts get-caller-identity &>/dev/null 2>&1; then
  fail "AWS CLI not configured. Attach an IAM role to this EC2 instance with KMS permissions.\n  See: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/iam-roles-for-amazon-ec2.html"
fi
# IMDSv2 requires a token
IMDS_TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60" 2>/dev/null || echo "")
AWS_REGION=$(curl -s -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" http://169.254.169.254/latest/meta-data/placement/region 2>/dev/null || echo "us-east-1")
ok "AWS access verified (region: $AWS_REGION)"

# ── Download enclave wallet ─────────────────────────────────────────
info "Downloading latest enclave wallet..."

TARBALL="/tmp/enclave-wallet-$$.tar.gz"
HTTP_CODE=$(curl -s -o "$TARBALL" -w "%{http_code}" \
  -H "Authorization: Bearer $API_KEY" \
  "$RIFT_API_URL/api/agent/download")

if [[ "$HTTP_CODE" != "200" ]]; then
  rm -f "$TARBALL"
  fail "Download failed (HTTP $HTTP_CODE). Try again later."
fi

# Download SHA-256 checksum from the same release
CHECKSUM_FILE="/tmp/enclave-wallet-$$.sha256"
CHECKSUM_HTTP=$(curl -s -o "$CHECKSUM_FILE" -w "%{http_code}" \
  -H "Authorization: Bearer $API_KEY" \
  "$RIFT_API_URL/api/agent/download?checksum=1")

if [[ "$CHECKSUM_HTTP" == "200" ]] && [[ -s "$CHECKSUM_FILE" ]]; then
  # Verify SHA-256 checksum against the downloaded tarball
  EXPECTED_HASH=$(awk '{print $1}' "$CHECKSUM_FILE")
  ACTUAL_HASH=$(sha256sum "$TARBALL" | awk '{print $1}')
  rm -f "$CHECKSUM_FILE"
  if [[ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]]; then
    rm -f "$TARBALL"
    fail "SHA-256 checksum mismatch — download may be corrupted or tampered with.\n  Expected: $EXPECTED_HASH\n  Got:      $ACTUAL_HASH"
  fi
  ok "Downloaded release (SHA-256 verified)"
else
  rm -f "$CHECKSUM_FILE"
  # Checksum not available (older release) — fall back to format validation
  if ! gzip -t "$TARBALL" 2>/dev/null; then
    rm -f "$TARBALL"
    fail "Downloaded file is not a valid gzip archive — possible corruption or MITM."
  fi
  if ! tar tzf "$TARBALL" 2>/dev/null | grep -q "agent.js"; then
    rm -f "$TARBALL"
    fail "Downloaded archive does not contain agent.js — invalid release."
  fi
  warn "Downloaded release (checksum not available — format validated only)"
fi

# ── Install to staging directory (swap to final AFTER MFA succeeds) ──
# This prevents bricking the system if MFA fails — old code stays intact.
STAGING_DIR="${INSTALL_DIR}.staging.$$"
info "Extracting to staging directory..."

rm -rf "$STAGING_DIR"
mkdir -p "$STAGING_DIR"
tar xzf "$TARBALL" --strip-components=1 -C "$STAGING_DIR"
rm -f "$TARBALL"

# Install Node.js runtime dependencies (pre-built release — node_modules at root level alongside agent.js)
cd "$STAGING_DIR"
if [[ -f "package-lock.json" ]]; then
  npm ci --production > /dev/null 2>&1
else
  npm install --production > /dev/null 2>&1
fi
ok "Agent dependencies installed"

# Web UI is pre-built (web/dist/ already in tarball) — no build step needed
if [[ -d "$STAGING_DIR/web/dist" ]]; then
  ok "Web UI ready (pre-built)"
else
  warn "Web UI dist not found — placeholder will be served"
fi

# Ensure enclave scripts are executable (may lose permissions from tarball extraction)
chmod +x "$STAGING_DIR/start-enclave.sh" "$STAGING_DIR/stop-enclave.sh" 2>/dev/null || true

# ── Load Enclave Image + Build EIF ──────────────────────────────────
IMAGE_TAR="$STAGING_DIR/rift-enclave-image.tar.gz"

if [[ -f "$IMAGE_TAR" ]]; then
  # Pre-built Docker image from CI — load it (no Rust compilation needed)
  info "Loading pre-built enclave image..."
  gzip -dc "$IMAGE_TAR" | $DOCKER_CMD load 2>&1 | tail -3
  ok "Enclave image loaded (pre-built in CI)"
else
  # Fallback: build from source (legacy releases that still ship source)
  info "Building enclave image from source (this takes 2-5 minutes)..."
  if [[ ! -d "$STAGING_DIR/enclave" ]]; then
    fail "No pre-built image and no source code found. Use a release >= v2.2.57."
  fi
  cd "$STAGING_DIR/enclave"
  $DOCKER_CMD build -f Dockerfile.enclave -t rift-enclave:latest . 2>&1 | tail -5
fi

# Build EIF from Docker image and capture PCR0
info "Building EIF from Docker image..."
mkdir -p "$STAGING_DIR/enclave"
EIF_OUTPUT=$(nitro-cli build-enclave \
  --docker-uri rift-enclave:latest \
  --output-file "$STAGING_DIR/enclave/rift-enclave.eif" 2>&1)

echo "$EIF_OUTPUT"

# Extract PCR0 from nitro-cli output
PCR0=$(echo "$EIF_OUTPUT" | grep -o '"PCR0": "[^"]*"' | head -1 | cut -d'"' -f4)

if [[ -z "$PCR0" ]]; then
  fail "Failed to extract PCR0 from EIF build output"
fi
ok "Enclave image built (PCR0: ${PCR0:0:16}...)"

# Update PCR0 in enclave.env (preserve other values like MFA credentials)
if [[ -f "$HOME/.rift-agent/enclave.env" ]]; then
  # Replace existing PCR0 line or add it
  if grep -q "RIFT_ENCLAVE_PCR0=" "$HOME/.rift-agent/enclave.env"; then
    sed -i "s|^RIFT_ENCLAVE_PCR0=.*|RIFT_ENCLAVE_PCR0=$PCR0|" "$HOME/.rift-agent/enclave.env"
  else
    echo "RIFT_ENCLAVE_PCR0=$PCR0" >> "$HOME/.rift-agent/enclave.env"
  fi
else
  echo "RIFT_ENCLAVE_PCR0=$PCR0" > "$HOME/.rift-agent/enclave.env"
fi
ok "Updated enclave.env with new PCR0"

# ── KMS Key Setup ────────────────────────────────────────────────────
# The KMS key is a CloudFormation resource — its ARN is passed in via the
# KMS_KEY_ARN env var (set by UserData). install.sh never creates KMS keys;
# that dependency has been moved into cloudformation.yml so stack delete
# cleans the key up automatically (7-day pending deletion).
CONFIG_DIR="$HOME/.rift-agent"
CONFIG_FILE="$CONFIG_DIR/config.json"
mkdir -p "$CONFIG_DIR"

# Read existing KMS ARN from config (for PCR0-change updates after first install)
EXISTING_KMS_ARN=""
if [[ -f "$CONFIG_FILE" ]]; then
  EXISTING_KMS_ARN=$(python3.11 -c "
import json
with open('$CONFIG_FILE') as f:
    c = json.load(f)
print(c.get('kmsKeyArn', ''))
" 2>/dev/null || echo "")
fi

# Resolve KMS key ARN: CloudFormation env var takes precedence (first install),
# otherwise reuse whatever was saved in config.json (subsequent runs / updates).
if [[ -n "${KMS_KEY_ARN:-}" ]]; then
  info "Using CloudFormation-managed KMS key: ${KMS_KEY_ARN}"
  # If config has a stale ARN from an older install, surface the mismatch loudly.
  if [[ -n "$EXISTING_KMS_ARN" && "$EXISTING_KMS_ARN" != "$KMS_KEY_ARN" ]]; then
    warn "config.json has different KMS ARN (${EXISTING_KMS_ARN}) — CFN key wins"
  fi
elif [[ -n "$EXISTING_KMS_ARN" ]]; then
  KMS_KEY_ARN="$EXISTING_KMS_ARN"
  info "Using existing KMS key from config: ${KMS_KEY_ARN}"
else
  fail "No KMS key available.\n  CloudFormation must pass KMS_KEY_ARN, or config.json must contain kmsKeyArn.\n  If this is a standalone run, deploy via cloudformation.yml first."
fi

KMS_KEY_ID=$(echo "$KMS_KEY_ARN" | grep -o '[^/]*$')

# Decide whether PCR0 changed (triggers MFA-gated policy update vs. no-op).
OLD_PCR0=""
if [[ -f "$CONFIG_FILE" ]]; then
  OLD_PCR0=$(python3.11 -c "import json; print(json.load(open('$CONFIG_FILE')).get('pcr0',''))" 2>/dev/null || echo "")
fi

if [[ -n "$OLD_PCR0" && "$OLD_PCR0" == "$PCR0" ]]; then
  ok "PCR0 unchanged — no KMS policy update needed"
  KMS_POLICY_UPDATED=true
else
  if [[ -n "$OLD_PCR0" ]]; then
    warn "PCR0 changed: ${OLD_PCR0:0:16}... → ${PCR0:0:16}..."
    info "KMS policy update required (MFA protected)"
  else
    info "First-time setup: installing PCR0-gated policy on CFN-managed KMS key"
  fi

  # Read MFA config from enclave.env. On first install this file contains only
  # RIFT_ENCLAVE_PCR0= (UserData writes the MFA keys later), so every grep here
  # can miss → `|| true` keeps `set -euo pipefail` from killing the script on
  # no-match. Without this, first-install dies silently right after the
  # "First-time setup" info line and before PutKeyPolicy ever runs.
  MFA_ROLE_ARN=""
  MFA_SERIAL=""
  MFA_ACCESS_KEY_ID=""
  MFA_SECRET_ACCESS_KEY=""
  if [[ -f "$HOME/.rift-agent/enclave.env" ]]; then
    MFA_ROLE_ARN=$(grep RIFT_KMS_UPDATE_ROLE_ARN "$HOME/.rift-agent/enclave.env" 2>/dev/null | cut -d= -f2 || true)
    MFA_SERIAL=$(grep RIFT_MFA_SERIAL "$HOME/.rift-agent/enclave.env" 2>/dev/null | cut -d= -f2 || true)
    MFA_ACCESS_KEY_ID=$(grep RIFT_MFA_ACCESS_KEY_ID "$HOME/.rift-agent/enclave.env" 2>/dev/null | cut -d= -f2 || true)
    MFA_SECRET_ACCESS_KEY=$(grep RIFT_MFA_SECRET_ACCESS_KEY "$HOME/.rift-agent/enclave.env" 2>/dev/null | cut -d= -f2 || true)
  fi

  if [[ -n "$MFA_ROLE_ARN" && -n "$MFA_SERIAL" && -n "$MFA_ACCESS_KEY_ID" && -n "$MFA_SECRET_ACCESS_KEY" ]]; then
    # MFA flow: get code from env, signal file, or interactive prompt
    MFA_CODE="${RIFT_MFA_CODE:-}"
    MFA_VERIFIED=false

    if [[ -z "$MFA_CODE" ]]; then
      # Signal files scoped to update job ID (prevents cross-wiring between concurrent updates)
      UPDATE_JOB_ID="${RIFT_UPDATE_JOB_ID:-local}"
      MFA_SIGNAL_FILE="/tmp/.rift-mfa-needed-${UPDATE_JOB_ID}"
      MFA_CODE_FILE="/tmp/.rift-mfa-code-${UPDATE_JOB_ID}"
      trap 'rm -f "$MFA_SIGNAL_FILE" "$MFA_CODE_FILE" 2>/dev/null' EXIT INT TERM
      rm -f "$MFA_CODE_FILE"
      echo "$PCR0" > "$MFA_SIGNAL_FILE"
      chmod 600 "$MFA_SIGNAL_FILE"

      if [[ -t 0 ]]; then
        # Interactive terminal — prompt directly
        echo ""
        echo -e "  ${YELLOW}AWS MFA code required to update KMS policy.${NC}"
        echo -e "  This protects your seed from unauthorized enclave changes."
        echo ""
        read -rp "  Enter AWS MFA code (6 digits): " MFA_CODE
        echo ""
        rm -f "$MFA_SIGNAL_FILE"
      else
        # Non-interactive (web UI update) — wait for agent to relay MFA code, with retry on wrong code
        MFA_ATTEMPTS=0
        MFA_MAX_ATTEMPTS=3
        MFA_VERIFIED=false

        while [[ $MFA_ATTEMPTS -lt $MFA_MAX_ATTEMPTS ]]; do
          MFA_CODE=""
          rm -f "$MFA_CODE_FILE"
          echo "$PCR0" > "$MFA_SIGNAL_FILE"
          chmod 600 "$MFA_SIGNAL_FILE"
          info "Waiting for MFA code from web UI (attempt $((MFA_ATTEMPTS+1))/$MFA_MAX_ATTEMPTS, job: ${UPDATE_JOB_ID})..."

          MFA_WAIT=0
          MFA_TIMEOUT=300  # 5 minutes per attempt
          while [[ $MFA_WAIT -lt $MFA_TIMEOUT ]]; do
            if [[ -f "$MFA_CODE_FILE" ]]; then
              MFA_CODE=$(cat "$MFA_CODE_FILE")
              rm -f "$MFA_CODE_FILE" "$MFA_SIGNAL_FILE"
              info "MFA code received from web UI"
              break
            fi
            sleep 2
            MFA_WAIT=$((MFA_WAIT + 2))
          done

          if [[ -z "$MFA_CODE" || ${#MFA_CODE} -lt 6 ]]; then
            rm -f "$MFA_SIGNAL_FILE"
            fail "MFA code not received within ${MFA_TIMEOUT}s. KMS policy NOT updated."
          fi

          # Try STS AssumeRole with this code
          STS_OUTPUT=$(AWS_ACCESS_KEY_ID="$MFA_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$MFA_SECRET_ACCESS_KEY" aws sts assume-role \
            --role-arn "$MFA_ROLE_ARN" \
            --role-session-name "rift-enclave-update" \
            --serial-number "$MFA_SERIAL" \
            --token-code "$MFA_CODE" \
            --duration-seconds 3600 \
            --region "$AWS_REGION" 2>&1) || true

          if echo "$STS_OUTPUT" | grep -q "Credentials"; then
            export AWS_ACCESS_KEY_ID=$(echo "$STS_OUTPUT" | python3.11 -c "import sys,json; print(json.load(sys.stdin)['Credentials']['AccessKeyId'])")
            export AWS_SECRET_ACCESS_KEY=$(echo "$STS_OUTPUT" | python3.11 -c "import sys,json; print(json.load(sys.stdin)['Credentials']['SecretAccessKey'])")
            export AWS_SESSION_TOKEN=$(echo "$STS_OUTPUT" | python3.11 -c "import sys,json; print(json.load(sys.stdin)['Credentials']['SessionToken'])")
            ok "MFA verified — temporary credentials obtained"
            info "Updating KMS key policy with new PCR0..."
            MFA_VERIFIED=true
            break
          else
            MFA_ATTEMPTS=$((MFA_ATTEMPTS + 1))
            warn "MFA verification failed (attempt $MFA_ATTEMPTS/$MFA_MAX_ATTEMPTS): $(echo "$STS_OUTPUT" | tail -1)"
            warn "If the code was correct, AWS likely rejected it for being reused too soon — wait for a FRESH 30s code before resubmitting."
            if [[ $MFA_ATTEMPTS -ge $MFA_MAX_ATTEMPTS ]]; then
              rm -f "$MFA_SIGNAL_FILE"
              fail "MFA verification failed after $MFA_MAX_ATTEMPTS attempts. KMS policy NOT updated."
            fi
            # Signal back that MFA is needed again (re-create signal file for next attempt)
          fi
        done

        rm -f "$MFA_SIGNAL_FILE"
        if [[ "$MFA_VERIFIED" != "true" ]]; then
          fail "MFA verification failed. KMS policy NOT updated."
        fi
      fi
    else
      info "Using MFA code from environment"
    fi

    # Interactive / env path — MFA_CODE is set but not yet verified via STS
    if [[ "$MFA_VERIFIED" != "true" ]]; then
      if [[ -z "$MFA_CODE" || ${#MFA_CODE} -lt 6 ]]; then
        fail "MFA code is required (got '${MFA_CODE:-}'). KMS policy NOT updated."
      fi

      # Single attempt — code already provided (interactive prompt or env var)
      STS_OUTPUT=$(AWS_ACCESS_KEY_ID="$MFA_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$MFA_SECRET_ACCESS_KEY" aws sts assume-role \
        --role-arn "$MFA_ROLE_ARN" \
        --role-session-name "rift-enclave-update" \
        --serial-number "$MFA_SERIAL" \
        --token-code "$MFA_CODE" \
        --duration-seconds 3600 \
        --region "$AWS_REGION" 2>&1) || true

      if echo "$STS_OUTPUT" | grep -q "Credentials"; then
        export AWS_ACCESS_KEY_ID=$(echo "$STS_OUTPUT" | python3.11 -c "import sys,json; print(json.load(sys.stdin)['Credentials']['AccessKeyId'])")
        export AWS_SECRET_ACCESS_KEY=$(echo "$STS_OUTPUT" | python3.11 -c "import sys,json; print(json.load(sys.stdin)['Credentials']['SecretAccessKey'])")
        export AWS_SESSION_TOKEN=$(echo "$STS_OUTPUT" | python3.11 -c "import sys,json; print(json.load(sys.stdin)['Credentials']['SessionToken'])")
        ok "MFA verified — temporary credentials obtained"
      else
        fail "MFA verification failed. KMS policy NOT updated.\n  Error: $STS_OUTPUT"
      fi
    fi
  else
    # No MFA config yet (first-time install before enclave.env exists).
    # EC2 role still has PutKeyPolicy via the setup managed policy — it gets
    # detached after install completes, so this path cannot be re-taken later.
    info "Updating KMS key policy with new PCR0 (no MFA config — using setup-policy permissions)..."
  fi
fi

# Get AWS account ID for the key policy
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text 2>/dev/null)
if [[ -z "$AWS_ACCOUNT_ID" ]]; then
  fail "Failed to get AWS account ID. Check IAM permissions (sts:GetCallerIdentity)."
fi

# Set key policy: only the enclave (matching PCR0) can decrypt
KMS_POLICY=$(cat << POLICYEOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowKeyManagement",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::${AWS_ACCOUNT_ID}:root" },
      "Action": [
        "kms:CreateAlias",
        "kms:CreateGrant",
        "kms:DeleteAlias",
        "kms:DescribeKey",
        "kms:EnableKey",
        "kms:EnableKeyRotation",
        "kms:GenerateDataKey",
        "kms:GetKeyPolicy",
        "kms:GetKeyRotationStatus",
        "kms:PutKeyPolicy",
        "kms:ListAliases",
        "kms:ListGrants",
        "kms:ListKeyPolicies",
        "kms:RevokeGrant",
        "kms:ScheduleKeyDeletion",
        "kms:CancelKeyDeletion",
        "kms:TagResource",
        "kms:UntagResource",
        "kms:UpdateAlias"
      ],
      "Resource": "*"
    },
    {
      "Sid": "AllowDecryptFromEnclaveOnly",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::${AWS_ACCOUNT_ID}:root" },
      "Action": "kms:Decrypt",
      "Resource": "*",
      "Condition": {
        "StringEqualsIgnoreCase": {
          "kms:RecipientAttestation:PCR0": "${PCR0}"
        }
      }
    }
  ]
}
POLICYEOF
)

# Apply KMS policy (skip if PCR0 unchanged and policy already set)
if [[ "${KMS_POLICY_UPDATED:-}" != "true" ]]; then
  # Write policy to temp file (avoids SSM terminal mangling long inline JSON)
  KMS_POLICY_FILE=$(mktemp /tmp/kms-policy-XXXXXX.json)
  echo "$KMS_POLICY" > "$KMS_POLICY_FILE"

  KMS_PUT_OUTPUT=$(aws kms put-key-policy \
    --region "$AWS_REGION" \
    --key-id "$KMS_KEY_ID" \
    --policy-name default \
    --policy "file://$KMS_POLICY_FILE" 2>&1) || true

  rm -f "$KMS_POLICY_FILE"

  if echo "$KMS_PUT_OUTPUT" | grep -qi "error\|exception\|denied"; then
    # Clear temporary MFA credentials
    unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN 2>/dev/null || true
    fail "KMS policy update failed:\n  $KMS_PUT_OUTPUT"
  fi

  # Clear temporary MFA credentials (if any)
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN 2>/dev/null || true

  ok "KMS key policy set — only this enclave can decrypt"
fi

# ── Swap staging → final installation ─────────────────────────────────
# KMS policy is updated (or unchanged) — safe to replace old code now.
# If MFA failed above, `fail` already exited and old code is still intact.
if [[ -d "$STAGING_DIR" ]]; then
  info "Activating new version..."
  rm -rf "$INSTALL_DIR"
  mv "$STAGING_DIR" "$INSTALL_DIR"
  ok "Installation activated"
fi

# ── Write config ──────────────────────────────────────────────────────
if [[ ! -f "$CONFIG_FILE" ]]; then
  cat > "$CONFIG_FILE" << JSONEOF
{
  "version": 1,
  "apiUrl": "$RIFT_API_URL",
  "apiKey": "$API_KEY",
  "kmsKeyArn": "$KMS_KEY_ARN",
  "awsRegion": "$AWS_REGION",
  "pcr0": "$PCR0",
  "rpcUrls": { "ETHEREUM": "", "POLYGON": "", "TRON": "" },
  "autoLockMinutes": 15,
  "conversionEnabled": {},
  "requireTwoFactorForProviderChanges": true,
  "logs": [],
  "activityHistory": [],
  "sensitive": null
}
JSONEOF
  ok "Config written to $CONFIG_FILE"
else
  # Update KMS ARN and region in existing config (never overwrite with empty values)
  python3.11 -c "
import json
with open('$CONFIG_FILE', 'r') as f:
    c = json.load(f)
kms = '$KMS_KEY_ARN'
if kms:
    c['kmsKeyArn'] = kms
c['awsRegion'] = '$AWS_REGION'
c['pcr0'] = '$PCR0'
if not c.get('apiKey'):
    c['apiKey'] = '$API_KEY'
with open('$CONFIG_FILE', 'w') as f:
    json.dump(c, f, indent=2)
" 2>/dev/null
  ok "Config updated with KMS key"
fi

# ── Create launcher script ──────────────────────────────────────────
cat > "$HOME/start-wallet.sh" << 'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="$HOME/enclave-wallet"
EIF_PATH="$INSTALL_DIR/enclave/rift-enclave.eif"
CONFIG_FILE="$HOME/.rift-agent/config.json"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'

# ── Check for updates ──
check_update() {
  local api_url api_key current_version latest_version
  api_url=$(python3.11 -c "import json; print(json.load(open('$CONFIG_FILE')).get('apiUrl',''))" 2>/dev/null || echo "")
  api_key=$(python3.11 -c "import json; print(json.load(open('$CONFIG_FILE')).get('apiKey',''))" 2>/dev/null || echo "")

  if [[ -z "$api_url" || -z "$api_key" ]]; then
    return 0  # No config yet, skip update check
  fi

  # Read installed version from package.json
  current_version=""
  if [[ -f "$INSTALL_DIR/agent/package.json" ]]; then
    current_version=$(python3.11 -c "import json; print(json.load(open('$INSTALL_DIR/agent/package.json')).get('version',''))" 2>/dev/null || echo "")
  fi

  # Check latest version from server
  latest_version=$(curl -s --max-time 5 \
    -H "Authorization: Bearer $api_key" \
    "$api_url/api/agent/status" 2>/dev/null | \
    python3.11 -c "import json,sys; v=json.load(sys.stdin).get('latestAgentVersion'); print(v if v else '')" 2>/dev/null || echo "")

  if [[ -n "$latest_version" && "$latest_version" != "None" && -n "$current_version" && "$latest_version" != "$current_version" ]]; then
    echo -e "${YELLOW}[rift]${NC} Update available: ${current_version} → ${latest_version}"
    read -rp "  Update now? (y/n): " update_choice
    if [[ "$update_choice" == "y" || "$update_choice" == "Y" ]]; then
      echo -e "${BLUE}[rift]${NC} Updating..."
      curl -fsSL "$api_url/api/agent/install-script" | bash -s -- "$api_key"
      echo -e "${GREEN}[rift]${NC} Update complete. Restarting..."
      exec "$HOME/start-wallet.sh"
    fi
  elif [[ -n "$current_version" ]]; then
    echo -e "${GREEN}[rift]${NC} Wallet v${current_version} (up to date)"
  fi
}

echo -e "${BLUE}[rift]${NC} Checking for updates..."
check_update

# ── Stop any existing enclave ──
EXISTING_EID=$(nitro-cli describe-enclaves 2>/dev/null | grep -o '"EnclaveID": "[^"]*"' | head -1 | cut -d'"' -f4 || echo "")

if [[ -n "$EXISTING_EID" ]]; then
  echo -e "${YELLOW}[rift]${NC} Stopping existing enclave..."
  nitro-cli terminate-enclave --enclave-id "$EXISTING_EID" 2>/dev/null || true
  sleep 1
fi

# ── Start enclave ──
if [[ ! -f "$EIF_PATH" ]]; then
  echo -e "${RED}[rift]${NC} EIF not found at $EIF_PATH. Run the installer first."
  exit 1
fi

echo -e "${BLUE}[rift]${NC} Starting Nitro Enclave..."
ENCLAVE_OUTPUT=$(nitro-cli run-enclave \
  --eif-path "$EIF_PATH" \
  --cpu-count 2 \
  --memory 512 2>&1)

echo "$ENCLAVE_OUTPUT"

ENCLAVE_CID=$(echo "$ENCLAVE_OUTPUT" | grep -o '"EnclaveCID": [0-9]*' | head -1 | grep -o '[0-9]*$')

if [[ -z "$ENCLAVE_CID" ]]; then
  echo -e "${RED}[rift]${NC} Failed to start enclave"
  exit 1
fi

echo -e "${GREEN}[rift]${NC} Enclave running (CID: $ENCLAVE_CID)"

# ── Start TCP-to-vsock proxy (agent connects via TCP, forwarded to enclave vsock) ──
# Kill any existing proxy
pkill -f "tcp2vsock" 2>/dev/null || true
sleep 0.5

echo -e "${BLUE}[rift]${NC} Starting TCP→vsock proxy..."

# Write a tiny Python proxy: TCP 127.0.0.1:5005 → vsock CID:5005
cat > /tmp/tcp2vsock.py << 'PROXYEOF'
"""TCP-to-vsock proxy: listens on TCP 127.0.0.1:5005, forwards to enclave vsock."""
import socket, sys, threading, struct

VSOCK_PORT = 5005
TCP_PORT = 5005
AF_VSOCK = 40

def proxy(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except Exception:
        pass
    finally:
        try: src.close()
        except: pass
        try: dst.close()
        except: pass

def main():
    cid = int(sys.argv[1])
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(('127.0.0.1', TCP_PORT))
    srv.listen(8)
    print(f"[proxy] TCP 127.0.0.1:{TCP_PORT} → vsock {cid}:{VSOCK_PORT}", flush=True)
    while True:
        tcp_conn, _ = srv.accept()
        # Set timeouts to detect dead connections (prevents proxy threads hanging forever)
        tcp_conn.settimeout(30)  # 30s — matches enclave's socket timeout
        # Connect to enclave via vsock
        vsock_conn = socket.socket(AF_VSOCK, socket.SOCK_STREAM)
        try:
            vsock_conn.connect((cid, VSOCK_PORT))
            vsock_conn.settimeout(30)  # 30s — matches enclave's socket timeout
        except Exception as e:
            print(f"[proxy] vsock connect failed: {e}", flush=True)
            tcp_conn.close()
            continue
        threading.Thread(target=proxy, args=(tcp_conn, vsock_conn), daemon=True).start()
        threading.Thread(target=proxy, args=(vsock_conn, tcp_conn), daemon=True).start()

if __name__ == '__main__':
    main()
PROXYEOF

python3.11 /tmp/tcp2vsock.py "$ENCLAVE_CID" &
PROXY_PID=$!
sleep 1

if ! kill -0 "$PROXY_PID" 2>/dev/null; then
  echo -e "${RED}[rift]${NC} TCP→vsock proxy failed to start"
  exit 1
fi
echo -e "${GREEN}[rift]${NC} TCP→vsock proxy running (PID: $PROXY_PID)"

# ── Cleanup on exit ──
cleanup() {
  echo ""
  echo ""
  echo -e "${YELLOW}[rift]${NC} Shutting down..."
  kill "$PROXY_PID" 2>/dev/null || true
  CLEANUP_EID=$(nitro-cli describe-enclaves 2>/dev/null | grep -o '"EnclaveID": "[^"]*"' | head -1 | cut -d'"' -f4 || echo "")
  if [[ -n "$CLEANUP_EID" ]]; then
    nitro-cli terminate-enclave --enclave-id "$CLEANUP_EID" 2>/dev/null || true
  fi
  rm -f /tmp/tcp2vsock.py
  echo -e "${GREEN}[rift]${NC} Enclave stopped"
}
trap cleanup EXIT INT TERM

# ── Launch TUI (agent starts automatically inside) ──
export RIFT_AGENT_PORT="${RIFT_AGENT_PORT:-3100}"
export RIFT_ENCLAVE_MODE=1
# Read PCR0 from config (saved during install)
export RIFT_ENCLAVE_PCR0=$(python3.11 -c "import json; print(json.load(open('$HOME/.rift-agent/config.json')).get('pcr0',''))" 2>/dev/null || echo "")
if [[ -z "$RIFT_ENCLAVE_PCR0" ]]; then
  echo -e "${RED}[rift]${NC} PCR0 not found in config. Re-run the installer."
  exit 1
fi
# Production mode: agent connects to real Nitro Enclave via vsock
cd "$INSTALL_DIR/tui"
python3.11 -m wallet_tui
LAUNCHER
chmod +x "$HOME/start-wallet.sh"

# ── Caddy cache headers + reload ────────────────────────────────────
if command -v caddy &>/dev/null && [[ -f /etc/caddy/Caddyfile ]]; then
  # Extract domain from existing Caddyfile (first word on first non-empty line)
  CADDY_DOMAIN=$(grep -m1 '{' /etc/caddy/Caddyfile | awk '{print $1}' || echo "")
  if [[ -n "$CADDY_DOMAIN" && "$CADDY_DOMAIN" != "{" ]]; then
    # Rewrite Caddyfile with correct cache headers for index.html
    sudo tee /etc/caddy/Caddyfile > /dev/null << CADDYEOF
${CADDY_DOMAIN} {
  handle /api/* {
    uri strip_prefix /api
    reverse_proxy localhost:3100 {
      header_up X-Real-IP {remote_host}
    }
  }
  handle {
    root * ${INSTALL_DIR}/web/dist
    @html {
      path /index.html /
    }
    header @html Cache-Control "no-cache, must-revalidate"
    try_files {path} /index.html
    file_server
  }
  log {
    output file /var/log/caddy/access.log
  }
}
CADDYEOF
    sudo systemctl reload caddy 2>/dev/null || sudo systemctl restart caddy 2>/dev/null || true
    ok "Caddy updated (${CADDY_DOMAIN}, no-cache on index.html)"
  else
    sudo systemctl reload caddy 2>/dev/null || true
    ok "Caddy reloaded"
  fi
elif command -v caddy &>/dev/null; then
  warn "Caddy installed but no Caddyfile found — configure manually"
fi

# ── Done ────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║     Installation complete!                           ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  ${GREEN}Enclave image:${NC}  Built and ready"
echo -e "  ${GREEN}KMS key:${NC}        $KMS_KEY_ARN"
echo -e "  ${GREEN}PCR0:${NC}           ${PCR0:0:32}..."
echo -e "  ${GREEN}Config:${NC}         ~/.rift-agent/config.json"
echo ""
echo -e "  Start the wallet:  ${YELLOW}~/start-wallet.sh${NC}"
echo ""
echo -e "  The launcher will:"
echo -e "    1. Start the Nitro Enclave"
echo -e "    2. Start the vsock proxy"
echo -e "    3. Launch the agent + TUI"
echo -e "    4. Clean up everything on exit"
echo ""
