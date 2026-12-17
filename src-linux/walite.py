#!/usr/bin/env python3
"""
WaLite for Linux (Universal Chromium / QtWebEngine Edition — v0.2.0)
Lightweight, fast, cross-distro WhatsApp Web desktop client with 1:1 v0.2.0 parity.

Key Features:
- Engine: Chromium (QtWebEngine) with auto-tuned low-RAM & cross-distro GPU/Wayland/AppArmor flags
- Session Safety: Persistent XDG profile (~/.local/share/id.my.vianto06.walite/QtWebEngine)
  with dynamic native Chromium User-Agent & clean shutdown flush (never logs out)
- Native D-Bus Notifications (org.freedesktop.Notifications):
    * Message Quick Reply (inline-reply + NotificationReplied) & Click-to-Chat + Wayland activation token
    * Incoming Voice, Video & Group Calls (urgency=Critical, Jawab / Tolak buttons, 35s watchdog)
    * Download Completed notifications (Buka Berkas / Buka Folder via FileManager1)
- Single Source of Truth JS: Loads src-tauri/wa-download-manager.js & wa-privacy-settings.js
  (Ctrl+H Settings, CSS privacy blur, PBKDF2 lock screen, resizable sidebar, compact mode, VoIP hooks)
- Universal Cross-Distro Integration: Built-in --install / --uninstall + 1-click Tray menu installer
  for ~/.local/share/applications, XDG autostart, and atomic AppImage self-updater.
"""

import datetime
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

# ---------------------------------------------------------------------------
# Constants & Resource Paths
# ---------------------------------------------------------------------------
APP_ID = "id.my.vianto06.walite"
APP_NAME = "WaLite"
APP_VERSION = "0.2.3"
TARGET_URL = "https://web.whatsapp.com"
GITHUB_RELEASES_API = "https://api.github.com/repos/ridho-novianto/walite/releases/latest"
GITHUB_RELEASES_HTML = "https://github.com/ridho-novianto/walite/releases/latest"
IPC_PREFIX = "__WALITE_IPC__"


def resolve_resources():
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
        dm_js = base / "wa-download-manager.js"
        ps_js = base / "wa-privacy-settings.js"
        icon = base / "icons" / "icon.png"
        if not icon.exists():
            icon = base / "icon.png"
        return base, dm_js, ps_js, icon

    script_dir = Path(__file__).resolve().parent
    project_root = script_dir.parent
    dm_js = project_root / "src-tauri" / "wa-download-manager.js"
    ps_js = project_root / "src-tauri" / "wa-privacy-settings.js"
    icon = project_root / "src-tauri" / "icons" / "icon.png"
    return project_root, dm_js, ps_js, icon


BUNDLE_ROOT, DOWNLOAD_MANAGER_JS_PATH, PRIVACY_SETTINGS_JS_PATH, ICON_PATH = resolve_resources()


# ---------------------------------------------------------------------------
# Cross-Distro Environment & Chromium Flag Tuning (BEFORE importing Qt)
# ---------------------------------------------------------------------------
def _read_sysctl(path: str) -> str:
    try:
        return Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _needs_no_sandbox() -> bool:
    if os.environ.get("WALITE_FORCE_SANDBOX") == "1":
        return False
    if os.environ.get("APPIMAGE") or getattr(sys, "frozen", False):
        return True
    if _read_sysctl("/proc/sys/kernel/unprivileged_userns_clone") == "0":
        return True
    if _read_sysctl("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") == "1":
        return True
    if os.geteuid() == 0:
        return True
    return False


def _has_nvidia_driver() -> bool:
    return Path("/proc/driver/nvidia/version").exists()


def _is_wayland_session() -> bool:
    return (
        os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland"
        or bool(os.environ.get("WAYLAND_DISPLAY"))
    )


def configure_linux_chromium_env() -> list[str]:
    """Configure QtWebEngine Chromium flags safely across all Linux distros & GPUs."""
    flags: list[str] = [
        "--renderer-process-limit=2",
        "--process-per-site",
        "--js-flags=--max_old_space_size=512",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-speech-api",
        "--disable-breakpad",
        "--disable-component-update",
        "--disable-features=Translate,MediaRouter,OptimizationHints,Feed,WebOTP,WebPayments,WebUSB,HideCursorWhileTyping",
        "--no-default-browser-check",
        "--no-first-run",
    ]

    if _needs_no_sandbox():
        os.environ.setdefault("QTWEBENGINE_DISABLE_SANDBOX", "1")
        flags.append("--no-sandbox")

    if os.environ.get("WALITE_DISABLE_GPU") == "1":
        flags.extend(["--disable-gpu", "--disable-gpu-compositing"])
    elif _has_nvidia_driver() and _is_wayland_session():
        # Safe accelerated path on NVIDIA Wayland (avoids black-screen / Vulkan GBM mismatches)
        os.environ.setdefault("__NV_DISABLE_EXPLICIT_SYNC", "1")
        flags.append("--disable-gpu-sandbox")
    else:
        flags.extend([
            "--enable-features=VaapiVideoDecoder,CanvasOopRasterization",
            "--enable-gpu-rasterization",
            "--enable-zero-copy",
        ])

    existing = os.environ.get("QTWEBENGINE_CHROMIUM_FLAGS", "").strip()
    merged = " ".join(flags + ([existing] if existing else []))
    os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = merged
    return flags


# ---------------------------------------------------------------------------
# XDG Paths, Desktop Integration (--install / --uninstall), & Autostart
# ---------------------------------------------------------------------------
def get_xdg_data_home() -> Path:
    xdg = os.environ.get("XDG_DATA_HOME", "").strip()
    return Path(xdg) if xdg else Path.home() / ".local" / "share"


def get_xdg_config_home() -> Path:
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    return Path(xdg) if xdg else Path.home() / ".config"


def get_storage_root() -> Path:
    # Preserves existing QtWebEngine session directory so upgrades never log out!
    return get_xdg_data_home() / APP_ID / "QtWebEngine"


def get_launch_command() -> str:
    appimage = os.environ.get("APPIMAGE", "").strip()
    if appimage:
        return f'"{appimage}"'
    if getattr(sys, "frozen", False):
        return f'"{Path(sys.executable).resolve()}"'
    run_sh = Path(__file__).resolve().parent / "run.sh"
    if run_sh.exists():
        return f'"{run_sh}"'
    return f'"{sys.executable}" "{Path(__file__).resolve()}"'


def get_desktop_entry_path() -> Path:
    return get_xdg_data_home() / "applications" / f"{APP_ID}.desktop"


def get_installed_icon_path() -> Path:
    return get_xdg_data_home() / "icons" / "hicolor" / "256x256" / "apps" / f"{APP_ID}.png"


def get_autostart_path() -> Path:
    return get_xdg_config_home() / "autostart" / "walite.desktop"


def is_desktop_installed() -> bool:
    return get_desktop_entry_path().exists()


def install_desktop_integration() -> bool:
    try:
        desktop_path = get_desktop_entry_path()
        desktop_path.parent.mkdir(parents=True, exist_ok=True)
        icon_dest = get_installed_icon_path()
        icon_value = APP_ID
        if ICON_PATH.exists():
            icon_dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ICON_PATH, icon_dest)
            icon_value = str(icon_dest)

        exec_cmd = get_launch_command()
        content = (
            "[Desktop Entry]\n"
            "Type=Application\n"
            "Version=1.0\n"
            f"Name={APP_NAME}\n"
            "GenericName=WhatsApp Web Desktop\n"
            "Comment=Lightweight, fast, and privacy-focused WhatsApp Web client\n"
            f"Exec={exec_cmd} %U\n"
            f"Icon={icon_value}\n"
            "Terminal=false\n"
            "Categories=Network;InstantMessaging;Chat;\n"
            "Keywords=whatsapp;chat;messaging;walite;\n"
            f"StartupWMClass={APP_NAME}\n"
            "StartupNotify=true\n"
        )
        desktop_path.write_text(content, encoding="utf-8")
        os.chmod(desktop_path, 0o644)

        for cmd in (
            ["update-desktop-database", str(desktop_path.parent)],
            ["gtk-update-icon-cache", "-f", "-t", str(get_xdg_data_home() / "icons" / "hicolor")],
        ):
            try:
                subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            except Exception:
                pass
        return True
    except Exception as exc:
        print(f"[WaLite] Gagal memasang entri desktop: {exc}", file=sys.stderr)
        return False


def uninstall_desktop_integration() -> bool:
    """Remove launcher/icon/autostart without ever touching WhatsApp session data."""
    ok = True
    for target in (get_desktop_entry_path(), get_installed_icon_path(), get_autostart_path()):
        try:
            if target.exists():
                target.unlink()
        except Exception:
            ok = False
    return ok


def is_autostart_enabled() -> bool:
    return get_autostart_path().exists()


def set_autostart_enabled(enable: bool) -> bool:
    path = get_autostart_path()
    try:
        if enable:
            path.parent.mkdir(parents=True, exist_ok=True)
            icon_val = str(get_installed_icon_path()) if get_installed_icon_path().exists() else (
                str(ICON_PATH) if ICON_PATH.exists() else APP_ID
            )
            content = (
                "[Desktop Entry]\n"
                "Type=Application\n"
                f"Name={APP_NAME}\n"
                "Comment=Lightweight WhatsApp Desktop\n"
                f"Exec={get_launch_command()}\n"
                f"Icon={icon_val}\n"
                "Terminal=false\n"
                "X-GNOME-Autostart-enabled=true\n"
            )
            path.write_text(content, encoding="utf-8")
        elif path.exists():
            path.unlink()
        return True
    except Exception as exc:
        print(f"[WaLite] Gagal mengatur autostart: {exc}", file=sys.stderr)
        return False


# ---------------------------------------------------------------------------
# Pure Helpers: Call Detection, Semver, Trusted URLs, JS Escaping
# ---------------------------------------------------------------------------
def escape_js_str(text: str) -> str:
    return (
        (text or "")
        .replace("\\", "\\\\")
        .replace("'", "\\'")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
    )


def parse_semver(version_str: str) -> tuple[int, int, int]:
    cleaned = (version_str or "").strip().lstrip("vV")
    core = re.split(r"[-+]", cleaned, maxsplit=1)[0]
    parts = core.split(".")
    nums = []
    for idx in range(3):
        try:
            nums.append(int(parts[idx]) if idx < len(parts) else 0)
        except ValueError:
            nums.append(0)
    return (nums[0], nums[1], nums[2])


def is_newer_version(latest: str, current: str) -> bool:
    return parse_semver(latest) > parse_semver(current)


def is_trusted_release_url(url: str) -> bool:
    return (
        url.startswith("https://github.com/ridho-novianto/walite/")
        or url.startswith("https://objects.githubusercontent.com/")
        or url.startswith("https://release-assets.githubusercontent.com/")
    )


def is_call_end_or_missed(lower_body: str, lower_tag: str) -> bool:
    return (
        "missed" in lower_tag
        or "call_log" in lower_tag
        or "call-end" in lower_tag
        or "tak terjawab" in lower_body
        or "tidak terjawab" in lower_body
        or lower_body.startswith("missed")
        or "missed " in lower_body
        or "panggilan berakhir" in lower_body
        or "call ended" in lower_body
        or "ditolak" in lower_body
        or "declined" in lower_body
    )


def _starts_with_call_phrase(trimmed: str, phrase: str) -> bool:
    if not trimmed.startswith(phrase):
        return False
    rest = trimmed[len(phrase):].lstrip()
    return (
        not rest
        or rest.startswith("...")
        or rest.startswith("…")
        or rest.startswith("masuk")
        or rest.startswith("dari ")
        or rest.startswith("from ")
        or rest.startswith("berlangsung")
        or rest.startswith("sedang")
        or rest.startswith("started")
        or rest.startswith("incoming")
        or rest.startswith("(")
        or rest.startswith("-")
        or rest.startswith("·")
        or rest.startswith("•")
    )


def detect_incoming_call_label(title: str, body: str, tag: str) -> str | None:
    title_lower = (title or "").strip().lower()
    body_lower = (body or "").strip().lower()
    tag_lower = (tag or "").strip().lower()

    if is_call_end_or_missed(body_lower, tag_lower):
        return None

    trimmed_body = re.sub(r"^[^a-z0-9]+", "", body_lower).strip()

    tag_is_call = any(
        k in tag_lower
        for k in (
            "incoming-call", "incoming_call", "group-call", "group_call",
            "video-call", "video_call", "voice-call", "voice_call",
            "voip", "ringing", "call",
        )
    )

    explicit_phrases = (
        "panggilan suara masuk", "panggilan video masuk", "panggilan grup masuk",
        "panggilan suara grup masuk", "panggilan video grup masuk",
        "panggilan grup suara masuk", "panggilan grup video masuk",
        "panggilan whatsapp masuk", "panggilan masuk",
        "mengundang anda ke panggilan", "mengundang anda untuk bergabung ke panggilan",
        "mengundang ke panggilan", "sedang menelepon", "menelepon anda",
        "incoming voice call", "incoming video call", "incoming group call",
        "incoming group voice call", "incoming group video call",
        "incoming whatsapp call", "incoming call",
        "invited you to a call", "invited you to a group call",
        "invited you to a video call", "invited you to a voice call",
        "invited you to a group video call", "invited you to a group voice call",
        "invited you to join a call", "invited you to join a group call",
        "is calling you", "is video calling",
    )
    explicit_match = any(p in body_lower for p in explicit_phrases)

    short_phrases = (
        "panggilan video grup", "panggilan suara grup",
        "panggilan grup video", "panggilan grup suara",
        "panggilan video", "panggilan suara", "panggilan grup",
        "panggilan whatsapp", "panggilan berlangsung", "panggilan grup berlangsung",
        "group video call", "group voice call", "group call",
        "video call", "voice call", "whatsapp video call",
        "whatsapp voice call", "whatsapp call", "ongoing group call",
    )
    short_match = len(body_lower) <= 90 and any(
        _starts_with_call_phrase(trimmed_body, p) for p in short_phrases
    )

    if not tag_is_call and not explicit_match and not short_match:
        return None

    is_video = (
        "video" in body_lower
        or "video" in tag_lower
        or "panggilan video" in title_lower
        or "video call" in title_lower
    )
    is_group = (
        "grup" in body_lower
        or "group" in body_lower
        or "group" in tag_lower
        or "grup" in tag_lower
        or "@g.us" in tag_lower
    )

    if is_video and is_group:
        return "Panggilan Video Grup Masuk"
    if not is_video and is_group:
        return "Panggilan Suara Grup Masuk"
    if is_video:
        return "Panggilan Video Masuk"
    if "suara" in body_lower or "voice" in body_lower:
        return "Panggilan Suara Masuk"
    return "Panggilan WhatsApp Masuk"


_DOWNLOAD_CATEGORIES = {
    "Gambar": {
        "jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "ico",
        "heic", "heif", "avif", "tif", "tiff", "jfif",
    },
    "Dokumen": {
        "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
        "odt", "ods", "odp", "txt", "rtf", "csv", "md", "json",
        "xml", "epub", "pages", "numbers", "key",
    },
    "Video": {
        "mp4", "mkv", "mov", "avi", "webm", "wmv", "flv", "m4v",
        "3gp", "mpeg", "mpg", "ts",
    },
    "Audio": {
        "mp3", "wav", "ogg", "opus", "m4a", "aac", "flac", "wma",
        "amr", "mid", "midi",
    },
    "Arsip": {
        "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "tgz", "iso", "cab",
    },
}
_ID_DAYS = ("Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu", "Minggu")


def classify_download_category(filename: str) -> str:
    ext = Path(filename or "").suffix.lstrip(".").lower()
    for category, exts in _DOWNLOAD_CATEGORIES.items():
        if ext in exts:
            return category
    return "Lainnya"


def format_local_date_folder() -> str:
    now = datetime.datetime.now()
    day_name = _ID_DAYS[now.weekday()]
    return f"{now.strftime('%Y-%m-%d')} ({day_name})"


def build_organized_download_dir(base_downloads: Path, filename: str) -> Path:
    return base_downloads / "WaLite" / classify_download_category(filename) / format_local_date_folder()


def get_unique_download_path(directory: Path, filename: str) -> Path:
    safe_name = os.path.basename(filename or "").strip() or f"walite_download_{int(time.time())}.bin"
    candidate = directory / safe_name
    if not candidate.exists():
        return candidate
    stem = candidate.stem
    suffix = candidate.suffix
    counter = 1
    while True:
        alt = directory / f"{stem} ({counter}){suffix}"
        if not alt.exists():
            return alt
        counter += 1


def open_file_native(path_str: str):
    try:
        subprocess.Popen(
            ["xdg-open", path_str],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except Exception:
        pass


def open_folder_and_select(path_str: str):
    try:
        abs_path = str(Path(path_str).resolve())
        file_url = Path(abs_path).as_uri()
        res = subprocess.run(
            [
                "dbus-send", "--session", "--dest=org.freedesktop.FileManager1",
                "--type=method_call", "/org/freedesktop/FileManager1",
                "org.freedesktop.FileManager1.ShowItems",
                f"array:string:{file_url}", "string:",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
        )
        if res.returncode == 0:
            return
    except Exception:
        pass
    parent = str(Path(path_str).resolve().parent)
    open_file_native(parent)


# Handle CLI-only install/uninstall before booting Qt (fast, headless-safe)
if "--install" in sys.argv[1:]:
    ok = install_desktop_integration()
    print("[WaLite] Berhasil dipasang ke menu aplikasi Linux." if ok else "[WaLite] Gagal memasang entri desktop.")
    sys.exit(0 if ok else 1)

if "--uninstall" in sys.argv[1:]:
    ok = uninstall_desktop_integration()
    print("[WaLite] Entri menu aplikasi & autostart dihapus (data sesi tetap aman)." if ok else "[WaLite] Gagal menghapus entri desktop.")
    sys.exit(0 if ok else 1)

# Apply Chromium env tuning BEFORE loading QtWebEngine
_CHROMIUM_FLAGS = configure_linux_chromium_env()

from PyQt6.QtCore import (  # noqa: E402
    QEvent,
    QMetaType,
    QObject,
    QSettings,
    QStandardPaths,
    Qt,
    QTimer,
    QUrl,
    QVariant,
    pyqtSignal,
    pyqtSlot,
)
from PyQt6.QtDBus import (  # noqa: E402
    QDBusArgument,
    QDBusConnection,
    QDBusInterface,
    QDBusMessage,
    QDBusVariant,
)
from PyQt6.QtGui import (  # noqa: E402
    QAction,
    QColor,
    QDesktopServices,
    QFont,
    QIcon,
    QImage,
    QKeySequence,
    QPainter,
    QPainterPath,
    QPixmap,
    QShortcut,
)
from PyQt6.QtNetwork import QLocalServer, QLocalSocket  # noqa: E402
from PyQt6.QtWidgets import (  # noqa: E402
    QApplication,
    QFileDialog,
    QMainWindow,
    QMenu,
    QSystemTrayIcon,
)
from PyQt6.QtWebEngineCore import (  # noqa: E402
    QWebEngineDownloadRequest,
    QWebEngineNotification,
    QWebEnginePage,
    QWebEngineProfile,
    QWebEngineScript,
    QWebEngineSettings,
)
from PyQt6.QtWebEngineWidgets import QWebEngineView  # noqa: E402

DARK_BG_COLOR = QColor(17, 27, 33)


def is_allowed_internal_url(url: QUrl) -> bool:
    scheme = url.scheme().lower()
    if scheme in ("blob", "data", "about", "javascript", "filesystem"):
        return True
    if scheme in ("http", "https"):
        host = url.host().lower()
        if (
            host == "web.whatsapp.com"
            or host.endswith(".whatsapp.com")
            or host.endswith(".whatsapp.net")
            or host.endswith(".fbcdn.net")
            or host.endswith(".facebook.com")
            or host.endswith(".meta.com")
        ):
            return True
    return False


class WaWebEnginePage(QWebEnginePage):
    """Custom Chromium WebEnginePage handling navigation, permissions, and WaLite IPC."""

    def __init__(self, profile: QWebEngineProfile, window: "WaLiteMainWindow", parent: QObject = None):
        super().__init__(profile, parent)
        self.main_window = window
        self.setBackgroundColor(DARK_BG_COLOR)
        self.featurePermissionRequested.connect(self._handle_feature_permission)

    def _handle_feature_permission(self, security_origin: QUrl, feature: QWebEnginePage.Feature):
        host = security_origin.host().lower()
        if host == "web.whatsapp.com" or host.endswith(".whatsapp.com"):
            self.setFeaturePermission(
                security_origin,
                feature,
                QWebEnginePage.PermissionPolicy.PermissionGrantedByUser,
            )
        else:
            self.setFeaturePermission(
                security_origin,
                feature,
                QWebEnginePage.PermissionPolicy.PermissionDeniedByUser,
            )

    def javaScriptConsoleMessage(self, level, message, lineNumber, sourceID):
        if isinstance(message, str) and message.startswith(IPC_PREFIX):
            raw = message[len(IPC_PREFIX):]
            try:
                payload = json.loads(raw)
                action = str(payload.get("action") or "")
                params = payload.get("params") or {}
                if isinstance(params, dict):
                    str_params = {str(k): str(v) for k, v in params.items() if v is not None}
                    QTimer.singleShot(0, lambda a=action, p=str_params: self.main_window.handle_walite_action(a, p))
            except Exception:
                pass
            return
        # Silence noisy page logs in production unless WALITE_DEBUG=1
        if os.environ.get("WALITE_DEBUG") == "1":
            super().javaScriptConsoleMessage(level, message, lineNumber, sourceID)

    def acceptNavigationRequest(self, url: QUrl, nav_type: QWebEnginePage.NavigationType, is_main_frame: bool) -> bool:
        if url.scheme().lower() == "walite-action":
            action = url.host() or url.path().lstrip("/")
            query = urllib.parse.parse_qs(url.query(), keep_blank_values=True)
            params = {k: v[-1] for k, v in query.items() if v}
            QTimer.singleShot(0, lambda a=action, p=params: self.main_window.handle_walite_action(a, p))
            return False

        if is_allowed_internal_url(url):
            return True

        if url.scheme().lower() in ("http", "https", "mailto", "tel"):
            QDesktopServices.openUrl(url)
            return False

        return False

    def createWindow(self, window_type: QWebEnginePage.WebWindowType) -> QWebEnginePage:
        # Intercept external target="_blank" links safely without replacing main WhatsApp session
        popup = ExternalRedirectPage(self.profile(), self)
        return popup


class ExternalRedirectPage(QWebEnginePage):
    """Ephemeral page that opens target=_blank external links in the default OS browser."""

    def acceptNavigationRequest(self, url: QUrl, nav_type: QWebEnginePage.NavigationType, is_main_frame: bool) -> bool:
        if url.scheme().lower() in ("http", "https", "mailto", "tel") and not is_allowed_internal_url(url):
            QDesktopServices.openUrl(url)
        QTimer.singleShot(0, self.deleteLater)
        return False


class ZoomWheelFilter(QObject):
    """Intercepts Ctrl + Mouse Wheel for smooth native Chromium zooming."""

    def __init__(self, window: "WaLiteMainWindow"):
        super().__init__(window)
        self.window = window

    def eventFilter(self, watched: QObject, event: QEvent) -> bool:
        if event.type() == QEvent.Type.Wheel:
            if QApplication.keyboardModifiers() & Qt.KeyboardModifier.ControlModifier:
                delta = event.angleDelta().y()
                if delta > 0:
                    self.window.zoom_in()
                elif delta < 0:
                    self.window.zoom_out()
                return True
        return super().eventFilter(watched, event)


class DBusNotificationManager(QObject):
    """
    Native Linux FreeDesktop D-Bus Notifications Manager:
    - Messages: inline-reply (Quick Reply) + Click-to-Chat + Wayland activation token + circular avatar
    - Incoming Calls (Voice / Video / Group): urgency=2, Jawab / Tolak buttons, 35s CALL_SEQ watchdog
    - Downloads: Buka Berkas / Buka Folder actions
    """

    def __init__(self, window: "WaLiteMainWindow"):
        super().__init__(window)
        self.window = window
        self.bus = QDBusConnection.sessionBus()
        self.iface = QDBusInterface(
            "org.freedesktop.Notifications",
            "/org/freedesktop/Notifications",
            "org.freedesktop.Notifications",
            self.bus,
        )

        self.callbacks: dict[int, dict] = {}
        self.active_qt_notifs: dict[int, QWebEngineNotification] = {}
        self._activation_tokens: dict[int, str] = {}
        self._last_notif_dedup: tuple[str, float] | None = None
        self._last_reply_dedup: tuple[str, float] | None = None

        self.call_state = "idle"  # idle | ringing | answered
        self.call_seq = 0
        self.active_call_nid = 0
        self.last_caller_name = ""
        self.last_call_label = ""

        self._inline_reply_supported: bool | None = None

        for sig, sig_type, slot in (
            ("ActionInvoked", "us", self._on_action_invoked),
            ("ActivationToken", "us", self._on_activation_token),
            ("NotificationReplied", "us", self._on_notification_replied),
            ("NotificationClosed", "uu", self._on_notification_closed),
        ):
            self.bus.connect(
                "org.freedesktop.Notifications",
                "/org/freedesktop/Notifications",
                "org.freedesktop.Notifications",
                sig,
                sig_type,
                slot,
            )

    def supports_inline_reply(self) -> bool:
        if self._inline_reply_supported is not None:
            return self._inline_reply_supported
        try:
            reply = self.iface.call("GetCapabilities")
            if reply.type() == QDBusMessage.MessageType.ReplyMessage and reply.arguments():
                caps = reply.arguments()[0]
                self._inline_reply_supported = "inline-reply" in list(caps)
                return self._inline_reply_supported
        except Exception:
            pass
        self._inline_reply_supported = False
        return False

    def close_notification(self, nid: int):
        if nid <= 0:
            return
        try:
            nid_var = QVariant(nid)
            nid_var.convert(QMetaType(QMetaType.Type.UInt.value))
            self.iface.call("CloseNotification", nid_var)
        except Exception:
            pass
        self._cleanup_nid(nid)

    def _dbus_notify(
        self,
        replaces_id: int,
        summary: str,
        body: str,
        actions_list: list[str],
        urgency: int = 1,
        category: str = "im.received",
        expire_ms: int = 8000,
        icon_path: str | None = None,
        extra_hints: dict[str, object] | None = None,
    ) -> int:
        actions = QDBusArgument()
        actions.beginArray(QMetaType.Type.QString.value)
        for item in actions_list:
            actions.add(str(item))
        actions.endArray()

        hints = QDBusArgument()
        hints.beginMap(QMetaType.Type.QString.value, QMetaType.fromName(b"QDBusVariant").id())

        def add_hint(k: str, v):
            hints.beginMapEntry()
            hints.add(k)
            hints.add(QDBusVariant(v))
            hints.endMapEntry()

        urg_var = QVariant(int(urgency))
        urg_var.convert(QMetaType(QMetaType.Type.UChar.value))
        add_hint("urgency", urg_var)
        add_hint("desktop-entry", APP_ID)
        add_hint("category", category)

        resolved_icon = icon_path or (
            str(get_installed_icon_path()) if get_installed_icon_path().exists() else (
                str(ICON_PATH) if ICON_PATH.exists() else APP_ID
            )
        )
        if icon_path:
            add_hint("image-path", icon_path)
            add_hint("image_path", icon_path)

        if extra_hints:
            for hk, hv in extra_hints.items():
                add_hint(hk, hv)

        hints.endMap()

        rep_var = QVariant(int(replaces_id))
        rep_var.convert(QMetaType(QMetaType.Type.UInt.value))

        reply = self.iface.call(
            "Notify",
            APP_NAME,
            rep_var,
            resolved_icon,
            summary,
            body,
            actions,
            hints,
            int(expire_ms),
        )
        if reply.type() == QDBusMessage.MessageType.ReplyMessage and reply.arguments():
            return int(reply.arguments()[0])
        return 0

    def show_message_notification(
        self,
        notif_id: str,
        display_title: str,
        target_title: str,
        body: str,
        tag: str,
        icon_path: str | None = None,
        qt_notif: QWebEngineNotification | None = None,
    ):
        dedup_key = f"{target_title.strip()}:::{body.strip()}"
        now = time.monotonic()
        if self._last_notif_dedup and self._last_notif_dedup[0] == dedup_key and (now - self._last_notif_dedup[1]) < 12.0:
            return
        self._last_notif_dedup = (dedup_key, now)

        if not self.window.isActiveWindow():
            QApplication.alert(self.window, 0)

        allow_qr = self.window.quick_reply_enabled and tag != "missed-call" and self.supports_inline_reply()
        actions = ["default", "Buka Chat"]
        extra_hints: dict[str, object] = {}
        if allow_qr:
            actions.extend(["inline-reply", "Balas Cepat..."])
            extra_hints["x-kde-reply-placeholder-text"] = f"Balas pesan ke {display_title}..."
            extra_hints["x-kde-reply-submit-button-text"] = "Kirim"
            extra_hints["x-kde-reply-submit-button-icon-name"] = "document-send"

        nid = self._dbus_notify(
            0,
            display_title or "WhatsApp",
            body,
            actions,
            urgency=1,
            category="im.received",
            expire_ms=8000,
            icon_path=icon_path,
            extra_hints=extra_hints,
        )
        if nid > 0:
            self.callbacks[nid] = {
                "kind": "message",
                "notif_id": notif_id,
                "target_title": target_title,
                "tag": tag,
            }
            if qt_notif is not None:
                self.active_qt_notifs[nid] = qt_notif
                try:
                    qt_notif.closed.connect(lambda n=nid: self._cleanup_nid(n))
                except Exception:
                    pass

    def show_incoming_call(self, caller: str, call_label: str = "Panggilan WhatsApp Masuk"):
        clean_caller = (caller or "").strip() or "Kontak WhatsApp"
        clean_label = (call_label or "").strip() or "Panggilan WhatsApp Masuk"

        if self.call_state == "ringing":
            caller_improved = self.last_caller_name == "Kontak WhatsApp" and clean_caller != "Kontak WhatsApp"
            label_improved = self.last_call_label == "Panggilan WhatsApp Masuk" and clean_label != "Panggilan WhatsApp Masuk"
            if not (caller_improved or label_improved):
                return
            if caller_improved:
                self.last_caller_name = clean_caller
            if label_improved:
                self.last_call_label = clean_label
            seq = self.call_seq
        else:
            self.call_state = "ringing"
            self.call_seq += 1
            seq = self.call_seq
            self.last_caller_name = clean_caller
            self.last_call_label = clean_label

        if not self.window.isActiveWindow():
            QApplication.alert(self.window, 0)

        nid = self._dbus_notify(
            self.active_call_nid,
            self.last_caller_name,
            self.last_call_label,
            ["accept_call", "Jawab", "decline_call", "Tolak", "default", "Buka WaLite"],
            urgency=2,
            category="call.incoming",
            expire_ms=35000,
        )
        if nid > 0:
            self.active_call_nid = nid
            self.callbacks[nid] = {"kind": "call"}

        # 35-second timeout watchdog guarded by call_seq
        caller_wd = self.last_caller_name
        QTimer.singleShot(35000, lambda s=seq, c=caller_wd: self._on_call_timeout(s, c))

    def _on_call_timeout(self, seq: int, caller: str):
        if self.call_state == "ringing" and self.call_seq == seq:
            self.call_state = "idle"
            self.close_call_notification()
            self.show_message_notification("0", caller, caller, "Panggilan tak terjawab", "missed-call")

    def close_call_notification(self):
        nid = self.active_call_nid
        self.active_call_nid = 0
        if nid > 0:
            self.close_notification(nid)

    def mark_call_state(self, new_state: str):
        self.call_seq += 1
        self.call_state = new_state
        self.close_call_notification()

    def show_download_finished(self, file_path: Path):
        p_str = str(file_path)
        nid = self._dbus_notify(
            0,
            "Berkas Tersimpan",
            file_path.name,
            ["open_file", "Buka Berkas", "open_folder", "Buka Folder", "default", "Buka Berkas"],
            urgency=1,
            category="transfer.complete",
            expire_ms=10000,
        )
        if nid > 0:
            self.callbacks[nid] = {"kind": "download", "path": p_str}

    def present_qt_notification(self, notif: QWebEngineNotification):
        """Fallback presenter if a ServiceWorker Web Notification bypasses JS polyfill."""
        notif.setParent(self)
        title = (notif.title() or "WhatsApp").strip()
        body = (notif.message() or "").strip()
        tag = notif.tag() or ""
        call_label = detect_incoming_call_label(title, body, tag)
        if call_label:
            self.show_incoming_call(title, call_label)
            return
        icon_path = self._render_avatar(notif.icon(), title)
        self.show_message_notification("sw_0", title, title, body, tag, icon_path=icon_path, qt_notif=notif)

    def _cleanup_nid(self, nid: int):
        self.callbacks.pop(nid, None)
        self.active_qt_notifs.pop(nid, None)
        self._activation_tokens.pop(nid, None)
        if self.active_call_nid == nid:
            self.active_call_nid = 0

    @pyqtSlot("uint", str)
    def _on_activation_token(self, nid: int, token: str):
        self._activation_tokens[int(nid)] = str(token)

    @pyqtSlot("uint", str)
    def _on_action_invoked(self, nid: int, action: str):
        nid = int(nid)
        action = str(action)
        token = self._activation_tokens.pop(nid, None)
        meta = self.callbacks.get(nid)
        if not meta:
            return

        kind = meta.get("kind")
        if kind == "call":
            if action == "accept_call":
                self.window.handle_walite_action("accept-call", {})
            elif action == "decline_call":
                self.window.handle_walite_action("decline-call", {})
            else:
                self.window.activate_from_notification(token)
            self._cleanup_nid(nid)
            return

        if kind == "download":
            path_str = meta.get("path", "")
            if path_str and Path(path_str).exists():
                if action == "open_folder":
                    open_folder_and_select(path_str)
                else:
                    open_file_native(path_str)
            self._cleanup_nid(nid)
            return

        if kind == "message":
            self.window.activate_from_notification(token)
            qt_n = self.active_qt_notifs.get(nid)
            if qt_n:
                try:
                    qt_n.click()
                except Exception:
                    pass
            js = (
                "if(typeof window.__walite_on_notif_click==='function') "
                f"window.__walite_on_notif_click('{escape_js_str(meta.get('notif_id', '0'))}',"
                f"'{escape_js_str(meta.get('target_title', ''))}',"
                f"'{escape_js_str(meta.get('tag', ''))}');"
            )
            self.window.eval_js(js)
            self._cleanup_nid(nid)

    @pyqtSlot("uint", str)
    def _on_notification_replied(self, nid: int, reply_text: str):
        nid = int(nid)
        trimmed = (reply_text or "").strip()
        meta = self.callbacks.get(nid)
        if not meta or meta.get("kind") != "message" or not trimmed:
            return

        dedup_key = f"{meta.get('notif_id', '0')}:{meta.get('target_title', '')}:{trimmed}"
        now = time.monotonic()
        if self._last_reply_dedup and self._last_reply_dedup[0] == dedup_key and (now - self._last_reply_dedup[1]) < 5.0:
            return
        self._last_reply_dedup = (dedup_key, now)

        js = (
            "if(typeof window.__walite_send_inline_reply==='function') "
            f"window.__walite_send_inline_reply('{escape_js_str(meta.get('notif_id', '0'))}',"
            f"'{escape_js_str(meta.get('target_title', ''))}',"
            f"'{escape_js_str(meta.get('tag', ''))}',"
            f"'{escape_js_str(trimmed)}');"
        )
        self.window.eval_js(js)
        self._cleanup_nid(nid)

    @pyqtSlot("uint", "uint")
    def _on_notification_closed(self, nid: int, _reason: int):
        self._cleanup_nid(int(nid))

    def _render_avatar(self, img: QImage, title: str) -> str | None:
        if not img or img.isNull() or img.width() == 0:
            return None
        try:
            tmp_dir = get_xdg_data_home() / APP_ID / "avatars"
            tmp_dir.mkdir(parents=True, exist_ok=True)
            clean_title = "".join(c for c in title if c.isalnum() or c in (" ", "_", "-")).strip() or "avatar"
            avatar_path = tmp_dir / f"{clean_title}.png"

            size = min(img.width(), img.height())
            circle = QImage(size, size, QImage.Format.Format_ARGB32)
            circle.fill(Qt.GlobalColor.transparent)
            painter = QPainter(circle)
            painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
            clip = QPainterPath()
            clip.addEllipse(0, 0, size, size)
            painter.setClipPath(clip)
            painter.drawImage(0, 0, img)
            painter.end()

            if circle.save(str(avatar_path), "PNG"):
                return str(avatar_path)
        except Exception:
            pass
        return None


class PdfViewerWindow(QMainWindow):
    """Lightweight in-app Chromium PDF viewer window (opened when openInAppPdf=true)."""

    def __init__(self, profile: QWebEngineProfile, parent=None):
        super().__init__(parent)
        self.resize(1024, 768)
        self.setMinimumSize(600, 450)
        self.view = QWebEngineView(self)
        self.view.setStyleSheet("background-color: #161717;")
        page = QWebEnginePage(profile, self.view)
        self.view.setPage(page)
        self.setCentralWidget(self.view)
        QShortcut(QKeySequence("Escape"), self, self.close)

    def open_pdf(self, file_path: Path):
        self.setWindowTitle(f"{APP_NAME} - {file_path.name}")
        self.view.setUrl(QUrl.fromLocalFile(str(file_path.resolve())))
        self.show()
        self.raise_()
        self.activateWindow()


class WaLiteMainWindow(QMainWindow):
    """Main WaLite Linux Window (Chromium QtWebEngine + full v0.2.0 action router)."""

    eval_requested = pyqtSignal(str)
    quit_requested = pyqtSignal()

    def __init__(self, profile: QWebEngineProfile):
        super().__init__()
        self.profile = profile
        self.really_quitting = False
        self.settings = QSettings(APP_ID, APP_NAME)

        # Runtime settings synced with wa-privacy-settings.js
        self.always_ask_save_as = False
        self.show_download_notif = True
        self.open_inapp_pdf = False
        self.quick_reply_enabled = True
        self.auto_update_enabled = True

        self.last_save_dir: Path | None = None
        self.last_download_path: Path | None = None
        self.allowed_download_paths: set[str] = set()
        self._active_downloads: list[QWebEngineDownloadRequest] = []
        self._cached_release: dict | None = None
        self._pdf_window: PdfViewerWindow | None = None

        self.eval_requested.connect(self._exec_eval_js)
        self.quit_requested.connect(self._action_quit)

        self.setWindowTitle(APP_NAME)
        self.setMinimumSize(680, 500)

        saved_geom = self.settings.value("geometry")
        if saved_geom:
            self.restoreGeometry(saved_geom)
        else:
            self.resize(1024, 768)

        self.base_icon = QIcon(str(ICON_PATH)) if ICON_PATH.exists() else QIcon()
        if not self.base_icon.isNull():
            self.setWindowIcon(self.base_icon)

        # Chromium WebView with zero white-flash dark background
        self.web_view = QWebEngineView(self)
        self.web_view.setStyleSheet("background-color: #111b21;")
        self.web_page = WaWebEnginePage(self.profile, self, self.web_view)
        self.web_view.setPage(self.web_page)
        self.setCentralWidget(self.web_view)

        # Restore saved zoom factor
        saved_zoom = self.settings.value("zoom_factor", 1.0, type=float)
        if 0.5 <= saved_zoom <= 2.0:
            self.web_view.setZoomFactor(saved_zoom)

        # Sync OS autostart state into Settings UI after page load
        self.web_view.loadFinished.connect(self._on_load_finished)

        # Ctrl + Mouse Wheel Zoom
        self.zoom_filter = ZoomWheelFilter(self)
        self.web_view.installEventFilter(self.zoom_filter)
        if self.web_view.focusProxy():
            self.web_view.focusProxy().installEventFilter(self.zoom_filter)

        # Downloads
        self.profile.downloadRequested.connect(self._handle_download_requested)

        # Notifications
        self.notif_manager = DBusNotificationManager(self)
        self.profile.setNotificationPresenter(self.notif_manager.present_qt_notification)

        # System Tray
        self._setup_tray()

        # Auto-create Linux Application Menu shortcut (.desktop) on first run (1:1 with Windows Start Menu shortcut)
        self._ensure_desktop_shortcut()

        # Keyboard Shortcuts (100% identical to Windows + Linux desktop standards)
        QShortcut(QKeySequence("Ctrl+H"), self, self._open_settings_modal)
        QShortcut(QKeySequence("Alt+Z"), self, self._toggle_privacy_master)
        QShortcut(QKeySequence("Alt+X"), self, self._trigger_lock_screen)
        QShortcut(QKeySequence("Ctrl+Alt+C"), self, self._toggle_compact_chat)
        QShortcut(QKeySequence("F11"), self, self._toggle_fullscreen)
        QShortcut(QKeySequence("Ctrl+Q"), self, self._action_quit)
        QShortcut(QKeySequence("Ctrl+W"), self, self.hide)
        QShortcut(QKeySequence("Ctrl+R"), self, self.web_view.reload)
        QShortcut(QKeySequence("F5"), self, self.web_view.reload)
        QShortcut(QKeySequence("Ctrl+Shift+R"), self, self._hard_reload)
        QShortcut(QKeySequence("Ctrl+="), self, self.zoom_in)
        QShortcut(QKeySequence("Ctrl++"), self, self.zoom_in)
        QShortcut(QKeySequence("Ctrl+-"), self, self.zoom_out)
        QShortcut(QKeySequence("Ctrl+0"), self, self.zoom_reset)

        self.web_view.setUrl(QUrl(TARGET_URL))

    def eval_js(self, code: str):
        self.eval_requested.emit(code)

    @pyqtSlot(str)
    def _exec_eval_js(self, code: str):
        if self.web_page is not None:
            self.web_page.runJavaScript(code)

    def _on_load_finished(self, ok: bool):
        if ok:
            enabled = "true" if is_autostart_enabled() else "false"
            self.eval_js(
                f"if(typeof window.__walite_sync_host_settings==='function') "
                f"window.__walite_sync_host_settings({{autoStart:{enabled}}});"
            )

    def _open_settings_modal(self):
        self.eval_js("if(typeof window.waliteOpenSettings==='function') window.waliteOpenSettings();")

    def _toggle_privacy_master(self):
        self.eval_js("if(typeof window.waliteTogglePrivacy==='function') window.waliteTogglePrivacy();")

    def _trigger_lock_screen(self):
        self.eval_js("if(typeof window.waliteTriggerLock==='function') window.waliteTriggerLock();")

    def _toggle_compact_chat(self):
        self.eval_js("if(typeof window.waliteToggleCompactChat==='function') window.waliteToggleCompactChat();")

    def _ensure_desktop_shortcut(self):
        """Automatically create/refresh Linux Application Menu shortcut unless user opted out."""
        if self.settings.value("desktop_shortcut_optout", False, type=bool):
            return
        desktop_path = get_desktop_entry_path()
        expected_exec = f"Exec={get_launch_command()} %U"
        need_write = not desktop_path.exists()
        if not need_write:
            try:
                need_write = expected_exec not in desktop_path.read_text(encoding="utf-8")
            except OSError:
                need_write = True
        if need_write:
            install_desktop_integration()
            if hasattr(self, "desktop_install_action"):
                self.desktop_install_action.setText(self._desktop_install_label())

    def _toggle_fullscreen(self):
        if self.isFullScreen():
            self.showNormal()
        else:
            self.showFullScreen()

    def set_zoom_level(self, level: float):
        clamped = max(0.5, min(2.0, round(float(level), 2)))
        self.web_view.setZoomFactor(clamped)
        self.settings.setValue("zoom_factor", clamped)
        self.eval_js(
            f"if(typeof window.waliteSyncZoomDisplay==='function') window.waliteSyncZoomDisplay({clamped});"
        )

    def zoom_in(self):
        self.set_zoom_level(self.web_view.zoomFactor() + 0.1)

    def zoom_out(self):
        self.set_zoom_level(self.web_view.zoomFactor() - 0.1)

    def zoom_reset(self):
        self.set_zoom_level(1.0)

    def _hard_reload(self):
        # Clears HTTP cache only — NEVER touches IndexedDB/LocalStorage/Cookies (session stays logged in!)
        self.profile.clearHttpCache()
        self.web_view.reload()

    def _create_badged_tray_icon(self, count: int) -> QIcon:
        if count <= 0 or self.base_icon.isNull():
            return self.base_icon
        pix = self.base_icon.pixmap(64, 64)
        if pix.isNull():
            return self.base_icon
        canvas = QPixmap(pix)
        painter = QPainter(canvas)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
        painter.setBrush(QColor(0, 168, 132))
        painter.setPen(QColor(17, 27, 33))
        painter.drawEllipse(30, 30, 32, 32)
        painter.setPen(QColor(255, 255, 255))
        font = QFont()
        font.setBold(True)
        font.setPixelSize(18 if count <= 9 else 15)
        painter.setFont(font)
        painter.drawText(30, 30, 32, 32, Qt.AlignmentFlag.AlignCenter, str(count) if count <= 9 else "9+")
        painter.end()
        return QIcon(canvas)

    def _setup_tray(self):
        if not QSystemTrayIcon.isSystemTrayAvailable():
            self.tray_icon = None
            return

        self.tray_icon = QSystemTrayIcon(self.base_icon, self)
        self.tray_icon.setToolTip(f"{APP_NAME} - WhatsApp Web")

        menu = QMenu(self)

        show_act = QAction("Buka WaLite", self)
        show_act.triggered.connect(self.show_and_activate)
        menu.addAction(show_act)

        settings_act = QAction("Pengaturan (Ctrl+H)", self)
        settings_act.triggered.connect(lambda: (self.show_and_activate(), self._open_settings_modal()))
        menu.addAction(settings_act)

        reload_act = QAction("Muat Ulang", self)
        reload_act.triggered.connect(self.web_view.reload)
        menu.addAction(reload_act)

        menu.addSeparator()

        self.autostart_action = QAction("Jalankan Saat Linux Menyala", self)
        self.autostart_action.setCheckable(True)
        self.autostart_action.setChecked(is_autostart_enabled())
        self.autostart_action.triggered.connect(self._on_tray_toggle_autostart)
        menu.addAction(self.autostart_action)

        self.desktop_install_action = QAction(self._desktop_install_label(), self)
        self.desktop_install_action.triggered.connect(self._on_tray_toggle_desktop_install)
        menu.addAction(self.desktop_install_action)

        menu.addSeparator()

        quit_act = QAction("Keluar", self)
        quit_act.triggered.connect(self._action_quit)
        menu.addAction(quit_act)

        self.tray_icon.setContextMenu(menu)
        self.tray_icon.activated.connect(self._on_tray_activated)
        self.tray_icon.show()

    def _desktop_install_label(self) -> str:
        return "Hapus dari Menu Aplikasi" if is_desktop_installed() else "Pasang ke Menu Aplikasi"

    def _on_tray_toggle_autostart(self, checked: bool):
        set_autostart_enabled(bool(checked))
        self.eval_js(
            f"if(typeof window.__walite_sync_host_settings==='function') "
            f"window.__walite_sync_host_settings({{autoStart:{'true' if checked else 'false'}}});"
        )

    def _on_tray_toggle_desktop_install(self):
        if is_desktop_installed():
            self.settings.setValue("desktop_shortcut_optout", True)
            uninstall_desktop_integration()
            msg = "Entri menu aplikasi WaLite telah dihapus (data sesi tetap aman)."
        else:
            self.settings.setValue("desktop_shortcut_optout", False)
            ok = install_desktop_integration()
            msg = "WaLite berhasil dipasang ke Menu Aplikasi Linux!" if ok else "Gagal memasang ke Menu Aplikasi."
        self.desktop_install_action.setText(self._desktop_install_label())
        if self.tray_icon:
            self.tray_icon.showMessage(APP_NAME, msg, QSystemTrayIcon.MessageIcon.Information, 3000)

    def _on_tray_activated(self, reason: QSystemTrayIcon.ActivationReason):
        if reason in (
            QSystemTrayIcon.ActivationReason.Trigger,
            QSystemTrayIcon.ActivationReason.DoubleClick,
        ):
            if self.isVisible() and not self.isMinimized():
                self.hide()
            else:
                self.show_and_activate()

    def show_and_activate(self):
        self.show()
        if self.isMinimized():
            self.showNormal()
        self.raise_()
        self.activateWindow()
        self.web_view.setFocus()

    def activate_from_notification(self, token: str | None = None):
        if token:
            os.environ["XDG_ACTIVATION_TOKEN"] = token
        self.show_and_activate()
        if token:
            os.environ.pop("XDG_ACTIVATION_TOKEN", None)

    # -----------------------------------------------------------------------
    # Downloads (1:1 with Windows Classic Glass Modal / Save As / In-App PDF)
    # -----------------------------------------------------------------------
    def _handle_download_requested(self, download: QWebEngineDownloadRequest):
        dl_dir_str = QStandardPaths.writableLocation(QStandardPaths.StandardLocation.DownloadLocation)
        dl_dir = Path(dl_dir_str) if dl_dir_str else (Path.home() / "Downloads")
        suggested = download.suggestedFileName()
        organized_dir = build_organized_download_dir(dl_dir, suggested)
        try:
            organized_dir.mkdir(parents=True, exist_ok=True)
            target_dir = organized_dir
        except OSError:
            dl_dir.mkdir(parents=True, exist_ok=True)
            target_dir = dl_dir

        target_path = get_unique_download_path(target_dir, suggested)
        download.setDownloadDirectory(str(target_path.parent))
        download.setDownloadFileName(target_path.name)

        self._active_downloads.append(download)
        download.stateChanged.connect(
            lambda st, d=download, p=target_path: self._on_download_state_changed(st, d, p)
        )
        download.accept()

    def _on_download_state_changed(
        self,
        state: QWebEngineDownloadRequest.DownloadState,
        download: QWebEngineDownloadRequest,
        target_path: Path,
    ):
        if state not in (
            QWebEngineDownloadRequest.DownloadState.DownloadCompleted,
            QWebEngineDownloadRequest.DownloadState.DownloadCancelled,
            QWebEngineDownloadRequest.DownloadState.DownloadInterrupted,
        ):
            return

        if download in self._active_downloads:
            self._active_downloads.remove(download)

        self.eval_js("if(typeof window.waliteCloseStuckPdfOverlay==='function') window.waliteCloseStuckPdfOverlay();")

        if state != QWebEngineDownloadRequest.DownloadState.DownloadCompleted or not target_path.exists():
            return

        resolved = str(target_path.resolve())
        self.last_download_path = target_path
        self.allowed_download_paths.add(resolved)

        is_pdf = target_path.suffix.lower() == ".pdf"
        if is_pdf and self.open_inapp_pdf:
            self._open_in_app_pdf(target_path)
            return

        if self.always_ask_save_as:
            self._prompt_save_as(target_path, move_source=True)
            return

        fsize = target_path.stat().st_size if target_path.exists() else 0
        self.eval_js(
            "if(typeof window.waliteShowDownloadModal==='function') "
            f"window.waliteShowDownloadModal('{escape_js_str(target_path.name)}','{escape_js_str(resolved)}',{fsize});"
        )

    def _open_in_app_pdf(self, file_path: Path):
        if self._pdf_window is None:
            self._pdf_window = PdfViewerWindow(self.profile, None)
        self._pdf_window.open_pdf(file_path)

    def _prompt_save_as(self, src: Path, move_source: bool):
        init_dir = self.last_save_dir if (self.last_save_dir and self.last_save_dir.is_dir()) else src.parent
        initial = str(init_dir / src.name)
        chosen, _ = QFileDialog.getSaveFileName(self, "Simpan Berkas Sebagai...", initial, "Semua Berkas (*.*)")
        if not chosen:
            if move_source:
                fsize = src.stat().st_size if src.exists() else 0
                self.eval_js(
                    "if(typeof window.waliteShowDownloadModal==='function') "
                    f"window.waliteShowDownloadModal('{escape_js_str(src.name)}','{escape_js_str(str(src.resolve()))}',{fsize});"
                )
            else:
                self.eval_js("var s=document.getElementById('walite-dl-status');if(s)s.textContent='Penyimpanan dibatalkan.';")
            return

        dest = Path(chosen)
        self.last_save_dir = dest.parent
        try:
            if src.resolve() != dest.resolve():
                if move_source:
                    shutil.move(str(src), str(dest))
                else:
                    shutil.copy2(str(src), str(dest))
            self.last_download_path = dest
            self.allowed_download_paths.add(str(dest.resolve()))
            self.eval_js("if(typeof window.waliteCloseDownloadModal==='function') window.waliteCloseDownloadModal();")
            if self.show_download_notif:
                self.notif_manager.show_download_finished(dest)
        except Exception as exc:
            print(f"[WaLite] Gagal menyimpan berkas: {exc}", file=sys.stderr)

    # -----------------------------------------------------------------------
    # GitHub Releases Auto-Updater (Atomic AppImage Replacement)
    # -----------------------------------------------------------------------
    def _check_github_update(self, manual: bool):
        def worker():
            try:
                req = urllib.request.Request(
                    GITHUB_RELEASES_API,
                    headers={
                        "Accept": "application/vnd.github+json",
                        "User-Agent": f"WaLite/{APP_VERSION}",
                    },
                )
                with urllib.request.urlopen(req, timeout=12) as resp:
                    data = json.loads(resp.read().decode("utf-8"))

                tag = str(data.get("tag_name") or "")
                body = str(data.get("body") or "")
                html_url = str(data.get("html_url") or GITHUB_RELEASES_HTML)
                has_update = bool(tag) and is_newer_version(tag, APP_VERSION)

                dl_url = ""
                asset_name = ""
                assets = data.get("assets") or []
                for ext in (".appimage", ".deb", ".tar.gz"):
                    for asset in assets:
                        name = str(asset.get("name") or "")
                        url = str(asset.get("browser_download_url") or "")
                        if name.lower().endswith(ext) and is_trusted_release_url(url):
                            asset_name = name
                            dl_url = url
                            break
                    if dl_url:
                        break

                self._cached_release = {
                    "downloadUrl": dl_url,
                    "assetName": asset_name,
                    "htmlUrl": html_url if is_trusted_release_url(html_url) else GITHUB_RELEASES_HTML,
                }
                payload = {
                    "ok": True,
                    "manual": manual,
                    "currentVersion": APP_VERSION,
                    "latestVersion": tag,
                    "hasUpdate": has_update,
                    "notes": body[:600],
                    "htmlUrl": self._cached_release["htmlUrl"],
                    "downloadUrl": dl_url,
                    "assetName": asset_name,
                }
            except Exception:
                payload = {
                    "ok": False,
                    "manual": manual,
                    "currentVersion": APP_VERSION,
                    "hasUpdate": False,
                    "error": "Gagal terhubung ke GitHub",
                }
            self.eval_js(
                f"if(typeof window.__walite_on_update_result==='function') "
                f"window.__walite_on_update_result({json.dumps(payload)});"
            )

        threading.Thread(target=worker, daemon=True).start()

    def _install_cached_update(self):
        rel = self._cached_release
        if not rel or not rel.get("downloadUrl") or not is_trusted_release_url(rel["downloadUrl"]):
            open_file_native(GITHUB_RELEASES_HTML)
            return

        dl_url = rel["downloadUrl"]
        raw_name = rel.get("assetName") or "WaLite-Update.AppImage"
        clean_name = "".join(c for c in raw_name if c.isalnum() or c in (".", "_", "-")) or "WaLite-Update.AppImage"
        html_url = rel.get("htmlUrl") or GITHUB_RELEASES_HTML

        def send_status(status: str, msg: str):
            self.eval_js(
                "if(typeof window.__walite_on_update_status==='function') "
                f"window.__walite_on_update_status('{escape_js_str(status)}','{escape_js_str(msg)}');"
            )

        def worker():
            send_status("downloading", "Mengunduh pembaruan WaLite...")
            appimage_env = os.environ.get("APPIMAGE", "").strip()
            is_appimage_asset = clean_name.lower().endswith(".appimage")

            if appimage_env and is_appimage_asset:
                target_file = Path(appimage_env).resolve()
                staging_path = target_file.parent / f".{target_file.name}.update.tmp"
            else:
                dl_dir_str = QStandardPaths.writableLocation(QStandardPaths.StandardLocation.DownloadLocation)
                dl_dir = Path(dl_dir_str) if dl_dir_str else Path(tempfile.gettempdir())
                dl_dir.mkdir(parents=True, exist_ok=True)
                target_file = None
                staging_path = dl_dir / clean_name

            try:
                req = urllib.request.Request(dl_url, headers={"User-Agent": f"WaLite/{APP_VERSION}"})
                with urllib.request.urlopen(req, timeout=180) as resp, open(staging_path, "wb") as out:
                    shutil.copyfileobj(resp, out, length=262144)

                if staging_path.stat().st_size < 100_000:
                    raise ValueError("Berkas pembaruan tidak valid")

                os.chmod(staging_path, staging_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
                send_status("installing", "Memasang pembaruan & memulai ulang WaLite...")

                if target_file is not None:
                    # Atomic rename avoids Linux ETXTBSY when replacing a running AppImage!
                    os.replace(staging_path, target_file)
                    subprocess.Popen([str(target_file)], start_new_session=True)
                    time.sleep(0.25)
                    self.quit_requested.emit()
                else:
                    open_folder_and_select(str(staging_path))
                    send_status("ok", "Berkas pembaruan siap di folder unduhan.")
            except Exception:
                try:
                    if staging_path.exists():
                        staging_path.unlink()
                except Exception:
                    pass
                send_status("error", "Gagal mengunduh pembaruan. Membuka halaman rilis...")
                open_file_native(html_url)

        threading.Thread(target=worker, daemon=True).start()

    # -----------------------------------------------------------------------
    # Unified WaLite Action Router (1:1 with src-tauri/src/main.rs)
    # -----------------------------------------------------------------------
    def handle_walite_action(self, action: str, params: dict[str, str]):
        if action == "notify":
            notif_id = params.get("notifId", "0")
            title = params.get("title", "")
            raw_title = params.get("rawTitle", title)
            body = params.get("body", "")
            tag = params.get("tag", "")
            source = params.get("source", "")
            if source != "wa_msg":
                call_label = detect_incoming_call_label(raw_title, body, tag)
                if call_label:
                    self.notif_manager.show_incoming_call(raw_title or "Kontak WhatsApp", call_label)
                    return
                if (
                    self.notif_manager.call_state == "ringing"
                    and self.notif_manager.last_caller_name
                    and raw_title.strip().lower() == self.notif_manager.last_caller_name.lower()
                    and tag != "missed-call"
                ):
                    return
            self.notif_manager.show_message_notification(notif_id, title, raw_title, body, tag)

        elif action == "open-chat":
            self.show_and_activate()
            js = (
                "if(typeof window.__walite_on_notif_click==='function') "
                f"window.__walite_on_notif_click('{escape_js_str(params.get('notifId', '0'))}',"
                f"'{escape_js_str(params.get('title', ''))}',"
                f"'{escape_js_str(params.get('tag', ''))}');"
            )
            self.eval_js(js)

        elif action == "badge":
            try:
                count = int(params.get("count", "0"))
            except ValueError:
                count = 0
            if count > 0:
                self.setWindowTitle(f"({count}) {APP_NAME}")
                if self.tray_icon:
                    self.tray_icon.setIcon(self._create_badged_tray_icon(count))
                    self.tray_icon.setToolTip(f"({count}) {APP_NAME} - WhatsApp Web")
                if not self.isActiveWindow():
                    QApplication.alert(self, 0)
            else:
                self.setWindowTitle(APP_NAME)
                if self.tray_icon:
                    self.tray_icon.setIcon(self.base_icon)
                    self.tray_icon.setToolTip(f"{APP_NAME} - WhatsApp Web")

        elif action == "incoming-call":
            caller = params.get("caller", "Kontak WhatsApp")
            call_label = params.get("callLabel", "").strip()
            if not call_label:
                is_video = params.get("isVideo") == "true"
                is_group = params.get("isGroup") == "true"
                call_label = (
                    "Panggilan Video Grup Masuk" if (is_video and is_group) else
                    "Panggilan Suara Grup Masuk" if is_group else
                    "Panggilan Video Masuk" if is_video else
                    "Panggilan WhatsApp Masuk"
                )
            self.notif_manager.show_incoming_call(caller, call_label)

        elif action in ("close-call-toast", "close-call-popup"):
            self.notif_manager.mark_call_state("idle")

        elif action == "call-status":
            active = params.get("active") == "true"
            self.notif_manager.mark_call_state("answered" if active else "idle")

        elif action == "accept-call":
            self.notif_manager.mark_call_state("answered")
            self.show_and_activate()
            self.eval_js("if(typeof window.__walite_accept_call==='function') window.__walite_accept_call();")

        elif action == "decline-call":
            self.notif_manager.mark_call_state("idle")
            self.eval_js("if(typeof window.__walite_decline_call==='function') window.__walite_decline_call();")

        elif action == "set-setting":
            key = params.get("key", "")
            val = params.get("val", "") in ("true", "1")
            if key == "saveAs":
                self.always_ask_save_as = val
            elif key == "downloadNotif":
                self.show_download_notif = val
            elif key == "openInAppPdf":
                self.open_inapp_pdf = val
            elif key == "quickReply":
                self.quick_reply_enabled = val
            elif key == "autoUpdate":
                self.auto_update_enabled = val
            elif key == "autoStart":
                set_autostart_enabled(val)
                if hasattr(self, "autostart_action"):
                    self.autostart_action.setChecked(val)

        elif action == "set-zoom":
            try:
                self.set_zoom_level(float(params.get("level", "1.0")))
            except ValueError:
                pass

        elif action == "save-as-copy":
            raw_path = params.get("path", "")
            if raw_path:
                resolved = str(Path(raw_path).resolve())
                if resolved in self.allowed_download_paths and Path(resolved).exists():
                    self._prompt_save_as(Path(resolved), move_source=False)

        elif action == "open-file":
            raw_path = params.get("path", "")
            if raw_path:
                resolved = str(Path(raw_path).resolve())
                if resolved in self.allowed_download_paths and Path(resolved).exists():
                    open_file_native(resolved)

        elif action == "open-folder":
            raw_path = params.get("path", "")
            if raw_path:
                resolved = str(Path(raw_path).resolve())
                if resolved in self.allowed_download_paths and Path(resolved).exists():
                    open_folder_and_select(resolved)

        elif action == "open-pdf-viewer":
            raw_path = params.get("path", "")
            if raw_path:
                resolved = str(Path(raw_path).resolve())
                if resolved in self.allowed_download_paths and Path(resolved).exists():
                    self._open_in_app_pdf(Path(resolved))
            elif self.last_download_path and self.last_download_path.exists():
                self._open_in_app_pdf(self.last_download_path)

        elif action == "close-pdf-viewer":
            if self._pdf_window is not None:
                self._pdf_window.close()

        elif action == "check-update":
            manual = params.get("manual") == "true"
            if manual or self.auto_update_enabled:
                self._check_github_update(manual)

        elif action == "install-update":
            self._install_cached_update()

        elif action == "quit":
            self._action_quit()

    def _action_quit(self):
        self.really_quitting = True
        self.settings.setValue("geometry", self.saveGeometry())
        self.settings.setValue("zoom_factor", self.web_view.zoomFactor())
        self.settings.sync()
        if self._pdf_window is not None:
            self._pdf_window.close()
        # Cleanly release WebEnginePage before QApplication exits so IndexedDB/LevelDB flushes safely
        try:
            self.web_view.setPage(None)
            self.web_page.deleteLater()
        except Exception:
            pass
        QApplication.quit()

    def closeEvent(self, event):
        self.settings.setValue("geometry", self.saveGeometry())
        self.settings.setValue("zoom_factor", self.web_view.zoomFactor())
        if not self.really_quitting and self.tray_icon and self.tray_icon.isVisible():
            event.ignore()
            self.hide()
            if not getattr(self, "_tray_notified", False):
                self._tray_notified = True
                self.tray_icon.showMessage(
                    APP_NAME,
                    "WaLite tetap berjalan di latar belakang.",
                    QSystemTrayIcon.MessageIcon.Information,
                    2000,
                )
        else:
            event.accept()
            if not self.really_quitting:
                self._action_quit()


def _insert_user_script(profile: QWebEngineProfile, name: str, code: str, point: QWebEngineScript.InjectionPoint):
    script = QWebEngineScript()
    script.setName(name)
    script.setSourceCode(code)
    script.setInjectionPoint(point)
    script.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
    script.setRunsOnSubFrames(False)
    profile.scripts().insert(script)


def create_walite_profile(app: QApplication) -> QWebEngineProfile:
    """Create persistent, memory-bounded Chromium profile without ever altering/wiping sessions."""
    storage_root = get_storage_root()
    storage_root.mkdir(parents=True, exist_ok=True)

    profile = QWebEngineProfile("walite-profile", app)
    profile.setPersistentStoragePath(str(storage_root))
    profile.setCachePath(str(storage_root / "Cache"))
    profile.setPersistentCookiesPolicy(QWebEngineProfile.PersistentCookiesPolicy.AllowPersistentCookies)

    # Dynamic native Chromium User-Agent (strip only QtWebEngine token so version always matches bundled Chromium)
    native_ua = profile.httpUserAgent()
    clean_ua = re.sub(r"\s*QtWebEngine/[^\s]+", "", native_ua).strip()
    if clean_ua:
        profile.setHttpUserAgent(clean_ua)

    # Bound HTTP disk cache to 120MB (keeps disk footprint lean on low-end machines)
    profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.DiskHttpCache)
    profile.setHttpCacheMaximumSize(120 * 1024 * 1024)

    settings = profile.settings()
    settings.setAttribute(QWebEngineSettings.WebAttribute.JavascriptEnabled, True)
    settings.setAttribute(QWebEngineSettings.WebAttribute.LocalStorageEnabled, True)
    settings.setAttribute(QWebEngineSettings.WebAttribute.PlaybackRequiresUserGesture, False)
    settings.setAttribute(QWebEngineSettings.WebAttribute.WebGLEnabled, True)
    settings.setAttribute(QWebEngineSettings.WebAttribute.Accelerated2dCanvasEnabled, True)
    settings.setAttribute(QWebEngineSettings.WebAttribute.AutoLoadImages, True)
    settings.setAttribute(QWebEngineSettings.WebAttribute.DnsPrefetchEnabled, True)
    settings.setAttribute(QWebEngineSettings.WebAttribute.ScrollAnimatorEnabled, True)
    settings.setAttribute(QWebEngineSettings.WebAttribute.FocusOnNavigationEnabled, False)
    settings.setAttribute(QWebEngineSettings.WebAttribute.ScreenCaptureEnabled, True)
    if hasattr(QWebEngineSettings.WebAttribute, "PdfViewerEnabled"):
        settings.setAttribute(QWebEngineSettings.WebAttribute.PdfViewerEnabled, True)

    # 1. Bootstrap bridge (DocumentCreation -> runs before WhatsApp Web & WaLite scripts)
    bootstrap_js = f"""
    (function() {{
      window.__WALITE_ENGINE__ = 'qtwebengine';
      window.__WALITE_PLATFORM__ = 'linux';
      window.__WALITE_VERSION__ = '{APP_VERSION}';
      window.__walite_native_dispatch = function(action, params) {{
        try {{
          console.debug('{IPC_PREFIX}' + JSON.stringify({{ action: String(action), params: params || {{}} }}));
        }} catch (_) {{}}
      }};
    }})();
    """
    _insert_user_script(profile, "walite-bootstrap", bootstrap_js, QWebEngineScript.InjectionPoint.DocumentCreation)

    # 2. Single Source of Truth: wa-download-manager.js & wa-privacy-settings.js
    if DOWNLOAD_MANAGER_JS_PATH.exists():
        _insert_user_script(
            profile,
            "walite-download-manager",
            DOWNLOAD_MANAGER_JS_PATH.read_text(encoding="utf-8"),
            QWebEngineScript.InjectionPoint.DocumentCreation,
        )
    else:
        print(f"[WaLite Warning] Missing {DOWNLOAD_MANAGER_JS_PATH}", file=sys.stderr)

    if PRIVACY_SETTINGS_JS_PATH.exists():
        _insert_user_script(
            profile,
            "walite-privacy-settings",
            PRIVACY_SETTINGS_JS_PATH.read_text(encoding="utf-8"),
            QWebEngineScript.InjectionPoint.DocumentReady,
        )
    else:
        print(f"[WaLite Warning] Missing {PRIVACY_SETTINGS_JS_PATH}", file=sys.stderr)

    return profile


def setup_single_instance(app: QApplication, window: WaLiteMainWindow, server_name: str):
    server = QLocalServer(app)

    def on_new_connection():
        client = server.nextPendingConnection()
        if client:
            client.readyRead.connect(lambda c=client: _handle_msg(c))

    def _handle_msg(client: QLocalSocket):
        msg = client.readAll().data().decode("utf-8", errors="ignore").strip()
        if msg == "QUIT":
            window._action_quit()
        elif msg == "ACTIVATE":
            window.show_and_activate()
        client.disconnectFromServer()

    server.newConnection.connect(on_new_connection)
    QLocalServer.removeServer(server_name)
    server.listen(server_name)
    return server


def main():
    user_args = [a for a in sys.argv[1:] if a not in ("--install", "--uninstall")]
    want_quit = "--quit" in user_args

    # Single-instance probe
    server_name = f"{APP_ID}_single_instance"
    probe = QLocalSocket()
    probe.connectToServer(server_name)
    if probe.waitForConnected(400):
        probe.write(b"QUIT" if want_quit else b"ACTIVATE")
        probe.flush()
        probe.waitForBytesWritten(400)
        probe.disconnectFromServer()
        sys.exit(0)
    if want_quit:
        sys.exit(0)

    qt_args = [sys.argv[0]] + _CHROMIUM_FLAGS + [a for a in user_args if a != "--quit"]
    app = QApplication(qt_args)
    app.setApplicationName(APP_NAME)
    app.setApplicationVersion(APP_VERSION)
    app.setDesktopFileName(APP_ID)
    app.setQuitOnLastWindowClosed(False)

    profile = create_walite_profile(app)
    window = WaLiteMainWindow(profile)
    _server = setup_single_instance(app, window, server_name)

    window.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
