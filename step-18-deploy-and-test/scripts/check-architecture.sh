#!/usr/bin/env bash
# Architecture boundary check for step 17 (see ARCHITECTURE.md).
#
# Fails (non-zero) when a required folder is missing, when a search fails,
# or when a pattern appears outside the files a rule allows.
#
# What this check cannot catch: dynamic imports with a computed target, strings
# assembled across lines or at run time, indirect violations through a helper
# that is allowed to touch the database, whether an allowed file actually calls
# set_config inside a transaction, whether a secret is logged after being read,
# or violations in test/, widgets/generated/ and scripts/ (review those by hand).

set -uo pipefail

fail() {
  printf 'ARCHITECTURE CHECK FAILED: %s\n' "$1" >&2
  exit 1
}

for dir in src src/db widgets scripts; do
  [ -d "$dir" ] || fail "required folder is missing: $dir"
done

src_files=$(find src -type f \( -name '*.ts' -o -name '*.tsx' \) | sort) || fail "search for src/ files failed"
[ -n "$src_files" ] || fail "no source files found under src/"
widget_files=$(find widgets -type f \( -name '*.ts' -o -name '*.tsx' \) | sort) || fail "search for widgets/ files failed"
[ -n "$widget_files" ] || fail "no widget source files found under widgets/"

TMP=$(mktemp) || fail "could not create temporary file"
trap 'rm -f "$TMP"' EXIT

# grep returns 1 for "no match" (clean) and >1 for a real search error.
# Every match outside the allowed files is printed as "RULE: file:line: text".
check() {
  local rule="$1" pattern="$2" list="$3"
  shift 3
  grep -HnE "$pattern" $list > "$TMP"
  local status=$?
  if [ "$status" -gt 1 ]; then
    fail "search failed for $rule (grep exit $status)"
  fi
  [ "$status" -eq 0 ] || return 0
  local line file candidate allowed
  while IFS= read -r line; do
    file="${line%%:*}"
    allowed=0
    for candidate in "$@"; do
      if [ "$candidate" = "$file" ] || { [ "${candidate: -1}" = "/" ] && [[ "$file" == "$candidate"* ]]; }; then
        allowed=1
        break
      fi
    done
    if [ "$allowed" -eq 0 ]; then
      printf '%s: %s\n' "$rule" "$line"
      violations=$((violations + 1))
    fi
  done < "$TMP"
}

violations=0

r1_tx="set_config\\('app\\.tenant_id'|\\bBEGIN\\b"
r_pg=$'from ["\'](\\./|\\.\\./)*pg["\']|import\\(["\']pg["\']\\)'
r2_helpers=$'export function (tenantKey|tenantObjectName|companyObjectName|tenantEnvelope)|["\']org:["\']'
r2_schema="\\b(orgId|userId): z\\."
r3_secrets="process\\.env\\.(BETTER_AUTH_SECRET|HMAC_SECRET|DATABASE_URL|DATABASE_URL_UNPOOLED)|env\\.HYPERDRIVE\\??\\.connectionString"
r4_widgets=$'from ["\']\\.\\./|from ["\']pg["\']|from ["\']cloudflare:workers["\']'

check "R1 (only tenant-db/tenant-router open transactions or set the tenant)" \
  "$r1_tx" "$src_files" \
  src/db/tenant-db.ts src/db/tenant-router.ts

check "R1/R4 (only src/db/ may import the pg driver)" \
  "$r_pg" "$src_files" \
  src/db/

check "R2 (only tenant.ts defines tenant key/name helpers and the org: prefix)" \
  "$r2_helpers" "$src_files" \
  src/tenant.ts src/event-subscriptions.ts

check "R2 (tool input schemas never accept orgId or userId)" \
  "$r2_schema" "src/index.ts"

check "R3 (secrets are read only in auth, security, pg and scripts)" \
  "$r3_secrets" "$src_files" \
  src/auth.ts src/security.ts src/db/pg.ts scripts/

check "R4 (widgets import only React, MCP Apps and their own local files)" \
  "$r4_widgets" "$widget_files"

if [ "$violations" -gt 0 ]; then
  printf 'ARCHITECTURE CHECK FAILED: %d violation(s) found.\n' "$violations" >&2
  exit 1
fi

printf 'ARCHITECTURE CHECK PASSED: all 4 rules clean.\n'
