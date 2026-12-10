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
  if (cd "personal/build/$clone" && git apply "../../patches/$clone.patch"); then
    echo "  $clone: patched OK"
  else
    echo "  $clone: PATCH CONFLICT against $REF" >&2
    echo "  Fix personal/patches/$clone.patch (its baseline context moved upstream)." >&2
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
