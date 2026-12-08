#!/usr/bin/env bash
# Installs Playwright's Chromium and, when the host lacks its shared libraries and fonts
# (no root, so no `playwright install --with-deps`), unpacks them from Ubuntu .debs into
# a private directory using a private apt index. Point the browser at them with
# browserEnv() from @tskit/testing:
#   LD_LIBRARY_PATH=<dir>/root/usr/lib/x86_64-linux-gnu  FONTCONFIG_FILE=<dir>/fonts.conf
#
# Usage: tskit-install-browser [dir]   (default: ./.playwright-libs; run from the app directory)
set -euo pipefail
LIBS="$(realpath -m "${1:-.playwright-libs}")"

if command -v pnpm >/dev/null && pnpm exec playwright --version >/dev/null 2>&1; then
  pnpm exec playwright install chromium
else
  npx --no-install playwright install chromium
fi

BIN=$(ls -d "$HOME"/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell 2>/dev/null | tail -1)
[ -n "$BIN" ] || { echo "chromium headless shell not found under ~/.cache/ms-playwright"; exit 1; }
LIBDIR="$LIBS/root/usr/lib/x86_64-linux-gnu"
missing() { LD_LIBRARY_PATH="$LIBDIR" ldd "$BIN" | awk '/not found/{print $1}'; }
has_fonts() { fc-list 2>/dev/null | grep -q . || [ -d "$LIBS/root/usr/share/fonts" ]; }

if [ -z "$(missing)" ] && has_fonts; then echo "Chromium libraries and fonts OK"; exit 0; fi
command -v apt-get >/dev/null || { echo "Missing libraries and no apt-get: $(missing)"; exit 1; }

mkdir -p "$LIBS/apt/lists/partial" "$LIBS/apt/cache/archives/partial" "$LIBS/debs" "$LIBS/root"
APT=(-o "Dir::State::Lists=$LIBS/apt/lists" -o "Dir::Cache=$LIBS/apt/cache" -o Debug::NoLocking=1)
# A private index: the system one may be stale (its -updates versions 404) and is root-owned.
apt-get "${APT[@]}" update -qq
PKGS="libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libxcomposite1 libxdamage1 libxfixes3
  libxrandr2 libgbm1 libxkbcommon0 libasound2t64 libxrender1 libdrm2 libxi6 libxres1 fonts-dejavu-core fonts-liberation"
(cd "$LIBS/debs" && apt-get "${APT[@]}" download $PKGS)
for f in "$LIBS"/debs/*.deb; do dpkg-deb -x "$f" "$LIBS/root"; done

# Without fonts the headless shell renders pages (Coop's console included) with no visible text.
cat > "$LIBS/fonts.conf" <<XML
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>$LIBS/root/usr/share/fonts</dir>
  <cachedir>$LIBS/fontcache</cachedir>
</fontconfig>
XML
if [ -n "$(missing)" ]; then echo "Still missing: $(missing)"; exit 1; fi
echo "Chromium libraries and fonts unpacked to $LIBS"
