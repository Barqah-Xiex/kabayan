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
  all)     build_client; build_android; build_desktop ;;
  android) build_android ;;
  desktop) build_client; build_desktop ;;
  web)     build_client ;;
  *) echo "usage: ./build.sh [all|android|desktop|web]"; exit 1 ;;
esac

echo "==> done"
