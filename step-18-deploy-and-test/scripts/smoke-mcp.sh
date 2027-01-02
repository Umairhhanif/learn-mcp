#!/usr/bin/env bash
# Deployment smoke check: a tokenless MCP request must reach the deployed
# Worker and receive HTTP 401 with an RFC 9728 Bearer challenge. This proves
# the Worker is serving /mcp and its auth layer is configured, without needing
# a user token. Run before the authenticated staging verification.
# Usage: bash scripts/smoke-mcp.sh https://example.workers.dev/mcp
set -euo pipefail

url="${1:-}"
if [ -z "$url" ]; then
  echo "Usage: bash scripts/smoke-mcp.sh <mcp-url>" >&2
  exit 2
fi

headers="$(mktemp)"
trap 'rm -f "$headers"' EXIT

status="$(curl -sS -o /dev/null -D "$headers" -w '%{http_code}' \
  -X POST "$url" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' || true)"

echo "POST $url without a token returned HTTP $status"
if [ "$status" != "401" ]; then
  echo "Expected HTTP 401 from /mcp without a token. Response headers:" >&2
  cat "$headers" >&2
  exit 1
fi
if ! grep -qi '^www-authenticate:.*Bearer' "$headers"; then
  echo "Expected a WWW-Authenticate: Bearer challenge. Response headers:" >&2
  cat "$headers" >&2
  exit 1
fi

echo "Smoke check passed: /mcp issued an RFC 9728 bearer challenge."
