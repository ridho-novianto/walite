#!/usr/bin/env bash
# Universal Linux Chromium (PyQt6 + QtWebEngine) AppImage builder for WaLite.
# Works locally on Linux and inside GitHub Actions (ubuntu-22.04 for broad glibc compatibility).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

VERSION="${WALITE_VERSION:-$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')}"
ARCH="x86_64"
APP_ID="id.my.vianto06.walite"
OUT_NAME="WaLite_${VERSION}_linux_${ARCH}.AppImage"

echo "==> Building WaLite Linux Chromium AppImage v${VERSION} (${ARCH})"

# 1. Clean previous build artifacts
rm -rf build dist AppDir "${OUT_NAME}"

# 2. Bundle with PyInstaller (onedir -> AppDir for instant AppImage startup, no /tmp re-extraction)
python3 -m PyInstaller \
  --noconfirm \
  --clean \
  --onedir \
  --windowed \
  --name walite \
  --add-data "src-tauri/wa-download-manager.js:." \
  --add-data "src-tauri/wa-privacy-settings.js:." \
  --add-data "src-tauri/icons/icon.png:icons" \
  --exclude-module tkinter \
  --exclude-module unittest \
  --exclude-module pydoc \
  --exclude-module test \
  --exclude-module PyQt6.Qt3DCore \
  --exclude-module PyQt6.Qt3DRender \
  --exclude-module PyQt6.Qt3DInput \
  --exclude-module PyQt6.Qt3DLogic \
  --exclude-module PyQt6.Qt3DAnimation \
  --exclude-module PyQt6.Qt3DExtras \
  --exclude-module PyQt6.QtBluetooth \
  --exclude-module PyQt6.QtCharts \
  --exclude-module PyQt6.QtDataVisualization \
  --exclude-module PyQt6.QtDesigner \
  --exclude-module PyQt6.QtHelp \
  --exclude-module PyQt6.QtMultimedia \
  --exclude-module PyQt6.QtMultimediaWidgets \
  --exclude-module PyQt6.QtNfc \
  --exclude-module PyQt6.QtRemoteObjects \
  --exclude-module PyQt6.QtSensors \
  --exclude-module PyQt6.QtSerialPort \
  --exclude-module PyQt6.QtSpatialAudio \
  --exclude-module PyQt6.QtSql \
  --exclude-module PyQt6.QtSvgWidgets \
  --exclude-module PyQt6.QtTest \
  --exclude-module PyQt6.QtTextToSpeech \
  --exclude-module PyQt6.QtWebSockets \
  --exclude-module PyQt6.QtXml \
  src-linux/walite.py

# 3. Strip unused Chromium/Qt locales & translations (keep en-US & id) to minimize AppImage size
echo "==> Trimming unused QtWebEngine locales (keeping en-US & id)..."
find dist/walite -type d -name "qtwebengine_locales" | while read -r loc_dir; do
  find "$loc_dir" -type f -name "*.pak" ! -name "en-US.pak" ! -name "id.pak" -delete || true
done
find dist/walite -type d -name "translations" | while read -r tr_dir; do
  find "$tr_dir" -type f -name "*.qm" ! -name "*_en*.qm" ! -name "*_id*.qm" -delete || true
done
# Remove unused Qt6 Designer / QML tooling plugins if pulled transitively
find dist/walite -type f -name "*.a" -delete || true

# 4. Assemble standard AppDir layout
mkdir -p AppDir/usr/bin AppDir/usr/share/applications AppDir/usr/share/icons/hicolor/256x256/apps
cp -a dist/walite/* AppDir/usr/bin/

cp src-linux/id.my.vianto06.walite.desktop "AppDir/${APP_ID}.desktop"
cp src-linux/id.my.vianto06.walite.desktop "AppDir/usr/share/applications/${APP_ID}.desktop"
cp src-tauri/icons/icon.png "AppDir/${APP_ID}.png"
cp src-tauri/icons/icon.png "AppDir/.DirIcon"
cp src-tauri/icons/icon.png "AppDir/usr/share/icons/hicolor/256x256/apps/${APP_ID}.png"

cat <<'EOF' > AppDir/AppRun
#!/usr/bin/env bash
set -e
HERE="$(dirname "$(readlink -f "${0}")")"
export PATH="${HERE}/usr/bin:${PATH}"
# Prevent host Qt5/Qt6 plugin conflicts across Arch, Fedora, Ubuntu, openSUSE
unset QT_PLUGIN_PATH
unset QML2_IMPORT_PATH
unset QT_QPA_PLATFORMTHEME
# Ensure QtWebEngineProcess inside bundle is found cleanly
if [ -x "${HERE}/usr/bin/_internal/PyQt6/Qt6/libexec/QtWebEngineProcess" ]; then
  export QTWEBENGINEPROCESS_PATH="${HERE}/usr/bin/_internal/PyQt6/Qt6/libexec/QtWebEngineProcess"
elif [ -x "${HERE}/usr/bin/PyQt6/Qt6/libexec/QtWebEngineProcess" ]; then
  export QTWEBENGINEPROCESS_PATH="${HERE}/usr/bin/PyQt6/Qt6/libexec/QtWebEngineProcess"
fi
exec "${HERE}/usr/bin/walite" "$@"
EOF
chmod +x AppDir/AppRun

# 5. Fetch appimagetool if not already available
APPIMAGETOOL="${APPIMAGETOOL:-$(command -v appimagetool || true)}"
if [ -z "$APPIMAGETOOL" ]; then
  echo "==> Downloading appimagetool-x86_64.AppImage..."
  curl -fsSL -o /tmp/appimagetool.AppImage \
    "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage"
  chmod +x /tmp/appimagetool.AppImage
  APPIMAGETOOL="/tmp/appimagetool.AppImage"
fi

# 6. Build final Universal AppImage
ARCH="${ARCH}" APPIMAGE_EXTRACT_AND_RUN=1 "$APPIMAGETOOL" --comp zstd AppDir "${OUT_NAME}" \
  || ARCH="${ARCH}" APPIMAGE_EXTRACT_AND_RUN=1 "$APPIMAGETOOL" AppDir "${OUT_NAME}"

chmod +x "${OUT_NAME}"
ls -lh "${OUT_NAME}"
echo "==> Done: ${OUT_NAME}"
