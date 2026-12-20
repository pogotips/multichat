#!/usr/bin/env bash
# Publish the monorepo multichat/ tree to the standalone oss export.
# Overwrite-only: monorepo multichat/ is the source of truth, ~/multichat-oss
# is the publish target. This script never pushes — it stops after commit.
#
# Usage: publish-oss.sh [--yes] [--stage-only] [commit message]
#   --yes         skip the interactive confirm and commit immediately.
#                 Without it, non-interactive stdin (no tty) refuses to
#                 commit (exit 2) BEFORE anything is written to DST.
#   --stage-only  run staging + every gate, then exit — never syncs into
#                 or otherwise touches DST. Exit status reflects the gates
#                 (0 = all clear, 1 = a gate failed).
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(dirname -- "$SCRIPT_DIR")/"
DST="${HOME}/multichat-oss"

source "${SCRIPT_DIR}/oss-forbidden-patterns.sh"

YES=0
STAGE_ONLY=0
args=()
for arg in "$@"; do
  case "$arg" in
    --yes) YES=1 ;;
    --stage-only) STAGE_ONLY=1 ;;
    *) args+=("$arg") ;;
  esac
done

if [ ! -d "$DST/.git" ]; then
  echo "abort: $DST is not a git repo (missing .git)" >&2
  exit 1
fi

if [ -n "$(git -C "$SRC" status --porcelain -- .)" ]; then
  echo "abort: $SRC has uncommitted changes — commit or stash first" >&2
  exit 1
fi

# --- Stage into a scratch dir first — the gate must clear BEFORE anything
# touches $DST. (2026-08-08: an aborted run used to leave rsync's output
# sitting in $DST uncommitted, since rsync ran unconditionally ahead of the
# grep gate — a partial publish contaminating the target on every gate trip.)
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

rsync -a --exclude-from="${SRC}.oss-exclude" "$SRC" "$STAGE/"

# --- Strip step: delete the marked private regions from every text file in
# STAGE (see tools/strip-private-regions.mjs for the marker syntax). Runs
# before every gate so they scan what would actually ship. It exits 1 on an
# unbalanced or nested marker, or if any marker text survives. $DST untouched.
if ! node "${SCRIPT_DIR}/strip-private-regions.mjs" "$STAGE"; then
  echo "abort: strip step failed — fix the markers above before publishing ($DST untouched)" >&2
  exit 1
fi

# --- Sweep gate: scan the STAGE for private strings before touching $DST ---
# FORBIDDEN / FORBIDDEN_WORDS come from oss-forbidden-patterns.sh (sourced
# above) — kept out of publish-oss.sh itself because this script IS
# published (see .oss-exclude); an inline list would ship the very
# literals it exists to block.

# One exclude set for both the substring and whole-word sweeps (was two
# near-identical inline lists that drifted by one test file).
FORBIDDEN_EXCLUDES=(
  --exclude-dir=.git
  --exclude-dir=node_modules
  --exclude-dir=.wrangler
  --exclude=publish-oss.sh
  --exclude=oss-filename-leak-check.mjs
  --exclude=oss-filename-leak-check.test.mjs
  --exclude=publish-oss-forbidden-gate.test.mjs
  --exclude=publish-oss-post-sync-check.test.mjs
  --exclude=publish-oss-word-forbidden-gate.test.mjs
  --exclude=publish-oss-e2e.test.mjs
)

grep_args=(-rIn "${FORBIDDEN_EXCLUDES[@]}" -i)
for term in "${FORBIDDEN[@]}"; do
  grep_args+=(-F -e "$term")
done

forbidden_hits="$(grep "${grep_args[@]}" "$STAGE" || true)"
if [ -n "$forbidden_hits" ]; then
  echo "abort: forbidden private strings found in staged export — fix before publishing ($DST untouched):" >&2
  printf '%s\n' "$forbidden_hits" >&2
  exit 1
fi

# Whole-word forbidden literals (short strings that would false-positive as
# plain substrings, e.g. a short word inside "video"/"provide") — same exclude
# list, `-w` added so only a standalone-word match trips it.
word_grep_args=(-rIn -w "${FORBIDDEN_EXCLUDES[@]}" -i)
for term in "${FORBIDDEN_WORDS[@]}"; do
  word_grep_args+=(-F -e "$term")
done

forbidden_word_hits="$(grep "${word_grep_args[@]}" "$STAGE" || true)"
if [ -n "$forbidden_word_hits" ]; then
  echo "abort: forbidden private words found in staged export — fix before publishing ($DST untouched):" >&2
  printf '%s\n' "$forbidden_word_hits" >&2
  exit 1
fi

# The two brand strings (built below so this published script carries neither
# literal) are allowed only at LICENSE:3 and on the README.md license line (matched by shape, any line number)
BRAND_A="pogo""tips"
BRAND_B="pogo"".tips"
brand_hits="$(grep -rIn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.wrangler --exclude=publish-oss.sh -i -F -e "$BRAND_A" -e "$BRAND_B" "$STAGE" || true)"
brand_violations=""
if [ -n "$brand_hits" ]; then
  while IFS= read -r hit; do
    [ -z "$hit" ] && continue
    hit_file="${hit%%:*}"
    hit_rest="${hit#*:}"
    hit_line="${hit_rest%%:*}"
    hit_base="$(basename -- "$hit_file")"
    if [ "$hit_base" = "LICENSE" ] && [ "$hit_line" = "3" ]; then
      continue
    fi
    # README license line: top-level README.md only, whole line is exactly
    # "[MIT](LICENSE) © <year> <one word> contributors." (brand-free anchor)
    hit_content="${hit_rest#*:}"
    if [ "$hit_file" = "${STAGE}/README.md" ] && [[ "$hit_content" == "[MIT](LICENSE) © "[0-9][0-9][0-9][0-9]\ [!\ ]*\ contributors. ]] && [[ "$hit_content" != *" "*" "*" "*" "*" "* ]]; then
      continue
    fi
    brand_violations+="$hit"$'\n'
  done <<<"$brand_hits"
fi

if [ -n "$brand_violations" ]; then
  echo "abort: brand strings found outside the allowed LICENSE:3 / README license lines ($DST untouched):" >&2
  printf '%s' "$brand_violations" >&2
  exit 1
fi

# --- Filename-leak gate: .oss-exclude keeps internal docs (SHIP_REPORT_*,
# *_AUDIT_*, *_REVIEW_*, *_PREMORTEM_*, etc) out of the publish, but a code
# comment can still leak one's existence by naming it directly (2026-08-18
# incident: 3 such references shipped via a merged PR before this gate
# existed). Scans STAGE content for the same naming-convention tokens
# .oss-exclude's own wildcard globs define — see tools/oss-filename-leak-check.mjs.
if ! node "${SCRIPT_DIR}/oss-filename-leak-check.mjs" "$STAGE"; then
  echo "abort: fix the leak(s) above before publishing ($DST untouched)" >&2
  exit 1
fi

# --- Post-sync check: rsync --delete --exclude-from protects an excluded
# path in $DST from deletion the same way it protects $DST/.git below — so a
# doc that becomes newly excluded never actually leaves $DST on its own.
# (2026-09-19: the fast-follow list sat tracked and pushed in the public repo
# for weeks after being added to .oss-exclude, because this sync only ever
# adds/updates, never prunes an excluded destination path.) Abort here so a
# stale excluded doc forces an explicit `git rm` in $DST before the publish
# can complete, rather than silently staying public forever. This reads
# $DST's existing tracked file list only — it needs no sync to have run
# (rsync never changes what's tracked; only `git add`/`commit` below does),
# so it's safe to run before ever touching $DST, ahead of --stage-only and
# the pre-write tty guard.
stale_hits=""
while IFS= read -r pattern; do
  case "$pattern" in
    ''|'#'*) continue ;;
    *.md) ;;
    *) continue ;;
  esac
  while IFS= read -r tracked; do
    [ -z "$tracked" ] && continue
    base="$(basename -- "$tracked")"
    if [[ "$base" == $pattern || "$tracked" == $pattern ]]; then
      stale_hits="${stale_hits}${tracked}"$'\n'
    fi
  done < <(git -C "$DST" ls-files)
done < "${SRC}.oss-exclude"

if [ -n "$stale_hits" ]; then
  echo "abort: $DST still tracks file(s) matching a .oss-exclude .md entry —" >&2
  echo "rsync --delete never removes an excluded destination path. Run" >&2
  echo "'git -C $DST rm <path>' for each below, commit, then re-run this script:" >&2
  printf '%s' "$stale_hits" | sort -u >&2
  exit 1
fi

# --- Gates cleared ---

if [ "$STAGE_ONLY" -eq 1 ]; then
  echo "stage-only: all gates passed, $DST untouched"
  exit 0
fi

if [ "$YES" -ne 1 ] && [ ! -t 0 ]; then
  echo "publish-oss: non-interactive and no --yes, refusing to commit ($DST untouched)" >&2
  exit 2
fi

# --- Now, and only now, sync into $DST ---

# --exclude-from is REQUIRED here, not just on the SRC->STAGE pass above.
# (2026-08-08 incident: this rsync ran with --delete and no exclude-from —
# STAGE never contains .git since it's excluded on the first pass, so
# --delete read that as "DST/.git isn't in the source, remove it" and wiped
# the target repo's git history. rsync only protects a destination path
# from --delete when that path also matches an active exclude pattern; drop
# this flag and DST/.git is unprotected again.)
rsync -a --delete --exclude-from="${SRC}.oss-exclude" "$STAGE/" "$DST"

test -d "$DST/.git" || {
  echo "abort: $DST/.git is missing after sync — the publish step just" >&2
  echo "destroyed the target repo's git history. Do not proceed. Re-clone" >&2
  echo "$DST from its remote before running this script again." >&2
  exit 1
}

# --- Commit in DST ---

cd "$DST"
git add -A

if git diff --cached --quiet; then
  echo "no changes — $DST already matches $SRC"
  exit 0
fi

git diff --stat --cached

if [ "$YES" -eq 1 ]; then
  confirm=y
else
  read -r -p "publish? [y/N] " confirm
fi

if [ "$confirm" != "y" ] && [ "$confirm" != "Y" ]; then
  echo "aborted, changes staged but not committed"
  exit 0
fi

SRC_SHA="$(git -C "$SRC" rev-parse --short HEAD)"
commit_msg="${args[0]:-sync from private ${SRC_SHA}}"
git commit -m "$commit_msg"
echo "now run: git push"
