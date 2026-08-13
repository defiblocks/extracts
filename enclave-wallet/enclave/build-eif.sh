#!/usr/bin/env bash
# Build the Nitro Enclave Image File (EIF) from the Docker image.
#
# Prerequisites:
#   - Docker installed and running
#   - nitro-cli installed (Amazon Linux 2 / AL2023 with nitro-cli package)
#   - Running on an EC2 instance with Nitro Enclave support (e.g., c5.xlarge)
#
# Usage:
#   ./build-eif.sh
#
# Output:
#   rift-enclave.eif         — Enclave image file
#   PCR values printed to stdout (use for KMS key policy)
#
# The previous `--dev` flag (which built a TCP-listening binary with
# cleartext seed import) has been removed with the Pillar 4 local-signing
# wipe. There is no dev binary anymore; all builds produce the nitro
# vsock-listening EIF.

set -euo pipefail
cd "$(dirname "$0")"

echo "=== Building Docker image ==="
docker build -f Dockerfile.enclave -t rift-enclave:latest .

echo ""
echo "=== Building EIF ==="
nitro-cli build-enclave \
    --docker-uri rift-enclave:latest \
    --output-file rift-enclave.eif

echo ""
echo "=== Done ==="
echo "EIF: rift-enclave.eif"
echo ""
echo "Copy the PCR values above into your KMS key policy."
echo "The PCR0 (code hash) changes whenever the binary changes."
echo ""
echo "To run the enclave:"
echo "  nitro-cli run-enclave --eif-path rift-enclave.eif --cpu-count 2 --memory 512"
echo ""
echo "To connect from the parent instance, start vsock-proxy:"
echo "  vsock-proxy 5005 <enclave-cid> 5005"
