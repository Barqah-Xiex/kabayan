#!/usr/bin/env bash
# Packages KABAYAN for the Android APK:
#   - server + client/dist        -> assets/kabayan.zip (extracted to filesDir)
#   - node binary + termux .so deps -> jniLibs/arm64-v8a/ (nativeLibraryDir,
#     the only app dir Android allows exec from - SELinux blocks filesDir)
#
# Usage: ./build/android/scripts/package.sh
# Requirements: node, npm, tar, curl, ar (or bsdtar), xz, zip
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
ANDROID="$ROOT/build/android"
APP_SRC="$ANDROID/app/src/main"
ASSETS_DIR="$APP_SRC/assets"
JNILIBS="$APP_SRC/jniLibs/arm64-v8a"
STAGE="$ANDROID/.staging"
PKG_ARCH="aarch64"   # arm64 phones; change to x86_64 for emulator builds

echo "==> Building client"
(cd "$ROOT/client" && npm run build)

echo "==> Staging server + client"
rm -rf "$STAGE" "$ASSETS_DIR/kabayan" "$ASSETS_DIR/kabayan.zip" "$JNILIBS"
mkdir -p "$STAGE/kabayan/server" "$STAGE/kabayan/client" "$JNILIBS"
cp -r "$ROOT/server"/. "$STAGE/kabayan/server/"
rm -rf "$STAGE/kabayan/server/node_modules"
cp -r "$ROOT/client/dist" "$STAGE/kabayan/client/dist"
# server uses ESM ("type":"module" lives in repo-root package.json which is
# not shipped) - write one so any Node version treats .js as a module
printf '{"type":"module","private":true}\n' > "$STAGE/kabayan/package.json"

echo "==> Fetching Node.js + runtime deps (Termux $PKG_ARCH)"
# nodejs links against Termux-packaged libs (openssl, icu, cares, sqlite, ...)
# which are NOT in Android's system libs - bundle them all.
PKGS="nodejs libc++ openssl c-ares libicu libsqlite zlib libffi libandroid-support util-linux openssh openssh-sftp-server sshpass krb5 libandroid-glob libresolv-wrapper readline libdb ldns resolv-conf libedit ncurses termux-auth"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

curl -fsSL "https://packages.termux.dev/apt/termux-main/dists/stable/main/binary-$PKG_ARCH/Packages" -o "$TMP/Packages"

RUNTIME="$STAGE/runtime"
mkdir -p "$RUNTIME/bin" "$RUNTIME/lib"
for pkg in $PKGS; do
  PKG_URL=$(awk -v p="$pkg" '$0=="Package: "p{f=1} f&&/^Filename:/{print $2; exit}' "$TMP/Packages")
  [ -n "$PKG_URL" ] || { echo "could not resolve package: $pkg"; exit 1; }
  DEB_URL="https://packages.termux.dev/apt/termux-main/$PKG_URL"
  echo "    $pkg <- $(basename "$DEB_URL")"
  curl -fsSL "$DEB_URL" -o "$TMP/$pkg.deb"
  mkdir -p "$TMP/$pkg" && cd "$TMP/$pkg"
  ar x "$TMP/$pkg.deb" 2>/dev/null || tar -xf "$TMP/$pkg.deb"
  mkdir -p data && tar -xf data.tar.* -C data 2>/dev/null || tar -xf data.tar.zst -C data
  USR=$(find data -type d -path '*/com.termux/files/usr' | head -1)
  [ -n "$USR" ] || USR=$(find data -type d -name usr -path '*files*' | head -1)
  [ -n "$USR" ] || { echo "no usr prefix in $pkg"; exit 1; }
  cp -r "$USR"/. "$RUNTIME/"
done
chmod +x "$RUNTIME/bin/node"

# Android's jniLibs packaging only ships files ending in .so, so versioned
# sonames (libz.so.1, libcrypto.so.4, libicui18n.so.79, ...) never reach the
# device. Rewrite every DT_NEEDED that points at a versioned soname to the
# unversioned .so we do ship.
echo "==> Rewriting versioned DT_NEEDED entries"
for f in $(find "$RUNTIME/bin" -maxdepth 1 -type f | sort) $(find "$RUNTIME/lib" -type f \( -name '*.so' -o -name '*.so.*' \) | sort -u); do
  [ -f "$f" ] || continue
  for need in $(readelf -d "$f" 2>/dev/null | grep NEEDED | grep -oE 'lib[^ ]*\.so(\.[0-9]+)*' | sort -u); do
    base="${need%%.so*}.so"
    if [ "$need" != "$base" ] && [ -e "$RUNTIME/lib/$base" ]; then
      patchelf --replace-needed "$need" "$base" "$f" 2>/dev/null && echo "      $f: $need -> $base"
    fi
  done
done

# trim dev-only files node never loads (test tools, cmake configs, docs)
rm -rf "$RUNTIME/lib/cmake" \
       "$RUNTIME/lib/pkgconfig" \
       "$RUNTIME/share/doc" \
       "$RUNTIME/share/info" \
       "$RUNTIME/lib/"libicutu* \
       "$RUNTIME/lib/"libicutest* \
       "$RUNTIME/lib/"libicuio*

echo "==> Installing runtime into jniLibs (nativeLibraryDir)"
# node itself is a PIE executable - ship it as a .so so the package manager
# extracts it with exec permission into the app's native library dir.
cp "$RUNTIME/bin/node" "$JNILIBS/libkabayan-node.so"
# `script` gives the terminal a real PTY (echo, line editing). Same PIE-as-.so
# trick as node; terminal.js finds it via KABAYAN_SCRIPT.
if [ -f "$RUNTIME/bin/script" ]; then
  cp "$RUNTIME/bin/script" "$JNILIBS/libkabayan-script.so"
  echo "    script -> libkabayan-script.so"
fi
# ssh client for SSH remote workspaces (workspace.js finds it via KABAYAN_SSH)
if [ -f "$RUNTIME/bin/ssh" ]; then
  cp "$RUNTIME/bin/ssh" "$JNILIBS/libkabayan-ssh.so"
  echo "    ssh -> libkabayan-ssh.so"
fi
# sshpass feeds ssh's password prompt without an exec'd askpass script -
# Android refuses to exec scripts from app storage (workspace.js prefers it).
if [ -f "$RUNTIME/bin/sshpass" ]; then
  cp "$RUNTIME/bin/sshpass" "$JNILIBS/libkabayan-sshpass.so"
  echo "    sshpass -> libkabayan-sshpass.so"
fi

# AGP only packages files ending in .so. Termux ships real libs under
# versioned names (libcrypto.so.4) with unversioned .so symlinks, so ship
# each real lib under its unversioned name and fix its SONAME to match -
# the Android linker verifies verneed entries against SONAME.
for f in $(find "$RUNTIME/lib" -maxdepth 1 -type f -name 'lib*.so*' | sort -u); do
  [ -L "$f" ] && continue
  base=$(basename "$f")
  want="${base%%.so*}.so"
  cp "$f" "$JNILIBS/$want"
done
for f in "$JNILIBS"/*.so; do
  soname=$(readelf -d "$f" 2>/dev/null | grep SONAME | grep -oE '\[[^]]+\]' | head -1 | tr -d '[]') || true
  base=$(basename "$f")
  if [ -n "$soname" ] && [ "$soname" != "$base" ]; then
    patchelf --set-soname "$base" "$f" && echo "      soname $base: $soname -> $base"
  fi
done
ls "$JNILIBS" | wc -l

echo "==> Zipping server + client into assets"
mkdir -p "$ASSETS_DIR"
# CA bundle - Android has no /etc/ssl/certs, so TLS verification fails
# without this ("unable to get local issuer certificate" / "fetch failed").
curl -fsSL https://curl.se/ca/cacert.pem -o "$STAGE/kabayan/cacert.pem"
# .env carries the Brainxiex OAuth + API config the server needs at runtime.
cp "$ROOT/.env" "$STAGE/kabayan/.env" 2>/dev/null || true
(cd "$STAGE" && zip -qr "$ASSETS_DIR/kabayan.zip" kabayan -x '*/.*')
# .env is a dotfile so the exclusion above skips it - add it back explicitly.
[ -f "$STAGE/kabayan/.env" ] && (cd "$STAGE" && zip -q "$ASSETS_DIR/kabayan.zip" kabayan/.env)
ls -lh "$ASSETS_DIR/kabayan.zip"

# Bump versionCode on every package run - skipped when ./build.sh already
# bumped it before building. NodeService skips asset extraction when the
# installed versionCode matches its marker, so a new APK with the same
# versionCode would silently keep stale files (e.g. a missing .env).
if [ -z "${KABAYAN_ANDROID_VERSION_BUMPED:-}" ]; then
GRADLE_KTS="$ANDROID/app/build.gradle.kts"
VC=$(grep -oE 'versionCode = [0-9]+' "$GRADLE_KTS" | grep -oE '[0-9]+')
VN_OLD=$(grep -oE 'versionName = "[^"]+"' "$GRADLE_KTS" | grep -oE '"[^"]+"' | tr -d '"')
if [ -n "$VC" ]; then
  VN_NEW=$(node -e 'const v=String(process.argv[1]||"0").split(".").map(Number);v[v.length-1]=(v[v.length-1]||0)+1;console.log(v.join("."))' "${VN_OLD:-0}" 2>/dev/null || echo "${VN_OLD:-0}")
  sed -i "s/versionCode = $VC/versionCode = $((VC + 1))/;s/versionName = \"${VN_OLD:-0}\"/versionName = \"$VN_NEW\"/" "$GRADLE_KTS"
  echo "==> versionCode $VC -> $((VC + 1)), versionName $VN_OLD -> $VN_NEW"
fi

# version.json - uploaded as a GitHub release asset so installed apps can
# check for updates (AppUpdater reads it from releases/latest).
NEW_VC=$(grep -oE 'versionCode = [0-9]+' "$GRADLE_KTS" | grep -oE '[0-9]+')
NEW_VN=$(grep -oE 'versionName = "[^"]+"' "$GRADLE_KTS" | grep -oE '"[^"]+"' | tr -d '"')
cat > "$ANDROID/version.json" <<EOF
{"versionCode": ${NEW_VC:-0}, "versionName": "${NEW_VN:-0}", "apk": "KABAYAN-${NEW_VC:-0}.apk?v=${NEW_VC:-0}", "notes": ""}
EOF
echo "==> version.json: code ${NEW_VC:-?} (${NEW_VN:-?})"
fi

echo "==> Done."
echo "Next: cd $ANDROID && ./gradlew assembleRelease"
