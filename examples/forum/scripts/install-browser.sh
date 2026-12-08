#!/usr/bin/env bash
# Installs Playwright's Chromium and, if the host lacks its shared libraries
# (no root / no `--with-deps`), extracts them from Ubuntu .debs into
# ./.playwright-libs, which playwright.config.js adds to LD_LIBRARY_PATH.
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm exec playwright install chromium
BIN=$(ls -d ~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell | tail -1)
LIBS="$PWD/.playwright-libs"
missing() { LD_LIBRARY_PATH="$LIBS/root/usr/lib/x86_64-linux-gnu" ldd "$BIN" | awk '/not found/{print $1}'; }
[ -z "$(missing)" ] && { echo "Chromium deps OK"; exit 0; }
command -v apt-get >/dev/null || { echo "Missing libs and no apt-get: $(missing)"; exit 1; }
mkdir -p "$LIBS/debs"
PKGS="libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libxkbcommon0 libasound2t64 libatspi2.0-0t64 libxrender1 libdrm2 libxi6 libxres1"
for p in $PKGS; do
  # Use the release-pocket version: the -updates one in a stale apt index may 404.
  v=$(apt-cache madison "$p" | awk '{print $3}' | tail -1)
  (cd "$LIBS/debs" && apt-get download "$p=$v" >/dev/null)
done
for f in "$LIBS"/debs/*.deb; do dpkg-deb -x "$f" "$LIBS/root"; done
if [ -n "$(missing)" ]; then echo "Still missing: $(missing)"; exit 1; fi
echo "Chromium deps extracted to $LIBS"
