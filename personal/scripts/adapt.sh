#!/bin/sh
# Rebuild the clone mods in personal/build/ against a fresh upstream ref.
#
# For each clone (tabs-fixed <- tabs, sheet-tabs-fixed <- sheet-tabs,
# files-md <- files): export the shipped mod directory from REF, apply the
# clone's patch, and `herdr-app check` the result when the CLI is available.
#
# Usage: sh personal/scripts/adapt.sh [ref]     (default origin/master)
# Exit 1 on a patch conflict: the conflicting clone is named; resolve by
# editing personal/patches/<clone>.patch by hand (see README).
set -eu
REF=${1:-origin/master}
root=$(git rev-parse --show-toplevel)
cd "$root"

CHECK=herdr-app
command -v "$CHECK" >/dev/null 2>&1 || CHECK=""

rm -rf personal/build
mkdir -p personal/build
git rev-parse --short "$REF^{commit}" > personal/build/BASELINE
echo "Building clones from $REF ($(cat personal/build/BASELINE))"

for pair in tabs:tabs-fixed sheet-tabs:sheet-tabs-fixed files:files-md; do
  src=${pair%:*}
  clone=${pair#*:}
  mkdir -p "personal/build/$clone"
  git archive "$REF" "defaults/mods/$src" | tar -x --strip-components=3 -C "personal/build/$clone"
  # Apply from the repo root with --directory: running `git apply` from inside
  # personal/build/<clone>/ makes git silently "Skip" the patch (seen with git
  # 2.x on Windows: "Skipped patch 'main.js'." RC=0, file untouched).
  if git apply --directory="personal/build/$clone" "personal/patches/$clone.patch"; then
    echo "  $clone: patched OK"
  else
    echo "  $clone: PATCH CONFLICT against $REF" >&2
    echo "  Fix personal/patches/$clone.patch (its baseline context moved upstream)." >&2
    exit 1
  fi
  # Marker self-check: prove the patch's feature actually landed (git apply
  # once reported success while skipping, so trust nothing).
  marker=openViewerTab
  [ "$clone" = "tabs-fixed" ] && marker='picked?.length'
  [ "$clone" = "sheet-tabs-fixed" ] && marker='panelButton("devices"'
  if ! grep -q "$marker" "personal/build/$clone/main.js"; then
    echo "  $clone: MARKER '$marker' missing after apply — patch did not really land" >&2
    exit 1
  fi
  if [ -n "$CHECK" ]; then
    if "$CHECK" check "personal/build/$clone" 2>&1; then
      echo "  $clone: herdr-app check OK"
    else
      echo "  $clone: herdr-app check FAILED (patch applied but the mod does not load)" >&2
      exit 1
    fi
  fi
done
echo "Done. Deploy with: sh personal/scripts/deploy.sh"
