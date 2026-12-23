#!/usr/bin/env bash
# KABAYAN - build all distributables.
#
# Usage:
#   ./build.sh              # everything: client + android apk + desktop (linux+win)
#   ./build.sh android      # android release APK only
#   ./build.sh desktop      # desktop installers only (linux+win on this machine)
#   ./build.sh web          # client build only
set -euo pipefail
cd "$(dirname "$0")"

WHAT="${1:-all}"

# Version bumps run BEFORE any building so every artifact carries the new
# version. package.sh skips its own bump when build.sh already did it.
bump_android_version() {
  local kts="build/android/app/build.gradle.kts" vc vn
  vc=$(grep -oE 'versionCode = [0-9]+' "$kts" | grep -oE '[0-9]+' || true)
  [ -n "$vc" ] || return 0
  vn=$(grep -oE 'versionName = "[^"]+"' "$kts" | grep -oE '"[^"]+"' | tr -d '"' || true)
  # bump the last numeric segment of versionName too (1.0.5 -> 1.0.6)
  nvn=$(node -e 'const v=String(process.argv[1]||"0").split(".").map(Number);v[v.length-1]=(v[v.length-1]||0)+1;console.log(v.join("."))' "${vn:-0}" 2>/dev/null || echo "${vn:-0}")
  sed -i "s/versionCode = $vc/versionCode = $((vc + 1))/;s/versionName = \"${vn:-0}\"/versionName = \"$nvn\"/" "$kts"
  printf '{"versionCode": %s, "versionName": "%s", "apk": "KABAYAN-%s.apk?v=%s", "notes": ""}\n' "$((vc + 1))" "$nvn" "$((vc + 1))" "$((vc + 1))" > build/android/version.json
  export KABAYAN_ANDROID_VERSION_BUMPED=1
  echo "==> android versionCode $vc -> $((vc + 1))"
}

bump_desktop_version() {
  node -e 'const fs=require("fs"),p="build/desktop/package.json",j=JSON.parse(fs.readFileSync(p,"utf8"));const v=String(j.version||"0.0.0").split(".").map(Number);v[2]=(v[2]||0)+1;j.version=v.join(".");fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n");console.log("==> desktop version -> "+j.version)'
}

build_client() {
  echo "==> client"
  (cd client && npm run build)
}

build_android() {
  echo "==> android"
  ./build/android/scripts/package.sh
  (cd build/android && ./gradlew assembleRelease)
  mkdir -p dist
  cp build/android/app/build/outputs/apk/release/app-release.apk dist/KABAYAN.apk
  cp build/android/app/build/outputs/apk/release/app-release.apk KABAYAN.apk
  echo "    -> KABAYAN.apk ($(du -h KABAYAN.apk | cut -f1))"
}

build_desktop() {
  echo "==> desktop"
  # drop stale versioned artifacts so dist/ and the release dir only carry
  # the build we just produced (electron-builder doesn't clean old versions)
  rm -f build/desktop/dist/KABAYAN-*-Setup.exe build/desktop/dist/KABAYAN-*.AppImage \
        build/desktop/dist/KABAYAN-*.deb dist/KABAYAN-*-Setup.exe dist/KABAYAN-*.AppImage dist/KABAYAN-*.deb
  (cd build/desktop && npm install && npx electron-builder --linux --win)
  mkdir -p dist
  cp build/desktop/dist/KABAYAN-*-Setup.exe dist/ 2>/dev/null || true
  cp build/desktop/dist/KABAYAN-*.AppImage dist/ 2>/dev/null || true
  cp build/desktop/dist/KABAYAN-*.deb dist/ 2>/dev/null || true
  ls -lh dist/
}

case "$WHAT" in
  all)     bump_android_version; bump_desktop_version; build_client; build_android; build_desktop ;;
  android) bump_android_version; build_android ;;
  desktop) bump_desktop_version; build_client; build_desktop ;;
  web)     build_client ;;
  *) echo "usage: ./build.sh [all|android|desktop|web]"; exit 1 ;;
esac

echo "==> done"

# stamp the last successful FULL build so autocommit can skip a redundant
# rebuild when ./build.sh was already run manually
if [ "$WHAT" = "all" ]; then date +%s > .build-stamp; fi
