#!/usr/bin/env bash
# Installs Playwright's Chromium plus the shared libraries it needs *without root*:
# downloads the Ubuntu .debs with a private apt index and unpacks them under .cache/root.
# (No `playwright install --with-deps`, which needs sudo.) playwright.config.js adds
# .cache/root/usr/lib/x86_64-linux-gnu to LD_LIBRARY_PATH when it exists.
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm exec playwright install chromium
C="$PWD/.cache"
mkdir -p "$C/apt/lists/partial" "$C/apt/cache/archives/partial" "$C/debs" "$C/root"
O=(-o "Dir::State::Lists=$C/apt/lists" -o "Dir::Cache=$C/apt/cache" -o Debug::NoLocking=1)
apt-get "${O[@]}" update -qq
(cd "$C/debs" && apt-get "${O[@]}" download libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 \
  libatspi2.0-0t64 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libxkbcommon0 \
  libasound2t64 libxrender1 libdrm2 libxi6 libxres1 fonts-dejavu-core fonts-liberation)
for d in "$C"/debs/*.deb; do dpkg-deb -x "$d" "$C/root"; done
# Without fonts the headless shell renders Coop's UI with no visible text.
mkdir -p "$C/root/etc/fonts"
cat > "$C/root/etc/fonts/fonts.conf" <<XML
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig><dir>$C/root/usr/share/fonts</dir><cachedir>$C/fontcache</cachedir></fontconfig>
XML
echo "browser libs unpacked to $C/root"
