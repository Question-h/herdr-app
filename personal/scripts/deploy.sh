#!/bin/sh
# Deploy personal/ to the live app home (~/.config/herdr-app):
#   personal/build/<clone>/  -> mods/<clone>/        (adapt must have run)
#   personal/mods/<name>/    -> mods/<name>/         (self-written mods)
#   personal/layouts/*.json  -> layouts/
#
# The app only reads its home; a restart (or save-triggered reload) picks
# changes up. GUARD: the build's upstream baseline (personal/build/BASELINE)
# is printed first — do NOT deploy a build whose baseline is NEWER than the
# installed app (e.g. build on master while the app is still 0.1.19); the
# clones would reference APIs the app does not have yet. Pass --force to
# override (you were warned).
set -eu
root=$(git rev-parse --show-toplevel)
cd "$root"
APP_HOME="$HOME/.config/herdr-app"

if [ ! -f personal/build/BASELINE ]; then
  echo "personal/build is missing — run: sh personal/scripts/adapt.sh" >&2
  exit 1
fi
BASE=$(cat personal/build/BASELINE)
if [ "${1:-}" != "--force" ]; then
  echo "Build baseline: $BASE (must be <= the installed app's release)"
  printf "Deploy anyway? [y/N] "
  read -r ans
  [ "$ans" = "y" ] || [ "$ans" = "Y" ] || exit 1
fi

for d in personal/build/*/; do
  name=$(basename "$d")
  [ "$name" = "BASELINE" ] && continue
  rm -rf "$APP_HOME/mods/$name"
  cp -r "$d" "$APP_HOME/mods/$name"
  echo "deployed mods/$name"
done
for d in personal/mods/*/; do
  name=$(basename "$d")
  rm -rf "$APP_HOME/mods/$name"
  cp -r "$d" "$APP_HOME/mods/$name"
  echo "deployed mods/$name"
done
for f in personal/layouts/*.json; do
  cp "$f" "$APP_HOME/layouts/"
  echo "deployed layouts/$(basename "$f")"
done
echo "Done. Restart herdr-app (or reload on save) to see it."
echo "NOTE: rm -rf+cp of a live mod dir can leave the app half-reloaded"
echo "(missing tab-bar panel buttons, a mod stuck Loading, exec timeouts)."
echo "If anything looks stale: herdr-app do app.restart"
