#!/bin/sh
# Run inside the Debian trixie check step. Agents use the same Debian release.
set -eu
export TMPDIR=/dev/shm PLAYWRIGHT_BROWSERS_PATH="$PWD/.git/try-browser"
node node_modules/.bin/playwright install --only-shell chromium
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/lists/partial" "$work/debs" .git/try-libs
# The slim Node image has Node's trusted roots but no operating system CA bundle.
node -e 'process.stdout.write(require("node:tls").getCACertificates("default").join("\n") + "\n")' > "$work/ca.pem"
printf 'deb https://deb.debian.org/debian trixie main\n' > "$work/sources"
cat > "$work/apt.conf" <<CONFIG
Dir::Etc::sourcelist "$work/sources";
Dir::Etc::sourceparts "-";
Dir::State::lists "$work/lists";
Acquire::https::CAInfo "$work/ca.pem";
APT::Sandbox::User "root";
CONFIG
export APT_CONFIG="$work/apt.conf"
apt-get update
# Resolve dependencies against the slim agent image even if the script image has more installed.
plan=$(apt-get -s --no-install-recommends install \
  libglib2.0-0t64 libnss3 libatk-bridge2.0-0t64 libx11-6 libxcomposite1 libxdamage1 \
  libxrandr2 libxfixes3 libgbm1 libxkbcommon0 libasound2t64 libfontconfig1 fonts-liberation fonts-dejavu-core)
packages=$(printf '%s\n' "$plan" | awk '/^Inst / {print $2}')
# Keep these runtime dependencies out of the repository diff.
git_dir="$PWD/.git/try-libs"
if [ -n "$packages" ]; then
  (cd "$work/debs"; apt-get download $packages)
  for package in "$work/debs/"*.deb; do dpkg-deb -x "$package" "$git_dir"; done
fi
cat > "$git_dir/fonts.conf" <<CONFIG
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig><dir>$git_dir/usr/share/fonts/truetype/liberation</dir><dir>$git_dir/usr/share/fonts/truetype/dejavu</dir><cachedir>/dev/shm/font-cache</cachedir></fontconfig>
CONFIG
export LD_LIBRARY_PATH="$git_dir/usr/lib/x86_64-linux-gnu:$git_dir/usr/lib/aarch64-linux-gnu"
export FONTCONFIG_FILE="$git_dir/fonts.conf"
node -e 'require("@playwright/test").chromium.launch().then(browser => browser.close()).catch(error => { console.error(error.message); process.exitCode = 1; })'
