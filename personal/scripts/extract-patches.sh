#!/bin/sh
# Regenerate personal/patches/*.patch from the live clones in the app home.
#
# The preimage is the SHIPPED file at the baseline ref (default v0.1.19, the
# release our clones were originally based on); the postimage is the clone's
# main.js from ~/.config/herdr-app/mods. Line endings are normalized to LF.
#
# Usage: sh personal/scripts/extract-patches.sh [baseline-ref]
# Run this after hand-editing a clone in the app home, to solidify the change
# into its patch. Then commit the patch on the personal branch.
set -eu
BASE=${1:-v0.1.19}
root=$(git rev-parse --show-toplevel)
cd "$root"
tmpd=$(mktemp -d)
trap 'rm -rf "$tmpd"' EXIT

for pair in tabs:tabs-fixed sheet-tabs:sheet-tabs-fixed files:files-md; do
  src=${pair%:*}
  clone=${pair#*:}
  git show "$BASE:defaults/mods/$src/main.js" > "$tmpd/base.js"
  sed 's/\r$//' "$HOME/.config/herdr-app/mods/$clone/main.js" > "$tmpd/clone.js"
  (cd "$tmpd" && git diff --no-index base.js clone.js) \
    | sed 's|a/base\.js|a/main.js|g; s|b/clone\.js|b/main.js|g' \
    > "personal/patches/$clone.patch"
  echo "$clone.patch: $(wc -l < "personal/patches/$clone.patch") lines (baseline $BASE)"
done
