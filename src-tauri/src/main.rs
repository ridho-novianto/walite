#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{DownloadEvent, NewWindowResponse, PermissionKind, PermissionResponse},
    Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

static ALWAYS_ASK_SAVE_AS: AtomicBool = AtomicBool::new(false);
static SHOW_DOWNLOAD_NOTIF: AtomicBool = AtomicBool::new(true);
static OPEN_INAPP_PDF_VIEWER: AtomicBool = AtomicBool::new(false);
static QUICK_REPLY_ENABLED: AtomicBool = AtomicBool::new(true);
static AUTO_UPDATE_ENABLED: AtomicBool = AtomicBool::new(true);
const CURRENT_APP_VERSION: &str = env!("CARGO_PKG_VERSION");
static LAST_SAVE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
static LAST_CHOSEN_DOWNLOAD_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static LAST_ACTION_STAMP: Mutex<Option<(String, std::time::Instant)>> = Mutex::new(None);
static LAST_REPLY_STAMP: Mutex<Option<(String, std::time::Instant)>> = Mutex::new(None);
static LAST_NOTIF_STAMP: Mutex<Option<(String, std::time::Instant)>> = Mutex::new(None);
static CACHED_RELEASE_INFO: Mutex<Option<(String, String, String)>> = Mutex::new(None);
static IS_CALL_ACTIVE: AtomicBool = AtomicBool::new(false);
static IS_QUITTING: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static NEXT_TOAST_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CallState {
    Idle,
    Ringing,
    Answered,
}

static CURRENT_CALL_STATE: Mutex<CallState> = Mutex::new(CallState::Idle);

const TARGET_URL: &str = "https://web.whatsapp.com";
const BROWSER_ARGS: &str = "--disable-features=Translate,HideCursorWhileTyping,msSmartScreenProtection \
    --disk-cache-size=268435456 \
    --no-first-run \
    --disable-background-timer-throttling \
    --disable-renderer-backgrounding \
    --disable-backgrounding-occluded-windows";

fn open_folder_and_select(path_str: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        let arg = format!("/select,\"{}\"", path_str);
        let wide_arg: Vec<u16> = std::ffi::OsStr::new(&arg).encode_wide().chain(Some(0)).collect();
        let wide_explorer: Vec<u16> = std::ffi::OsStr::new("explorer.exe").encode_wide().chain(Some(0)).collect();
        unsafe {
            #[link(name = "shell32")]
            extern "system" {
                fn ShellExecuteW(
                    hwnd: *mut std::ffi::c_void,
                    lpOperation: *const u16,
                    lpFile: *const u16,
                    lpParameters: *const u16,
                    lpDirectory: *const u16,
                    nShowCmd: i32,
                ) -> isize;
            }
            const SW_SHOWNORMAL: i32 = 1;
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                wide_explorer.as_ptr(),
                wide_arg.as_ptr(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            );
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let abs_str = std::fs::canonicalize(path_str)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| path_str.to_string());
        if let Ok(file_url) = Url::from_file_path(&abs_str) {
            let ok = std::process::Command::new("dbus-send")
                .args([
                    "--session",
                    "--dest=org.freedesktop.FileManager1",
                    "--type=method_call",
                    "/org/freedesktop/FileManager1",
                    "org.freedesktop.FileManager1.ShowItems",
                    &format!("array:string:{}", file_url),
                    "string:",
                ])
                .spawn()
                .is_ok();
            if ok {
                return;
            }
        }
        if let Some(parent) = std::path::Path::new(path_str).parent() {
            open_file_with_default_app(&parent.to_string_lossy());
        }
    }
}

#[cfg(target_os = "linux")]
fn show_linux_save_dialog(default_dir: &std::path::Path, default_filename: &str) -> Option<PathBuf> {
    use gtk::prelude::*;
    let dialog = gtk::FileChooserNative::new(
        Some("Simpan Berkas Sebagai..."),
        gtk::Window::NONE,
        gtk::FileChooserAction::Save,
        Some("Simpan"),
        Some("Batal"),
    );
    dialog.set_do_overwrite_confirmation(true);
    if default_dir.is_dir() {
        let _ = dialog.set_current_folder(default_dir);
    }
    dialog.set_current_name(default_filename);
    let resp = dialog.run();
    let chosen = if resp == gtk::ResponseType::Accept {
        dialog.filename()
    } else {
        None
    };
    dialog.destroy();
    chosen
}

#[cfg(target_os = "linux")]
mod linux_dbus {
    use futures_lite::stream::StreamExt;
    use std::collections::HashMap;
    use std::sync::atomic::AtomicU32;
    use std::sync::OnceLock;
    use zbus::{Connection, MatchRule, MessageStream, Variant};

    pub static ACTIVE_CALL_NOTIF_ID: AtomicU32 = AtomicU32::new(0);
    static INLINE_REPLY_SUPPORTED: OnceLock<bool> = OnceLock::new();

    pub fn supports_inline_reply() -> bool {
        *INLINE_REPLY_SUPPORTED.get_or_init(|| {
            zbus::block_on(async {
                let Ok(conn) = Connection::session().await else {
                    return false;
                };
                let Ok(reply) = conn
                    .call_method(
                        Some("org.freedesktop.Notifications"),
                        "/org/freedesktop/Notifications",
                        Some("org.freedesktop.Notifications"),
                        "GetCapabilities",
                        &(),
                    )
                    .await
                else {
                    return false;
                };
                let caps: Vec<String> = reply.body().deserialize().unwrap_or_default();
                caps.iter().any(|c| c == "inline-reply")
            })
        })
    }

    pub fn close_notification(id: u32) {
        if id == 0 {
            return;
        }
        std::thread::spawn(move || {
            let _ = zbus::block_on(async {
                if let Ok(conn) = Connection::session().await {
                    let _ = conn
                        .call_method(
                            Some("org.freedesktop.Notifications"),
                            "/org/freedesktop/Notifications",
                            Some("org.freedesktop.Notifications"),
                            "CloseNotification",
                            &(id,),
                        )
                        .await;
                }
            });
        });
    }

    #[derive(Clone)]
    pub enum NotifAction {
        Default,
        Action(String),
        Reply(String),
    }

    pub fn send_notification<F>(
        replaces_id: u32,
        summary: &str,
        body: &str,
        actions: Vec<&str>,
        urgency: u8,
        category: &str,
        expire_ms: i32,
        on_event: F,
    ) -> u32
    where
        F: Fn(NotifAction) + Send + 'static,
    {
        let sum_s = summary.to_string();
        let body_s = body.to_string();
        let act_vec: Vec<String> = actions.into_iter().map(|s| s.to_string()).collect();
        let cat_s = category.to_string();

        zbus::block_on(async move {
            let Ok(conn) = Connection::session().await else {
                return 0;
            };
            let mut hints: HashMap<&str, Variant<'_>> = HashMap::new();
            hints.insert("urgency", Variant::U8(urgency));
            hints.insert("category", Variant::Str(cat_s.as_str().into()));
            hints.insert("desktop-entry", Variant::Str("walite".into()));

            let Ok(reply) = conn
                .call_method(
                    Some("org.freedesktop.Notifications"),
                    "/org/freedesktop/Notifications",
                    Some("org.freedesktop.Notifications"),
                    "Notify",
                    &(
                        "WaLite",
                        replaces_id,
                        "walite",
                        sum_s.as_str(),
                        body_s.as_str(),
                        &act_vec,
                        hints,
                        expire_ms,
                    ),
                )
                .await
            else {
                return 0;
            };
            let nid: u32 = reply.body().deserialize().unwrap_or(0);
            if nid == 0 {
                return 0;
            }

            std::thread::spawn(move || {
                zbus::block_on(async move {
                    let Ok(proxy) = zbus::fdo::DBusProxy::new(&conn).await else {
                        return;
                    };
                    for member in ["ActionInvoked", "NotificationReplied", "NotificationClosed"] {
                        if let Ok(rule) = MatchRule::builder()
                            .msg_type(zbus::message::Type::Signal)
                            .interface("org.freedesktop.Notifications")
                            .member(member)
                            .build()
                        {
                            let _ = proxy.add_match_rule(rule).await;
                        }
                    }

                    let mut stream = MessageStream::from(&conn);
                    while let Some(Ok(msg)) = stream.next().await {
                        let header = msg.header();
                        if header.message_type() != zbus::message::Type::Signal {
                            continue;
                        }
                        match header.member().map(|m| m.as_str()) {
                            Some("ActionInvoked") => {
                                if let Ok((id, action)) = msg.body().deserialize::<(u32, String)>() {
                                    if id == nid {
                                        if action == "default" {
                                            on_event(NotifAction::Default);
                                        } else {
                                            on_event(NotifAction::Action(action));
                                        }
                                        break;
                                    }
                                }
                            }
                            Some("NotificationReplied") => {
                                if let Ok((id, text)) = msg.body().deserialize::<(u32, String)>() {
                                    if id == nid {
                                        on_event(NotifAction::Reply(text));
                                        break;
                                    }
                                }
                            }
                            Some("NotificationClosed") => {
                                if let Ok((id, _reason)) = msg.body().deserialize::<(u32, u32)>() {
                                    if id == nid {
                                        break;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                });
            });

            nid
        })
    }
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[allow(non_snake_case)]
struct OPENFILENAMEW {
    lStructSize: u32,
    hwndOwner: *mut std::ffi::c_void,
    hInstance: *mut std::ffi::c_void,
    lpstrFilter: *const u16,
    lpstrCustomFilter: *mut u16,
    nMaxCustFilter: u32,
    nFilterIndex: u32,
    lpstrFile: *mut u16,
    nMaxFile: u32,
    lpstrFileTitle: *mut u16,
    nMaxFileTitle: u32,
    lpstrInitialDir: *const u16,
    lpstrTitle: *const u16,
    Flags: u32,
    nFileOffset: u16,
    nFileExtension: u16,
    lpstrDefExt: *const u16,
    lCustData: isize,
    lpfnHook: *mut std::ffi::c_void,
    lpTemplateName: *const u16,
    pvReserved: *mut std::ffi::c_void,
    dwReserved: u32,
    FlagsEx: u32,
}

#[cfg(target_os = "windows")]
struct ComStaGuard {
    should_uninit: bool,
}

#[cfg(target_os = "windows")]
impl ComStaGuard {
    fn init() -> Self {
        use windows::Win32::System::Com::{
            CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        };
        let hr = unsafe {
            CoInitializeEx(
                Some(std::ptr::null()),
                COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
            )
        };
        Self {
            should_uninit: hr.is_ok(),
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for ComStaGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn show_windows_save_dialog_modern(
    hwnd_owner: *mut std::ffi::c_void,
    default_dir: &std::path::Path,
    default_filename: &str,
) -> Option<PathBuf> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoTaskMemFree, CLSCTX_ALL,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileSaveDialog, IFileSaveDialog, IShellItem, SHCreateItemFromParsingName,
        FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_OVERWRITEPROMPT, FOS_PATHMUSTEXIST,
        SIGDN_FILESYSPATH,
    };

    let _com_guard = ComStaGuard::init();
    unsafe {
        let dialog: IFileSaveDialog =
            CoCreateInstance(&FileSaveDialog, None, CLSCTX_ALL).ok()?;
        let _ = dialog.SetTitle(&HSTRING::from("Simpan Berkas Sebagai..."));
        let _ = dialog.SetFileName(&HSTRING::from(default_filename));
        let _ = dialog.SetOptions(
            FOS_OVERWRITEPROMPT | FOS_PATHMUSTEXIST | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR,
        );

        let ext_opt = std::path::Path::new(default_filename)
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| !e.is_empty());

        if let Some(ext) = ext_opt {
            let ext_h = HSTRING::from(ext);
            let _ = dialog.SetDefaultExtension(&ext_h);
            let label = HSTRING::from(format!("{} File (*.{})", ext.to_uppercase(), ext));
            let pattern = HSTRING::from(format!("*.{}", ext));
            let all_label = HSTRING::from("All Files (*.*)");
            let all_pattern = HSTRING::from("*.*");
            let specs = [
                COMDLG_FILTERSPEC {
                    pszName: PCWSTR(label.as_ptr()),
                    pszSpec: PCWSTR(pattern.as_ptr()),
                },
                COMDLG_FILTERSPEC {
                    pszName: PCWSTR(all_label.as_ptr()),
                    pszSpec: PCWSTR(all_pattern.as_ptr()),
                },
            ];
            let _ = dialog.SetFileTypes(&specs);
        }

        if default_dir.is_dir() {
            let dir_h = HSTRING::from(default_dir.as_os_str());
            if let Ok(folder_item) =
                SHCreateItemFromParsingName::<_, _, IShellItem>(&dir_h, None)
            {
                let _ = dialog.SetFolder(&folder_item);
            }
        }

        let owner = if hwnd_owner.is_null() {
            None
        } else {
            Some(HWND(hwnd_owner))
        };
        if dialog.Show(owner).is_err() {
            return None;
        }
        let item = dialog.GetResult().ok()?;
        let pwstr = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        if pwstr.is_null() {
            return None;
        }
        let path_str = pwstr.to_string().unwrap_or_default();
        CoTaskMemFree(Some(pwstr.0 as *const std::ffi::c_void));
        if path_str.is_empty() {
            None
        } else {
            Some(PathBuf::from(path_str))
        }
    }
}

#[cfg(target_os = "windows")]
fn show_windows_save_dialog(
    hwnd_owner: *mut std::ffi::c_void,
    default_dir: &std::path::Path,
    default_filename: &str,
) -> Option<PathBuf> {
    if let Some(p) = show_windows_save_dialog_modern(hwnd_owner, default_dir, default_filename) {
        return Some(p);
    }
    let _com_guard = ComStaGuard::init();
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "comdlg32")]
    extern "system" {
        fn GetSaveFileNameW(lpofn: *mut OPENFILENAMEW) -> i32;
    }

    const OFN_OVERWRITEPROMPT: u32 = 0x00000002;
    const OFN_PATHMUSTEXIST: u32 = 0x00000800;
    const OFN_EXPLORER: u32 = 0x00080000;
    const OFN_ENABLESIZING: u32 = 0x00800000;
    const OFN_NOCHANGEDIR: u32 = 0x00000008;

    let mut file_buf = vec![0u16; 1024];
    let default_name_wide: Vec<u16> = std::ffi::OsStr::new(default_filename).encode_wide().collect();
    let copy_len = default_name_wide.len().min(file_buf.len() - 1);
    file_buf[..copy_len].copy_from_slice(&default_name_wide[..copy_len]);

    let ext_opt = std::path::Path::new(default_filename).extension().and_then(|e| e.to_str());
    let filter_wide = if let Some(ext) = ext_opt {
        let mut f: Vec<u16> = Vec::new();
        f.extend(format!("{} File (*.{})", ext.to_uppercase(), ext).encode_utf16());
        f.push(0);
        f.extend(format!("*.{}", ext).encode_utf16());
        f.push(0);
        f.extend("All Files (*.*)".encode_utf16());
        f.push(0);
        f.extend("*.*".encode_utf16());
        f.push(0);
        f.push(0);
        f
    } else {
        let mut f: Vec<u16> = Vec::new();
        f.extend("All Files (*.*)".encode_utf16());
        f.push(0);
        f.extend("*.*".encode_utf16());
        f.push(0);
        f.push(0);
        f
    };

    let title_wide: Vec<u16> = "Simpan Berkas Sebagai...\0".encode_utf16().collect();
    let mut init_dir_wide: Vec<u16> = default_dir.as_os_str().encode_wide().collect();
    init_dir_wide.push(0);
    let def_ext_wide: Option<Vec<u16>> = ext_opt.map(|e| {
        let mut v: Vec<u16> = std::ffi::OsStr::new(e).encode_wide().collect();
        v.push(0);
        v
    });

    let mut ofn: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.hwndOwner = hwnd_owner;
    ofn.lpstrFilter = filter_wide.as_ptr();
    ofn.nFilterIndex = 1;
    ofn.lpstrFile = file_buf.as_mut_ptr();
    ofn.nMaxFile = file_buf.len() as u32;
    ofn.lpstrInitialDir = init_dir_wide.as_ptr();
    ofn.lpstrTitle = title_wide.as_ptr();
    ofn.lpstrDefExt = def_ext_wide.as_ref().map(|v| v.as_ptr()).unwrap_or(std::ptr::null());
    ofn.Flags = OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_ENABLESIZING | OFN_NOCHANGEDIR;

    if unsafe { GetSaveFileNameW(&mut ofn) } != 0 {
        use std::os::windows::ffi::OsStringExt;
        let len = file_buf.iter().position(|&c| c == 0).unwrap_or(file_buf.len());
        Some(PathBuf::from(std::ffi::OsString::from_wide(&file_buf[..len])))
    } else {
        None
    }
}

pub fn close_in_app_pdf_viewer(app: &tauri::AppHandle) {
    let app_h = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(child) = app_h.get_webview("pdf_child") {
            let _ = child.close();
        }
        if let Some(main_win) = app_h.get_webview_window("main") {
            let _ = main_win.eval("if(typeof window.waliteCloseInAppPdfHeader==='function') window.waliteCloseInAppPdfHeader(false); if(typeof window.waliteCloseStuckPdfOverlay==='function') window.waliteCloseStuckPdfOverlay();");
            let _ = main_win.set_focus();
        }
    });
}

pub fn resize_in_app_pdf_viewer(main_win: &tauri::WebviewWindow) {
    let app = main_win.app_handle();
    if let Some(child) = app.get_webview("pdf_child") {
        if let Ok(phys_size) = main_win.inner_size() {
            let scale = main_win.scale_factor().unwrap_or(1.0);
            let logical_w = (phys_size.width as f64) / scale;
            let logical_h = ((phys_size.height as f64) / scale - 50.0).max(100.0);
            let _ = child.set_position(tauri::LogicalPosition::new(0.0, 50.0));
            let _ = child.set_size(tauri::LogicalSize::new(logical_w, logical_h));
        }
    }
}

pub fn open_in_app_pdf_viewer(app: &tauri::AppHandle, path: &std::path::Path) {
    if !path.exists() {
        return;
    }
    let app_h = app.clone();
    let path_buf = path.to_path_buf();
    let _ = app.run_on_main_thread(move || {
        let file_name = path_buf
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Dokumen.pdf");

        let file_url = match Url::from_file_path(&path_buf) {
            Ok(u) => u,
            Err(_) => return,
        };

        if let Some(main_win) = app_h.get_webview_window("main") {
            let _ = main_win.show();
            let _ = main_win.unminimize();
            let _ = main_win.set_focus();

            let safe_name = escape_js_str(file_name);
            let safe_path = escape_js_str(&path_buf.to_string_lossy());
            let header_js = format!(
                "if(typeof window.waliteOpenInAppPdfHeader==='function') window.waliteOpenInAppPdfHeader('{}', '{}');",
                safe_name, safe_path
            );
            let _ = main_win.eval(&header_js);

            if let Some(existing_child) = app_h.get_webview("pdf_child") {
                let _ = existing_child.navigate(file_url);
                resize_in_app_pdf_viewer(&main_win);
                let _ = existing_child.set_focus();
                return;
            }

            let scale = main_win.scale_factor().unwrap_or(1.0);
            let (logical_w, logical_h) = match main_win.inner_size() {
                Ok(s) => (
                    (s.width as f64) / scale,
                    ((s.height as f64) / scale - 50.0).max(200.0),
                ),
                Err(_) => (1024.0, 718.0),
            };

            let path_escaped = path_buf.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
            let helper_script = format!(
                r#"
                (function() {{
                    window.addEventListener('keydown', function(e) {{
                        if (e.key === 'Escape') {{
                            e.preventDefault();
                            window.location.href = "walite-action://close-pdf-viewer";
                        }}
                        if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'E' || e.key === 'e')) {{
                            e.preventDefault();
                            window.location.href = "walite-action://open-folder?path=" + encodeURIComponent("{}");
                        }}
                        if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'O' || e.key === 'o')) {{
                            e.preventDefault();
                            window.location.href = "walite-action://open-file?path=" + encodeURIComponent("{}");
                        }}
                    }}, true);
                }})();
                "#,
                path_escaped, path_escaped
            );

            let app_nav = app_h.clone();
            let builder = tauri::webview::WebviewBuilder::new("pdf_child", WebviewUrl::External(file_url.clone()))
                .initialization_script(&helper_script)
                .on_navigation(move |url| {
                    if url.scheme() == "walite-action" {
                        handle_walite_action(&app_nav, url);
                        return false;
                    }
                    is_allowed_internal_url(url)
                });

            let win = main_win.as_ref().window();
            if let Ok(child) = win.add_child(
                builder,
                tauri::LogicalPosition::new(0.0, 50.0),
                tauri::LogicalSize::new(logical_w, logical_h),
            ) {
                #[cfg(target_os = "windows")]
                {
                    let app_acc = app_h.clone();
                    let _ = child.with_webview(move |wv| unsafe {
                        use webview2_com::Microsoft::Web::WebView2::Win32::{
                            ICoreWebView2Settings3, COREWEBVIEW2_KEY_EVENT_KIND,
                            COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                            COREWEBVIEW2_PHYSICAL_KEY_STATUS,
                        };
                        use webview2_com::AcceleratorKeyPressedEventHandler;
                        use windows::core::Interface;
                        use windows::Win32::UI::Input::KeyboardAndMouse::{
                            GetKeyState, VK_CONTROL, VK_ESCAPE, VK_MENU, VK_SHIFT,
                        };

                        let controller = wv.controller();
                        if let Ok(core) = controller.CoreWebView2() {
                            if let Ok(settings) = core.Settings() {
                                if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                                    let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                                }
                            }
                        }
                        let mut token = 0i64;
                        let _ = controller.add_AcceleratorKeyPressed(
                            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                                let Some(args) = args else {
                                    return Ok(());
                                };
                                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                                let _ = args.KeyEventKind(&mut kind);
                                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN {
                                    return Ok(());
                                }
                                let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                                let _ = args.PhysicalKeyStatus(&mut status);
                                if status.WasKeyDown.as_bool() {
                                    return Ok(());
                                }
                                let mut vk = 0u32;
                                let _ = args.VirtualKey(&mut vk);
                                if vk == VK_ESCAPE.0 as u32 {
                                    let _ = args.SetHandled(true);
                                    close_in_app_pdf_viewer(&app_acc);
                                } else if vk == 0x48
                                    && GetKeyState(VK_CONTROL.0 as i32) < 0
                                    && GetKeyState(VK_MENU.0 as i32) >= 0
                                    && GetKeyState(VK_SHIFT.0 as i32) >= 0
                                {
                                    let _ = args.SetHandled(true);
                                    close_in_app_pdf_viewer(&app_acc);
                                    let app_s = app_acc.clone();
                                    let _ = app_acc.run_on_main_thread(move || {
                                        if let Some(mw) = app_s.get_webview_window("main") {
                                            let _ = mw.eval("if(typeof window.waliteOpenSettings==='function') window.waliteOpenSettings();");
                                        }
                                    });
                                }
                                Ok(())
                            })),
                            &mut token,
                        );
                    });
                }
                let _ = child.set_focus();
                return;
            }
        }

        // Fallback to standalone reused window
        let title = format!("WaLite - {}", file_name);
        if let Some(existing) = app_h.get_webview_window("pdf_viewer") {
            let _ = existing.set_title(&title);
            let _ = existing.navigate(file_url);
            let _ = existing.show();
            let _ = existing.unminimize();
            let _ = existing.set_focus();
            return;
        }

        let app_nav2 = app_h.clone();
        let builder = WebviewWindowBuilder::new(&app_h, "pdf_viewer", WebviewUrl::External(file_url))
            .title(&title)
            .inner_size(1024.0, 768.0)
            .min_inner_size(600.0, 450.0)
            .resizable(true)
            .center()
            .on_navigation(move |url| {
                if url.scheme() == "walite-action" {
                    handle_walite_action(&app_nav2, url);
                    return false;
                }
                is_allowed_internal_url(url)
            });

        if let Ok(win) = builder.build() {
            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = win.hwnd() {
                enable_dark_title_bar(hwnd.0);
            }
            let _ = win.show();
            let _ = win.set_focus();
        }
    });
}

fn show_download_finished_toast(app: &tauri::AppHandle, path: &std::path::Path) {
    #[cfg_attr(target_os = "windows", allow(unused_variables))]
    let app_c = app.clone();
    let path_clone = path.to_path_buf();
    std::thread::spawn(move || {
        let file_name = path_clone
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Berkas")
            .to_string();

        #[cfg(target_os = "windows")]
        {
            use tauri_winrt_notification::Toast;
            const APP_ID: &str = "id.my.vianto06.walite";
            let mut toast = Toast::new(APP_ID);
            toast = toast.title("Berkas Tersimpan");
            toast = toast.text1(&file_name);
            toast = toast.add_button("Buka Berkas", "open_file");
            toast = toast.add_button("Buka Folder", "open_folder");

            let p1 = path_clone.clone();
            toast = toast.on_activated(move |action| {
                let path_str = p1.to_string_lossy().to_string();
                match action.as_deref() {
                    Some("open_folder") => {
                        open_folder_and_select(&path_str);
                    }
                    _ => {
                        open_file_with_default_app(&path_str);
                    }
                }
                Ok(())
            });

            if toast.show().is_err() {
                let p2 = path_clone.clone();
                let mut fb = Toast::new(Toast::POWERSHELL_APP_ID);
                fb = fb.title("Berkas Tersimpan");
                fb = fb.text1(&file_name);
                fb = fb.add_button("Buka Berkas", "open_file");
                fb = fb.add_button("Buka Folder", "open_folder");
                fb = fb.on_activated(move |action| {
                    let path_str = p2.to_string_lossy().to_string();
                    match action.as_deref() {
                        Some("open_folder") => {
                            open_folder_and_select(&path_str);
                        }
                        _ => {
                            open_file_with_default_app(&path_str);
                        }
                    }
                    Ok(())
                });
                let _ = fb.show();
            }
        }

        #[cfg(target_os = "linux")]
        {
            let p_str = path_clone.to_string_lossy().to_string();
            let nid = linux_dbus::send_notification(
                0,
                "Berkas Tersimpan",
                &file_name,
                vec!["open_file", "Buka Berkas", "open_folder", "Buka Folder", "default", "Buka Berkas"],
                1,
                "transfer.complete",
                10000,
                move |act| match act {
                    linux_dbus::NotifAction::Action(a) if a == "open_folder" => {
                        open_folder_and_select(&p_str);
                    }
                    linux_dbus::NotifAction::Action(_) | linux_dbus::NotifAction::Default => {
                        open_file_with_default_app(&p_str);
                    }
                    _ => {}
                },
            );
            if nid == 0 {
                use tauri_plugin_notification::NotificationExt;
                let _ = app_c.notification().builder()
                    .title("Berkas Tersimpan")
                    .body(&file_name)
                    .show();
            }
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
        {
            use tauri_plugin_notification::NotificationExt;
            let _ = app_c.notification().builder()
                .title("Berkas Tersimpan")
                .body(&file_name)
                .show();
        }
    });
}

fn remove_call_toast(tag: &str) {
    #[cfg(target_os = "windows")]
    {
        let tag_s = tag.to_string();
        std::thread::spawn(move || {
            use winrt_toast_reborn::ToastManager;
            const APP_ID: &str = "id.my.vianto06.walite";
            let manager = ToastManager::new(APP_ID);
            let _ = manager.remove(&tag_s);
            let manager_fb = ToastManager::new(ToastManager::POWERSHELL_AUM_ID);
            let _ = manager_fb.remove(&tag_s);
        });
    }
    #[cfg(target_os = "linux")]
    {
        let _ = tag;
        let id = linux_dbus::ACTIVE_CALL_NOTIF_ID.swap(0, Ordering::SeqCst);
        linux_dbus::close_notification(id);
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
    {
        let _ = tag;
    }
}

fn restore_and_focus_window(win: &tauri::WebviewWindow) {
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            #[link(name = "user32")]
            extern "system" {
                fn ShowWindow(hWnd: *mut std::ffi::c_void, nCmdShow: i32) -> i32;
                fn SetForegroundWindow(hWnd: *mut std::ffi::c_void) -> i32;
                fn BringWindowToTop(hWnd: *mut std::ffi::c_void) -> i32;
            }
            const SW_RESTORE: i32 = 9;
            ShowWindow(hwnd.0, SW_RESTORE);
            BringWindowToTop(hwnd.0);
            SetForegroundWindow(hwnd.0);
        }
    }
}

static LAST_CALLER_NAME: Mutex<String> = Mutex::new(String::new());
static LAST_CALL_LABEL: Mutex<String> = Mutex::new(String::new());
static CALL_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn is_call_end_or_missed(lower_body: &str, lower_tag: &str) -> bool {
    lower_tag.contains("missed")
        || lower_tag.contains("call_log")
        || lower_tag.contains("call-end")
        || lower_body.contains("tak terjawab")
        || lower_body.contains("tidak terjawab")
        || lower_body.contains("missed ")
        || lower_body.starts_with("missed")
        || lower_body.contains("panggilan berakhir")
        || lower_body.contains("call ended")
        || lower_body.contains("ditolak")
        || lower_body.contains("declined")
}

fn starts_with_call_phrase(trimmed: &str, phrase: &str) -> bool {
    if !trimmed.starts_with(phrase) {
        return false;
    }
    let rest = trimmed[phrase.len()..].trim_start();
    rest.is_empty()
        || rest.starts_with("...")
        || rest.starts_with('…')
        || rest.starts_with("masuk")
        || rest.starts_with("dari ")
        || rest.starts_with("from ")
        || rest.starts_with("berlangsung")
        || rest.starts_with("sedang")
        || rest.starts_with("started")
        || rest.starts_with("incoming")
        || rest.starts_with('(')
        || rest.starts_with('-')
        || rest.starts_with('·')
        || rest.starts_with('•')
}

fn detect_incoming_call_label(title: &str, body: &str, tag: &str) -> Option<&'static str> {
    let title_lower = title.trim().to_lowercase();
    let body_lower = body.trim().to_lowercase();
    let tag_lower = tag.trim().to_lowercase();

    if is_call_end_or_missed(&body_lower, &tag_lower) {
        return None;
    }

    let trimmed_body = body_lower
        .trim_start_matches(|c: char| !c.is_alphanumeric())
        .trim();

    let tag_is_call = tag_lower.contains("incoming-call")
        || tag_lower.contains("incoming_call")
        || tag_lower.contains("group-call")
        || tag_lower.contains("group_call")
        || tag_lower.contains("video-call")
        || tag_lower.contains("video_call")
        || tag_lower.contains("voice-call")
        || tag_lower.contains("voice_call")
        || tag_lower.contains("voip")
        || tag_lower.contains("ringing")
        || tag_lower.contains("call");

    let explicit_phrase = body_lower.contains("panggilan suara masuk")
        || body_lower.contains("panggilan video masuk")
        || body_lower.contains("panggilan grup masuk")
        || body_lower.contains("panggilan suara grup masuk")
        || body_lower.contains("panggilan video grup masuk")
        || body_lower.contains("panggilan grup suara masuk")
        || body_lower.contains("panggilan grup video masuk")
        || body_lower.contains("panggilan whatsapp masuk")
        || body_lower.contains("panggilan masuk")
        || body_lower.contains("mengundang anda ke panggilan")
        || body_lower.contains("mengundang anda untuk bergabung ke panggilan")
        || body_lower.contains("mengundang ke panggilan")
        || body_lower.contains("sedang menelepon")
        || body_lower.contains("menelepon anda")
        || body_lower.contains("incoming voice call")
        || body_lower.contains("incoming video call")
        || body_lower.contains("incoming group call")
        || body_lower.contains("incoming group voice call")
        || body_lower.contains("incoming group video call")
        || body_lower.contains("incoming whatsapp call")
        || body_lower.contains("incoming call")
        || body_lower.contains("invited you to a call")
        || body_lower.contains("invited you to a group call")
        || body_lower.contains("invited you to a video call")
        || body_lower.contains("invited you to a voice call")
        || body_lower.contains("invited you to a group video call")
        || body_lower.contains("invited you to a group voice call")
        || body_lower.contains("invited you to join a call")
        || body_lower.contains("invited you to join a group call")
        || body_lower.contains("is calling you")
        || body_lower.contains("is video calling");

    let short_label_match = body_lower.len() <= 90
        && [
            "panggilan video grup",
            "panggilan suara grup",
            "panggilan grup video",
            "panggilan grup suara",
            "panggilan video",
            "panggilan suara",
            "panggilan grup",
            "panggilan whatsapp",
            "panggilan berlangsung",
            "panggilan grup berlangsung",
            "group video call",
            "group voice call",
            "group call",
            "video call",
            "voice call",
            "whatsapp video call",
            "whatsapp voice call",
            "whatsapp call",
            "ongoing group call",
        ]
        .iter()
        .any(|p| starts_with_call_phrase(trimmed_body, p));

    if !tag_is_call && !explicit_phrase && !short_label_match {
        return None;
    }

    let is_video = body_lower.contains("video")
        || tag_lower.contains("video")
        || title_lower.contains("panggilan video")
        || title_lower.contains("video call");
    let is_group = body_lower.contains("grup")
        || body_lower.contains("group")
        || tag_lower.contains("group")
        || tag_lower.contains("grup")
        || tag_lower.contains("@g.us");

    let label = match (is_video, is_group) {
        (true, true) => "Panggilan Video Grup Masuk",
        (false, true) => "Panggilan Suara Grup Masuk",
        (true, false) => "Panggilan Video Masuk",
        (false, false) => {
            if body_lower.contains("suara") || body_lower.contains("voice") {
                "Panggilan Suara Masuk"
            } else {
                "Panggilan WhatsApp Masuk"
            }
        }
    };
    Some(label)
}

fn show_incoming_call_toast(app: &tauri::AppHandle, caller: &str, call_label: &str) {
    let resolved_label = if call_label.trim().is_empty() {
        "Panggilan WhatsApp Masuk"
    } else {
        call_label.trim()
    };
    let seq: u64;
    {
        let mut state = CURRENT_CALL_STATE.lock().unwrap();
        let mut last_caller = LAST_CALLER_NAME.lock().unwrap();
        let mut last_label = LAST_CALL_LABEL.lock().unwrap();
        if *state == CallState::Ringing {
            // Update toast if we previously only had generic fallback caller/label and now have richer info
            let caller_improved = last_caller.as_str() == "Kontak WhatsApp"
                && caller != "Kontak WhatsApp"
                && !caller.trim().is_empty();
            let label_improved = last_label.as_str() == "Panggilan WhatsApp Masuk"
                && resolved_label != "Panggilan WhatsApp Masuk";
            if caller_improved || label_improved {
                if caller_improved {
                    *last_caller = caller.to_string();
                }
                if label_improved {
                    *last_label = resolved_label.to_string();
                }
                seq = CALL_SEQ.load(Ordering::SeqCst);
            } else {
                return;
            }
        } else {
            *state = CallState::Ringing;
            *last_caller = caller.to_string();
            *last_label = resolved_label.to_string();
            seq = CALL_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        }
    }

    let caller_effective = LAST_CALLER_NAME.lock().unwrap().clone();
    let label_effective = LAST_CALL_LABEL.lock().unwrap().clone();

    #[cfg(target_os = "windows")]
    {
        if let Some(main_win) = app.get_webview_window("main") {
            if !main_win.is_focused().unwrap_or(true) {
                flash_window(&main_win);
            }
        }
        let app_c = app.clone();
        let caller_c = caller_effective.clone();
        let label_c = label_effective.clone();
        std::thread::spawn(move || {
            use winrt_toast_reborn::{Action, ActivatedAction, Text, Toast, ToastManager};
            const APP_ID: &str = "id.my.vianto06.walite";

            let mut toast = Toast::new();
            toast
                .tag("incoming-call")
                .launch("open")
                .scenario(winrt_toast_reborn::Scenario::IncomingCall)
                .text1(&caller_c)
                .text2(Text::new(&label_c));
            toast.action(Action::new("Jawab", "accept_call", ""));
            toast.action(Action::new("Tolak", "decline_call", ""));

            let app1 = app_c.clone();
            let manager = ToastManager::new(APP_ID);
            let res = manager
                .on_activated(None, move |action: Option<ActivatedAction>| {
                    let empty = std::collections::HashMap::new();
                    match action.as_ref().map(|a| a.arg.as_str()) {
                        Some("accept_call") => {
                            handle_action_map(&app1, "accept-call", &empty);
                        }
                        Some("decline_call") => {
                            handle_action_map(&app1, "decline-call", &empty);
                        }
                        _ => {
                            if let Some(main_win) = app1.get_webview_window("main") {
                                restore_and_focus_window(&main_win);
                            }
                        }
                    }
                })
                .show(&toast);

            if res.is_err() {
                let app2 = app_c.clone();
                let manager_fb = ToastManager::new(ToastManager::POWERSHELL_AUM_ID);
                let _ = manager_fb
                    .on_activated(None, move |action: Option<ActivatedAction>| {
                        let empty = std::collections::HashMap::new();
                        match action.as_ref().map(|a| a.arg.as_str()) {
                            Some("accept_call") => {
                                handle_action_map(&app2, "accept-call", &empty);
                            }
                            Some("decline_call") => {
                                handle_action_map(&app2, "decline-call", &empty);
                            }
                            _ => {
                                if let Some(main_win) = app2.get_webview_window("main") {
                                    restore_and_focus_window(&main_win);
                                }
                            }
                        }
                    })
                    .show(&toast);
            }
        });
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(main_win) = app.get_webview_window("main") {
            if !main_win.is_focused().unwrap_or(true) {
                flash_window(&main_win);
            }
        }
        let app_c = app.clone();
        let caller_c = caller_effective.clone();
        let label_c = label_effective.clone();
        std::thread::spawn(move || {
            let replaces = linux_dbus::ACTIVE_CALL_NOTIF_ID.load(Ordering::SeqCst);
            let nid = linux_dbus::send_notification(
                replaces,
                &caller_c,
                &label_c,
                vec!["accept_call", "Jawab", "decline_call", "Tolak", "default", "Buka WaLite"],
                2,
                "call.incoming",
                35000,
                move |act| {
                    let empty = std::collections::HashMap::new();
                    match act {
                        linux_dbus::NotifAction::Action(a) if a == "accept_call" => {
                            handle_action_map(&app_c, "accept-call", &empty);
                        }
                        linux_dbus::NotifAction::Action(a) if a == "decline_call" => {
                            handle_action_map(&app_c, "decline-call", &empty);
                        }
                        _ => {
                            let app_f = app_c.clone();
                            let _ = app_c.run_on_main_thread(move || {
                                if let Some(mw) = app_f.get_webview_window("main") {
                                    restore_and_focus_window(&mw);
                                }
                            });
                        }
                    }
                },
            );
            if nid != 0 {
                linux_dbus::ACTIVE_CALL_NOTIF_ID.store(nid, Ordering::SeqCst);
            }
        });
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = app.notification().builder()
            .title(&caller_effective)
            .body(&label_effective)
            .show();
    }

    // 35-second timeout watchdog to clean up missed incoming call toast (guarded by CALL_SEQ)
    let app_wd = app.clone();
    let caller_wd = caller_effective;
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_secs(35));
        let mut state = CURRENT_CALL_STATE.lock().unwrap();
        if *state == CallState::Ringing && CALL_SEQ.load(Ordering::SeqCst) == seq {
            *state = CallState::Idle;
            drop(state);
            remove_call_toast("incoming-call");
            show_native_message_notification(
                &app_wd,
                "0",
                &caller_wd,
                &caller_wd,
                "Panggilan tak terjawab",
                "missed-call",
            );
        }
    });
}

fn show_native_message_notification(
    app: &tauri::AppHandle,
    notif_id: &str,
    display_title: &str,
    target_title: &str,
    body: &str,
    tag: &str,
) {
    {
        let dedup_key = format!("{}:::{}", target_title.trim(), body.trim());
        let mut stamp = LAST_NOTIF_STAMP.lock().unwrap();
        let now = std::time::Instant::now();
        if let Some((ref prev_key, prev_time)) = *stamp {
            if prev_key == &dedup_key && now.duration_since(prev_time).as_secs() < 12 {
                return;
            }
        }
        *stamp = Some((dedup_key, now));
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(main_win) = app.get_webview_window("main") {
            if !main_win.is_focused().unwrap_or(true) {
                flash_window(&main_win);
            }
        }

        let app_c = app.clone();
        let n_id_s = notif_id.to_string();
        let disp_s = display_title.to_string();
        let targ_s = target_title.to_string();
        let body_s = body.to_string();
        let tag_s = tag.to_string();
        let allow_qr = QUICK_REPLY_ENABLED.load(Ordering::SeqCst) && tag != "missed-call";

        std::thread::spawn(move || {
            use std::hash::{Hash, Hasher};
            use winrt_toast_reborn::content::input::InputType;
            use winrt_toast_reborn::{
                Action, ActivatedAction, Input, Text, Toast, ToastManager,
            };
            const APP_ID: &str = "id.my.vianto06.walite";

            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            tag_s.hash(&mut hasher);
            targ_s.hash(&mut hasher);
            let seq = NEXT_TOAST_SEQ.fetch_add(1, Ordering::Relaxed);
            let win_tag = format!("wl_m_{:x}_{}", hasher.finish(), seq);

            let mut toast = Toast::new();
            toast
                .tag(&win_tag)
                .launch("open")
                .text1(&disp_s)
                .text2(Text::new(&body_s));

            if allow_qr {
                toast.input(
                    Input::new("replyBox", InputType::Text)
                        .with_placeholder("Ketik balasan cepat..."),
                );
                toast.action(
                    Action::new("Kirim", "reply", "").with_input_id("replyBox"),
                );
            }
            toast.action(Action::new("Buka Chat", "open", ""));

            let make_handler = |app_h: tauri::AppHandle, n_id: String, t_str: String, g_str: String| {
                move |action: Option<ActivatedAction>| {
                    let mut reply_text = String::new();
                    if let Some(ref act) = action {
                        if let Some(text) = act.values.get("replyBox") {
                            let trimmed = text.trim();
                            if !trimmed.is_empty() {
                                reply_text = trimmed.to_string();
                            }
                        }
                    }

                    if !reply_text.is_empty() {
                        let dedup_key = format!("{}:{}:{}", n_id, t_str, reply_text);
                        {
                            let mut stamp = LAST_REPLY_STAMP.lock().unwrap();
                            let now = std::time::Instant::now();
                            if let Some((ref prev_key, prev_time)) = *stamp {
                                if prev_key == &dedup_key && now.duration_since(prev_time).as_secs() < 5 {
                                    return;
                                }
                            }
                            *stamp = Some((dedup_key, now));
                        }

                        if let Some(main_win) = app_h.get_webview_window("main") {
                            let js = format!(
                                "if(typeof window.__walite_send_inline_reply==='function') window.__walite_send_inline_reply('{}','{}','{}','{}');",
                                escape_js_str(&n_id),
                                escape_js_str(&t_str),
                                escape_js_str(&g_str),
                                escape_js_str(&reply_text)
                            );
                            let _ = main_win.eval(&js);
                        }
                    } else if let Some(main_win) = app_h.get_webview_window("main") {
                        restore_and_focus_window(&main_win);
                        let js = format!(
                            "if(typeof window.__walite_on_notif_click==='function') window.__walite_on_notif_click('{}','{}','{}');",
                            escape_js_str(&n_id),
                            escape_js_str(&t_str),
                            escape_js_str(&g_str)
                        );
                        let _ = main_win.eval(&js);
                    }
                }
            };

            let manager = ToastManager::new(APP_ID);
            let res = manager
                .on_activated(
                    Some("replyBox"),
                    make_handler(app_c.clone(), n_id_s.clone(), targ_s.clone(), tag_s.clone()),
                )
                .show(&toast);

            if res.is_err() {
                let manager_fb = ToastManager::new(ToastManager::POWERSHELL_AUM_ID);
                let _ = manager_fb
                    .on_activated(
                        Some("replyBox"),
                        make_handler(app_c, n_id_s, targ_s, tag_s),
                    )
                    .show(&toast);
            }
        });
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(main_win) = app.get_webview_window("main") {
            if !main_win.is_focused().unwrap_or(true) {
                flash_window(&main_win);
            }
        }
        let app_c = app.clone();
        let n_id_s = notif_id.to_string();
        let disp_s = display_title.to_string();
        let targ_s = target_title.to_string();
        let body_s = body.to_string();
        let tag_s = tag.to_string();
        let allow_qr = QUICK_REPLY_ENABLED.load(Ordering::SeqCst) && tag != "missed-call";

        std::thread::spawn(move || {
            let mut actions = vec!["default", "Buka Chat"];
            if allow_qr && linux_dbus::supports_inline_reply() {
                actions.push("inline-reply");
                actions.push("Balas Cepat...");
            }
            let app_cb = app_c.clone();
            let nid = linux_dbus::send_notification(
                0,
                &disp_s,
                &body_s,
                actions,
                1,
                "im.received",
                8000,
                move |act| match act {
                    linux_dbus::NotifAction::Reply(reply_raw) => {
                        let trimmed = reply_raw.trim();
                        if trimmed.is_empty() {
                            return;
                        }
                        let dedup_key = format!("{}:{}:{}", n_id_s, targ_s, trimmed);
                        {
                            let mut stamp = LAST_REPLY_STAMP.lock().unwrap();
                            let now = std::time::Instant::now();
                            if let Some((ref prev_key, prev_time)) = *stamp {
                                if prev_key == &dedup_key && now.duration_since(prev_time).as_secs() < 5 {
                                    return;
                                }
                            }
                            *stamp = Some((dedup_key, now));
                        }
                        let app_eval = app_cb.clone();
                        let n_id = n_id_s.clone();
                        let t_str = targ_s.clone();
                        let g_str = tag_s.clone();
                        let r_str = trimmed.to_string();
                        let _ = app_cb.run_on_main_thread(move || {
                            if let Some(mw) = app_eval.get_webview_window("main") {
                                let js = format!(
                                    "if(typeof window.__walite_send_inline_reply==='function') window.__walite_send_inline_reply('{}','{}','{}','{}');",
                                    escape_js_str(&n_id),
                                    escape_js_str(&t_str),
                                    escape_js_str(&g_str),
                                    escape_js_str(&r_str)
                                );
                                let _ = mw.eval(&js);
                            }
                        });
                    }
                    linux_dbus::NotifAction::Default | linux_dbus::NotifAction::Action(_) => {
                        let app_eval = app_cb.clone();
                        let n_id = n_id_s.clone();
                        let t_str = targ_s.clone();
                        let g_str = tag_s.clone();
                        let _ = app_cb.run_on_main_thread(move || {
                            if let Some(mw) = app_eval.get_webview_window("main") {
                                restore_and_focus_window(&mw);
                                let js = format!(
                                    "if(typeof window.__walite_on_notif_click==='function') window.__walite_on_notif_click('{}','{}','{}');",
                                    escape_js_str(&n_id),
                                    escape_js_str(&t_str),
                                    escape_js_str(&g_str)
                                );
                                let _ = mw.eval(&js);
                            }
                        });
                    }
                },
            );
            if nid == 0 {
                use tauri_plugin_notification::NotificationExt;
                let _ = app_c.notification().builder()
                    .title(&disp_s)
                    .body(&body_s)
                    .show();
            }
        });
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = app.notification().builder()
            .title(display_title)
            .body(body)
            .show();
    }
}

fn get_persistent_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            PathBuf::from(local_app_data)
                .join("id.my.vianto06.walite")
                .join("data")
        } else {
            panic!("FATAL: Variabel lingkungan LOCALAPPDATA tidak ditemukan. Inisialisasi dibatalkan demi melindungi data sesi.");
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            PathBuf::from(xdg).join("id.my.vianto06.walite").join("data")
        } else if let Ok(home) = std::env::var("HOME") {
            PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("id.my.vianto06.walite")
                .join("data")
        } else {
            panic!("FATAL: Variabel lingkungan XDG_DATA_HOME / HOME tidak ditemukan.");
        }
    }
}

#[cfg(target_os = "windows")]
fn copy_dir_all(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let dest_child = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &dest_child)?;
        } else {
            let _ = std::fs::copy(entry.path(), dest_child);
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn migrate_session_data_if_needed(target_dir: &std::path::Path) {
    let target_eb = target_dir.join("EBWebView");
    let target_indexeddb = target_eb.join("Default").join("IndexedDB");

    if !target_indexeddb.exists() {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data).join("id.my.vianto06.walite");
            let candidate1 = base.join("EBWebView").join("EBWebView");
            let candidate2 = base.join("EBWebView");

            let source = if candidate1.join("Default").join("IndexedDB").exists() {
                Some(candidate1)
            } else if candidate2.join("Default").join("IndexedDB").exists() {
                Some(candidate2)
            } else {
                None
            };

            if let Some(src_path) = source {
                println!("[WaLite] Menjalankan migrasi satu kali sesi dari {:?} ke {:?}...", src_path, target_eb);
                if let Err(e) = copy_dir_all(&src_path, &target_eb) {
                    eprintln!("[WaLite] Gagal migrasi data sesi: {:?}", e);
                } else {
                    println!("[WaLite] Migrasi data sesi berhasil. Folder lama tetap dipertahankan sebagai cadangan.");
                }
            }
        }
    }
}

fn is_safe_external_scheme(scheme: &str) -> bool {
    matches!(scheme, "http" | "https" | "mailto" | "tel")
}

fn open_in_default_browser(url: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let res = std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
        if res.is_err() {
            let _ = std::process::Command::new("cmd")
                .args(["/C", "start", "", url])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::process::Command::new("xdg-open")
            .arg(url)
            .spawn();
    }
}

fn open_file_with_default_app(path: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide_path: Vec<u16> = std::ffi::OsStr::new(path).encode_wide().chain(Some(0)).collect();
        let wide_open: Vec<u16> = std::ffi::OsStr::new("open").encode_wide().chain(Some(0)).collect();
        unsafe {
            #[link(name = "shell32")]
            extern "system" {
                fn ShellExecuteW(
                    hwnd: *mut std::ffi::c_void,
                    lpOperation: *const u16,
                    lpFile: *const u16,
                    lpParameters: *const u16,
                    lpDirectory: *const u16,
                    nShowCmd: i32,
                ) -> isize;
            }
            const SW_SHOWNORMAL: i32 = 1;
            let ret = ShellExecuteW(
                std::ptr::null_mut(),
                wide_open.as_ptr(),
                wide_path.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            );
            if ret <= 32 {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let _ = std::process::Command::new("cmd")
                    .args(["/C", "start", "", path])
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn();
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::process::Command::new("xdg-open")
            .arg(path)
            .spawn();
    }
}

fn is_allowed_internal_url(url: &Url) -> bool {
    let scheme = url.scheme();
    if scheme == "blob"
        || scheme == "data"
        || scheme == "about"
        || scheme == "file"
        || scheme == "chrome-extension"
        || scheme == "edge-extension"
        || scheme == "chrome"
        || scheme == "chrome-untrusted"
        || scheme == "edge"
        || scheme == "filesystem"
    {
        return true;
    }
    if scheme == "https" || scheme == "http" {
        if let Some(host) = url.host_str() {
            let h = host.to_lowercase();
            if h == "web.whatsapp.com"
                || h.ends_with(".whatsapp.com")
                || h.ends_with(".whatsapp.net")
                || h.ends_with(".fbcdn.net")
                || h.ends_with(".facebook.com")
                || h.ends_with(".meta.com")
                || h.ends_with(".adobe.com")
                || h.ends_with(".adobe.io")
                || h.ends_with(".acrobat.com")
                || h.ends_with(".adobelogin.com")
                || h.ends_with(".demdex.net")
                || h.ends_with(".typekit.net")
                || h.ends_with(".adobeaemcloud.com")
                || h.ends_with(".adobedtm.com")
                || h.ends_with(".adast.adobe.io")
                || h.ends_with(".adobecanvas.com")
                || h.ends_with(".documentcloud.adobe.com")
            {
                return true;
            }
        }
    }
    false
}

fn classify_download_category(file_name: &str) -> &'static str {
    let ext = std::path::Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp" | "svg" | "ico" | "heic" | "heif"
        | "avif" | "tif" | "tiff" | "jfif" => "Gambar",
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods" | "odp"
        | "txt" | "rtf" | "csv" | "md" | "json" | "xml" | "epub" | "pages" | "numbers" | "key" => {
            "Dokumen"
        }
        "mp4" | "mkv" | "mov" | "avi" | "webm" | "wmv" | "flv" | "m4v" | "3gp" | "mpeg" | "mpg"
        | "ts" => "Video",
        "mp3" | "wav" | "ogg" | "opus" | "m4a" | "aac" | "flac" | "wma" | "amr" | "mid"
        | "midi" => "Audio",
        "zip" | "rar" | "7z" | "tar" | "gz" | "bz2" | "xz" | "tgz" | "iso" | "cab" => "Arsip",
        _ => "Lainnya",
    }
}

fn indonesian_day_name(sunday_zero_dow: u16) -> &'static str {
    match sunday_zero_dow % 7 {
        0 => "Minggu",
        1 => "Senin",
        2 => "Selasa",
        3 => "Rabu",
        4 => "Kamis",
        5 => "Jumat",
        _ => "Sabtu",
    }
}

fn format_local_date_folder() -> String {
    #[cfg(target_os = "windows")]
    {
        #[repr(C)]
        #[allow(non_snake_case)]
        struct SYSTEMTIME {
            wYear: u16,
            wMonth: u16,
            wDayOfWeek: u16,
            wDay: u16,
            wHour: u16,
            wMinute: u16,
            wSecond: u16,
            wMilliseconds: u16,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetLocalTime(lpSystemTime: *mut SYSTEMTIME);
        }
        let mut st = SYSTEMTIME {
            wYear: 2026,
            wMonth: 1,
            wDayOfWeek: 0,
            wDay: 1,
            wHour: 0,
            wMinute: 0,
            wSecond: 0,
            wMilliseconds: 0,
        };
        unsafe {
            GetLocalTime(&mut st);
        }
        format!(
            "{:04}-{:02}-{:02} ({})",
            st.wYear,
            st.wMonth,
            st.wDay,
            indonesian_day_name(st.wDayOfWeek)
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        #[repr(C)]
        struct Tm {
            tm_sec: i32,
            tm_min: i32,
            tm_hour: i32,
            tm_mday: i32,
            tm_mon: i32,
            tm_year: i32,
            tm_wday: i32,
            tm_yday: i32,
            tm_isdst: i32,
            tm_gmtoff: isize,
            tm_zone: *const i8,
        }
        extern "C" {
            fn time(t: *mut isize) -> isize;
            fn localtime_r(timep: *const isize, result: *mut Tm) -> *mut Tm;
        }
        unsafe {
            let now = time(std::ptr::null_mut());
            let mut tm: Tm = std::mem::zeroed();
            if !localtime_r(&now, &mut tm).is_null() {
                let year = tm.tm_year + 1900;
                let month = tm.tm_mon + 1;
                let day = tm.tm_mday;
                let wday = (tm.tm_wday.rem_euclid(7)) as u16;
                return format!(
                    "{:04}-{:02}-{:02} ({})",
                    year,
                    month,
                    day,
                    indonesian_day_name(wday)
                );
            }
        }
        "Unduhan".to_string()
    }
}

fn build_organized_download_dir(base_downloads: &std::path::Path, file_name: &str) -> PathBuf {
    let category = classify_download_category(file_name);
    let date_folder = format_local_date_folder();
    base_downloads.join("WaLite").join(category).join(date_folder)
}

fn get_unique_download_path(dir: &std::path::Path, file_name: &str) -> PathBuf {
    let mut target = dir.join(file_name);
    if !target.exists() {
        return target;
    }
    let p = std::path::Path::new(file_name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("download");
    let ext = p.extension().and_then(|s| s.to_str());
    let mut counter = 1;
    loop {
        let candidate = match ext {
            Some(e) => format!("{} ({}).{}", stem, counter, e),
            None => format!("{} ({})", stem, counter),
        };
        target = dir.join(candidate);
        if !target.exists() {
            return target;
        }
        counter += 1;
    }
}

#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
struct WindowState {
    x: i32,
    y: i32,
    width: f64,
    height: f64,
    is_maximized: bool,
}

fn get_window_state_path() -> PathBuf {
    get_persistent_data_dir()
        .parent()
        .map(|p| p.join("window_state.json"))
        .unwrap_or_else(|| get_persistent_data_dir().join("window_state.json"))
}

fn save_window_state(window: &tauri::WebviewWindow) {
    if let (Ok(pos), Ok(size), Ok(maximized)) = (window.outer_position(), window.inner_size(), window.is_maximized()) {
        if !maximized && size.width >= 680 && size.height >= 500 && pos.x > -10000 && pos.y > -10000 {
            let state = WindowState {
                x: pos.x,
                y: pos.y,
                width: size.width as f64,
                height: size.height as f64,
                is_maximized: maximized,
            };
            if let Ok(json) = serde_json::to_string(&state) {
                let _ = std::fs::write(get_window_state_path(), json);
            }
        }
    }
}

fn load_window_state() -> Option<WindowState> {
    let path = get_window_state_path();
    if path.exists() {
        if let Ok(content) = std::fs::read_to_string(path) {
            if let Ok(state) = serde_json::from_str::<WindowState>(&content) {
                return Some(state);
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn enable_dark_title_bar(hwnd: *mut std::ffi::c_void) {
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut std::ffi::c_void,
            dwAttribute: u32,
            pvAttribute: *const std::ffi::c_void,
            cbAttribute: u32,
        ) -> i32;
    }
    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    let dark_mode: i32 = 1;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark_mode as *const _ as *const _,
            std::mem::size_of::<i32>() as u32,
        );
    }
}

fn flash_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            #[repr(C)]
            #[allow(non_snake_case)]
            struct FLASHWINFO {
                cbSize: u32,
                hwnd: *mut std::ffi::c_void,
                dwFlags: u32,
                uCount: u32,
                dwTimeout: u32,
            }
            #[link(name = "user32")]
            extern "system" {
                fn FlashWindowEx(pfwi: *const FLASHWINFO) -> i32;
            }
            const FLASHW_ALL: u32 = 0x00000003;
            const FLASHW_TIMERNOFG: u32 = 0x0000000C;
            let fwi = FLASHWINFO {
                cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                hwnd: hwnd.0,
                dwFlags: FLASHW_ALL | FLASHW_TIMERNOFG,
                uCount: 4,
                dwTimeout: 0,
            };
            let _ = FlashWindowEx(&fwi);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}

#[cfg(target_os = "windows")]
fn create_badge_icon(count: i64) -> Vec<u8> {
    const W: usize = 32;
    const H: usize = 32;
    let mut rgba = vec![0u8; W * H * 4];

    // Anti-aliased circle at center (15.5, 15.5) with radius 14.5
    for y in 0..H {
        for x in 0..W {
            let dx = (x as f32) - 15.5;
            let dy = (y as f32) - 15.5;
            let dist = (dx * dx + dy * dy).sqrt();
            let idx = (y * W + x) * 4;

            if dist <= 14.8 {
                let alpha = if dist > 13.8 {
                    ((14.8 - dist) * 255.0) as u8
                } else {
                    255
                };
                // WhatsApp vibrant badge green (#25D366 / #00a884)
                rgba[idx] = 0;       // R
                rgba[idx + 1] = 168; // G
                rgba[idx + 2] = 132; // B
                rgba[idx + 3] = alpha;
            }
        }
    }

    // 5x7 font (5 bits wide, 7 bits high)
    let font_5x7: [[u8; 7]; 10] = [
        [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
        [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
        [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111], // 2
        [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110], // 3
        [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
        [0b11111, 0b10000, 0b10000, 0b11110, 0b00001, 0b00001, 0b11110], // 5
        [0b01110, 0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110], // 6
        [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
        [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
        [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110], // 9
    ];

    if count >= 1 && count <= 9 {
        let glyph = font_5x7[count as usize];
        // Center 5x7 scaled by 2 (10x14) in 32x32: offset_x = 11, offset_y = 9
        let offset_x = 11;
        let offset_y = 9;

        for (r, row) in glyph.iter().enumerate() {
            for c in 0..5 {
                if (row & (1 << (4 - c))) != 0 {
                    // Draw bold 2x2 pixels for each bit
                    for dy in 0..2 {
                        for dx in 0..2 {
                            let px = offset_x + c * 2 + dx;
                            let py = offset_y + r * 2 + dy;
                            if px < W && py < H {
                                let idx = (py * W + px) * 4;
                                rgba[idx] = 255;
                                rgba[idx + 1] = 255;
                                rgba[idx + 2] = 255;
                                rgba[idx + 3] = 255;
                            }
                        }
                    }
                }
            }
        }
    } else if count > 9 {
        // Draw "9+" in 32x32
        // '9' using 4x7 at x=6, '+' at x=18
        let glyph9_4x7: [u8; 7] = [
            0b1110,
            0b1001,
            0b1001,
            0b1111,
            0b0001,
            0b0001,
            0b1110,
        ];
        // Scale '9' by 2 (8x14)
        for (r, row) in glyph9_4x7.iter().enumerate() {
            for c in 0..4 {
                if (row & (1 << (3 - c))) != 0 {
                    for dy in 0..2 {
                        for dx in 0..2 {
                            let px = 6 + c * 2 + dx;
                            let py = 9 + r * 2 + dy;
                            if px < W && py < H {
                                let idx = (py * W + px) * 4;
                                rgba[idx] = 255;
                                rgba[idx + 1] = 255;
                                rgba[idx + 2] = 255;
                                rgba[idx + 3] = 255;
                            }
                        }
                    }
                }
            }
        }
        // Bold '+' at x=18, y=13 (8x8 cross)
        for y in 12..18 {
            for x in 19..21 {
                let idx = (y * W + x) * 4;
                rgba[idx] = 255;
                rgba[idx + 1] = 255;
                rgba[idx + 2] = 255;
                rgba[idx + 3] = 255;
            }
        }
        for y in 14..16 {
            for x in 17..23 {
                let idx = (y * W + x) * 4;
                rgba[idx] = 255;
                rgba[idx + 1] = 255;
                rgba[idx + 2] = 255;
                rgba[idx + 3] = 255;
            }
        }
    }

    rgba
}

fn parse_semver(v: &str) -> (u64, u64, u64) {
    let trimmed = v.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+']).next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

fn is_newer_version(latest: &str, current: &str) -> bool {
    parse_semver(latest) > parse_semver(current)
}

fn is_trusted_release_url(url: &str) -> bool {
    url.starts_with("https://github.com/ridho-novianto/walite/")
        || url.starts_with("https://objects.githubusercontent.com/")
        || url.starts_with("https://release-assets.githubusercontent.com/")
}

fn check_github_latest_release(app: &tauri::AppHandle, manual: bool) {
    let app_c = app.clone();
    std::thread::spawn(move || {
        let api_url = "https://api.github.com/repos/ridho-novianto/walite/releases/latest";
        let ua = format!("WaLite/{}", CURRENT_APP_VERSION);

        #[cfg(target_os = "windows")]
        let output = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let curl_args = [
                "-sSL",
                "--ssl-no-revoke",
                "--max-time",
                "12",
                "-H",
                "Accept: application/vnd.github+json",
                "-H",
                &format!("User-Agent: {}", ua),
                api_url,
            ];
            std::process::Command::new("curl.exe")
                .args(curl_args)
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .or_else(|_| {
                    std::process::Command::new(r"C:\Windows\System32\curl.exe")
                        .args(curl_args)
                        .creation_flags(CREATE_NO_WINDOW)
                        .output()
                })
        };
        #[cfg(not(target_os = "windows"))]
        let output = std::process::Command::new("curl")
            .args([
                "-sSL",
                "--max-time",
                "12",
                "-H",
                "Accept: application/vnd.github+json",
                "-H",
                &format!("User-Agent: {}", ua),
                api_url,
            ])
            .output();

        let payload = match output {
            Ok(out) if out.status.success() => {
                if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    let tag = json.get("tag_name").and_then(|v| v.as_str()).unwrap_or("");
                    let body = json.get("body").and_then(|v| v.as_str()).unwrap_or("");
                    let html_url = json
                        .get("html_url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("https://github.com/ridho-novianto/walite/releases/latest");
                    let has_update = !tag.is_empty() && is_newer_version(tag, CURRENT_APP_VERSION);

                    let mut dl_url = String::new();
                    let mut asset_name = String::new();
                    if let Some(assets) = json.get("assets").and_then(|v| v.as_array()) {
                        let pick_asset = |pred: &dyn Fn(&str) -> bool| -> Option<(String, String)> {
                            for a in assets {
                                let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                                let url = a.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or("");
                                if pred(&name.to_lowercase()) && is_trusted_release_url(url) {
                                    return Some((name.to_string(), url.to_string()));
                                }
                            }
                            None
                        };
                        #[cfg(target_os = "windows")]
                        let picked = pick_asset(&|n| n.ends_with("-setup.exe") || n.ends_with("_setup.exe"))
                            .or_else(|| pick_asset(&|n| n.ends_with(".exe")))
                            .or_else(|| pick_asset(&|n| n.ends_with(".msi")));
                        #[cfg(target_os = "linux")]
                        let picked = pick_asset(&|n| n.ends_with(".appimage"))
                            .or_else(|| pick_asset(&|n| n.ends_with(".deb")))
                            .or_else(|| pick_asset(&|n| n.ends_with(".tar.gz")));
                        #[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
                        let picked: Option<(String, String)> = None;
                        if let Some((n, u)) = picked
                        {
                            asset_name = n;
                            dl_url = u;
                        }
                    }

                    if has_update && !dl_url.is_empty() && is_trusted_release_url(&dl_url) {
                        *CACHED_RELEASE_INFO.lock().unwrap() = Some((
                            dl_url.clone(),
                            asset_name.clone(),
                            html_url.to_string(),
                        ));
                    }

                    if tag.is_empty() {
                        serde_json::json!({
                            "ok": false,
                            "manual": manual,
                            "currentVersion": CURRENT_APP_VERSION,
                            "hasUpdate": false,
                            "error": "Respons GitHub tidak memiliki tag rilis (mungkin batas API)"
                        })
                    } else {
                        serde_json::json!({
                            "ok": true,
                            "manual": manual,
                            "currentVersion": CURRENT_APP_VERSION,
                            "latestVersion": tag,
                            "hasUpdate": has_update,
                            "notes": body.chars().take(600).collect::<String>(),
                            "htmlUrl": html_url,
                            "downloadUrl": dl_url,
                            "assetName": asset_name
                        })
                    }
                } else {
                    serde_json::json!({
                        "ok": false,
                        "manual": manual,
                        "currentVersion": CURRENT_APP_VERSION,
                        "hasUpdate": false,
                        "error": "Respons rilis tidak valid"
                    })
                }
            }
            _ => serde_json::json!({
                "ok": false,
                "manual": manual,
                "currentVersion": CURRENT_APP_VERSION,
                "hasUpdate": false,
                "error": "Gagal terhubung ke GitHub"
            }),
        };

        let payload_str = payload.to_string();
        let app_eval = app_c.clone();
        let _ = app_c.run_on_main_thread(move || {
            if let Some(mw) = app_eval.get_webview_window("main") {
                let js = format!(
                    "if(typeof window.__walite_on_update_result==='function') window.__walite_on_update_result({});",
                    payload_str
                );
                let _ = mw.eval(&js);
            }
        });
    });
}

#[cfg(target_os = "windows")]
fn encode_ps_utf16_base64(script: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };
        let n = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(if i + 1 < bytes.len() { TABLE[((n >> 6) & 0x3F) as usize] as char } else { '=' });
        out.push(if i + 2 < bytes.len() { TABLE[(n & 0x3F) as usize] as char } else { '=' });
        i += 3;
    }
    out
}

fn download_and_install_update(app: &tauri::AppHandle) {
    let cached = CACHED_RELEASE_INFO.lock().unwrap().clone();
    let Some((dl_url, asset_name, html_url)) = cached else {
        open_in_default_browser("https://github.com/ridho-novianto/walite/releases/latest");
        return;
    };
    if dl_url.is_empty() || !is_trusted_release_url(&dl_url) {
        let fallback = if is_trusted_release_url(&html_url) {
            html_url.as_str()
        } else {
            "https://github.com/ridho-novianto/walite/releases/latest"
        };
        open_in_default_browser(fallback);
        return;
    }

    let app_c = app.clone();
    let url_s = dl_url;
    let html_s = html_url;
    let clean_name: String = asset_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    let file_name = if clean_name.is_empty() {
        "WaLite-Update-Setup.exe".to_string()
    } else {
        clean_name
    };

    std::thread::spawn(move || {
        let send_status = |status: &str, msg: &str| {
            let app_eval = app_c.clone();
            let st_s = escape_js_str(status);
            let msg_s = escape_js_str(msg);
            let _ = app_c.run_on_main_thread(move || {
                if let Some(mw) = app_eval.get_webview_window("main") {
                    let js = format!(
                        "if(typeof window.__walite_on_update_status==='function') window.__walite_on_update_status('{}','{}');",
                        st_s, msg_s
                    );
                    let _ = mw.eval(&js);
                }
            });
        };

        send_status("downloading", "Mengunduh pembaruan WaLite...");
        let temp_path = std::env::temp_dir().join(&file_name);
        let _ = std::fs::remove_file(&temp_path);

        #[cfg(target_os = "windows")]
        let dl_ok = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let tp = temp_path.to_string_lossy().to_string();
            let dl_args = ["-fL", "--ssl-no-revoke", "--max-time", "180", "-o", &tp, &url_s];
            std::process::Command::new("curl.exe")
                .args(dl_args)
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .or_else(|_| {
                    std::process::Command::new(r"C:\Windows\System32\curl.exe")
                        .args(dl_args)
                        .creation_flags(CREATE_NO_WINDOW)
                        .status()
                })
                .map(|s| s.success())
                .unwrap_or(false)
        };
        #[cfg(not(target_os = "windows"))]
        let dl_ok = std::process::Command::new("curl")
            .args([
                "-fL",
                "--max-time",
                "180",
                "-o",
                &temp_path.to_string_lossy(),
                &url_s,
            ])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);

        let valid_size = std::fs::metadata(&temp_path).map(|m| m.len() > 100_000).unwrap_or(false);
        if !dl_ok || !valid_size {
            let _ = std::fs::remove_file(&temp_path);
            send_status("error", "Gagal mengunduh pemasang. Membuka halaman rilis...");
            if is_trusted_release_url(&html_s) {
                open_in_default_browser(&html_s);
            }
            return;
        }

        send_status("installing", "Memasang pembaruan & memulai ulang WaLite...");
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&temp_path, std::fs::Permissions::from_mode(0o755));
            if let (Ok(appimage_path), true) = (
                std::env::var("APPIMAGE"),
                file_name.to_lowercase().ends_with(".appimage"),
            ) {
                let target = std::path::PathBuf::from(&appimage_path);
                let staging = target.with_file_name(format!(".{}.update.tmp", target.file_name().and_then(|n| n.to_str()).unwrap_or("walite")));
                if std::fs::copy(&temp_path, &staging).is_ok() {
                    let _ = std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o755));
                    if std::fs::rename(&staging, &target).is_ok() {
                        let _ = std::fs::remove_file(&temp_path);
                        let _ = std::process::Command::new(&target).spawn();
                        std::thread::sleep(std::time::Duration::from_millis(250));
                        graceful_force_quit(&app_c);
                        return;
                    }
                    let _ = std::fs::remove_file(&staging);
                }
            }
            open_folder_and_select(&temp_path.to_string_lossy());
            send_status("ok", "Berkas pembaruan siap di folder unduhan.");
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
            let pid = std::process::id();
            let inst_esc = temp_path.to_string_lossy().replace('\'', "''");
            let exe_esc = std::env::current_exe()
                .map(|p| p.to_string_lossy().replace('\'', "''"))
                .unwrap_or_default();
            // Tauri v2 NSIS currentUser installs to %LOCALAPPDATA%\WaLite\walite.exe
            let nsis_exe_esc = std::env::var("LOCALAPPDATA")
                .map(|d| PathBuf::from(d).join("WaLite").join("walite.exe").to_string_lossy().replace('\'', "''"))
                .unwrap_or_default();
            let is_msi = file_name.to_lowercase().ends_with(".msi");
            let install_cmd = if is_msi {
                format!(
                    "Start-Process -FilePath 'msiexec.exe' -ArgumentList '/i','{}','/passive' -Wait",
                    inst_esc
                )
            } else {
                // Run silent /S without /R so -Wait finishes cleanly when NSIS exits,
                // then launch WaLite as an independent top-level process below.
                format!(
                    "Start-Process -FilePath '{}' -ArgumentList '/S' -Wait",
                    inst_esc
                )
            };
            let ps_script = format!(
                concat!(
                    "try {{ Wait-Process -Id {pid} -Timeout 12 -ErrorAction SilentlyContinue }} catch {{}}; ",
                    "Start-Sleep -Milliseconds 600; ",
                    "{install_cmd}; ",
                    "Start-Sleep -Milliseconds 600; ",
                    "$target = $null; ",
                    "if ('{nsis_exe}' -ne '' -and (Test-Path -LiteralPath '{nsis_exe}')) {{ $target = '{nsis_exe}' }} ",
                    "elseif ('{cur_exe}' -ne '' -and (Test-Path -LiteralPath '{cur_exe}')) {{ $target = '{cur_exe}' }}; ",
                    "if ($target -and -not (Get-Process -Name 'walite' -ErrorAction SilentlyContinue)) {{ Start-Process -FilePath $target }}; ",
                    "Remove-Item -LiteralPath '{inst}' -Force -ErrorAction SilentlyContinue"
                ),
                pid = pid,
                install_cmd = install_cmd,
                nsis_exe = nsis_exe_esc,
                cur_exe = exe_esc,
                inst = inst_esc
            );
            let encoded = encode_ps_utf16_base64(&ps_script);
            let ps_args = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded];
            let spawned = std::process::Command::new("powershell.exe")
                .args(ps_args)
                .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
                .spawn()
                .or_else(|_| {
                    std::process::Command::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
                        .args(ps_args)
                        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
                        .spawn()
                });
            if spawned.is_ok() {
                std::thread::sleep(std::time::Duration::from_millis(250));
                graceful_force_quit(&app_c);
            } else {
                send_status("error", "Gagal menjalankan pemasang pembaruan.");
            }
        }
    });
}

fn escape_js_str(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('\'', "\\'")
        .replace('\"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
}

fn handle_action_map(app: &tauri::AppHandle, action: &str, params: &std::collections::HashMap<String, String>) -> bool {
    if !matches!(
        action,
        "notify"
            | "debug-log"
            | "badge"
            | "set-setting"
            | "set-zoom"
            | "call-status"
            | "incoming-call"
            | "close-call-toast"
            | "close-call-popup"
    ) {
        let action_key = format!("{}:{:?}", action, params.get("path").or(params.get("text")).or(params.get("msg")));
        let mut last_stamp = LAST_ACTION_STAMP.lock().unwrap();
        let now = std::time::Instant::now();
        if let Some((ref last_key, last_time)) = *last_stamp {
            if last_key == &action_key && now.duration_since(last_time).as_millis() < 400 {
                return true;
            }
        }
        *last_stamp = Some((action_key, now));
    }

    match action {
        "debug-log" => {
            if let Some(msg) = params.get("msg").or_else(|| params.get("text")) {
                if let Ok(appdata) = std::env::var("LOCALAPPDATA") {
                    let log_file = std::path::PathBuf::from(appdata).join("Walite").join("dom_debug.log");
                    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log_file) {
                        use std::io::Write;
                        let _ = writeln!(f, "[DEBUG] {}", msg);
                    }
                }
            }
        }
        "notify" => {
            let notif_id = params.get("notifId").cloned().unwrap_or_else(|| "0".to_string());
            let title = params.get("title").cloned().unwrap_or_default();
            let raw_title = params.get("rawTitle").cloned().unwrap_or_else(|| title.clone());
            let body = params.get("body").cloned().unwrap_or_default();
            let tag = params.get("tag").cloned().unwrap_or_default();
            let source = params.get("source").map(|s| s.as_str()).unwrap_or("");
            if source != "wa_msg" {
                if let Some(call_label) = detect_incoming_call_label(&raw_title, &body, &tag) {
                    let caller = if raw_title.trim().is_empty() {
                        "Kontak WhatsApp"
                    } else {
                        raw_title.trim()
                    };
                    show_incoming_call_toast(app, caller, call_label);
                    return true;
                }
                // While an incoming call is actively ringing, suppress echo notifications for the same caller/group
                let is_ringing_same = {
                    let st = CURRENT_CALL_STATE.lock().unwrap();
                    let last = LAST_CALLER_NAME.lock().unwrap();
                    *st == CallState::Ringing
                        && !last.is_empty()
                        && !raw_title.trim().is_empty()
                        && last.eq_ignore_ascii_case(raw_title.trim())
                        && tag != "missed-call"
                };
                if is_ringing_same {
                    return true;
                }
            }
            show_native_message_notification(app, &notif_id, &title, &raw_title, &body, &tag);
        }
        "open-chat" => {
            let notif_id = params.get("notifId").cloned().unwrap_or_else(|| "0".to_string());
            let title = params.get("title").cloned().unwrap_or_default();
            let tag = params.get("tag").cloned().unwrap_or_default();
            if let Some(main_win) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                restore_and_focus_window(&main_win);
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = main_win.show();
                    let _ = main_win.unminimize();
                    let _ = main_win.set_focus();
                }

                let safe_id = escape_js_str(&notif_id);
                let safe_title = escape_js_str(&title);
                let safe_tag = escape_js_str(&tag);
                let js = format!(
                    "if(typeof window.__walite_on_notif_click==='function') window.__walite_on_notif_click('{}','{}','{}');",
                    safe_id, safe_title, safe_tag
                );
                let _ = main_win.eval(&js);
            }
        }
        "badge" => {
            if let Some(count_str) = params.get("count") {
                let count: i64 = count_str.parse().unwrap_or(0);
                if let Some(main_win) = app.get_webview_window("main") {
                    if count > 0 {
                        let _ = main_win.set_title(&format!("({}) WaLite", count));
                        #[cfg(target_os = "windows")]
                        {
                            let rgba = create_badge_icon(count);
                            let img = tauri::image::Image::new_owned(rgba, 32, 32);
                            let _ = main_win.set_overlay_icon(Some(img));
                        }
                        if !main_win.is_focused().unwrap_or(true) {
                            flash_window(&main_win);
                        }
                    } else {
                        let _ = main_win.set_title("WaLite");
                        #[cfg(target_os = "windows")]
                        let _ = main_win.set_overlay_icon(None);
                    }
                }
            }
        }
        "incoming-call" => {
            let caller = params.get("caller").cloned().unwrap_or_else(|| "Kontak WhatsApp".to_string());
            let call_label = params
                .get("callLabel")
                .map(|s| s.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    let is_video = params.get("isVideo").map(|v| v == "true").unwrap_or(false);
                    let is_group = params.get("isGroup").map(|v| v == "true").unwrap_or(false);
                    match (is_video, is_group) {
                        (true, true) => "Panggilan Video Grup Masuk",
                        (false, true) => "Panggilan Suara Grup Masuk",
                        (true, false) => "Panggilan Video Masuk",
                        (false, false) => "Panggilan WhatsApp Masuk",
                    }
                });
            show_incoming_call_toast(app, &caller, call_label);
        }
        "close-call-toast" | "close-call-popup" => {
            CALL_SEQ.fetch_add(1, Ordering::SeqCst);
            {
                let mut state = CURRENT_CALL_STATE.lock().unwrap();
                *state = CallState::Idle;
            }
            remove_call_toast("call");
            remove_call_toast("incoming-call");
        }
        "call-status" => {
            CALL_SEQ.fetch_add(1, Ordering::SeqCst);
            let active = params.get("active").map(|s| s == "true").unwrap_or(false);
            IS_CALL_ACTIVE.store(active, Ordering::SeqCst);
            if active {
                *CURRENT_CALL_STATE.lock().unwrap() = CallState::Answered;
            } else {
                *CURRENT_CALL_STATE.lock().unwrap() = CallState::Idle;
            }
            remove_call_toast("call");
            remove_call_toast("incoming-call");
        }
        "accept-call" => {
            CALL_SEQ.fetch_add(1, Ordering::SeqCst);
            {
                let mut state = CURRENT_CALL_STATE.lock().unwrap();
                *state = CallState::Answered;
            }
            remove_call_toast("call");
            remove_call_toast("incoming-call");
            if let Some(main_win) = app.get_webview_window("main") {
                restore_and_focus_window(&main_win);
                let js = "if (typeof window.__walite_accept_call === 'function') { window.__walite_accept_call(); }";
                let _ = main_win.eval(js);
            }
        }
        "decline-call" => {
            CALL_SEQ.fetch_add(1, Ordering::SeqCst);
            {
                let mut state = CURRENT_CALL_STATE.lock().unwrap();
                *state = CallState::Idle;
            }
            remove_call_toast("call");
            remove_call_toast("incoming-call");
            if let Some(main_win) = app.get_webview_window("main") {
                let js = "if (typeof window.__walite_decline_call === 'function') window.__walite_decline_call();";
                let _ = main_win.eval(js);
            }
        }
        "quit" => {
            graceful_force_quit(app);
        }
        "open-devtools" => {
            if let Some(main_win) = app.get_webview_window("main") {
                main_win.open_devtools();
            }
        }
        "open-last-download" => {
            let last = LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap().clone();
            if let Some(path) = last {
                if path.exists() {
                    open_file_with_default_app(&path.to_string_lossy());
                }
            }
        }
        "close-pdf-viewer" => {
            close_in_app_pdf_viewer(app);
        }
        "open-pdf-viewer" => {
            if let Some(path_str) = params.get("path") {
                let p = std::path::Path::new(path_str);
                if p.exists() {
                    open_in_app_pdf_viewer(app, p);
                }
            } else {
                let last = LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap().clone();
                if let Some(p) = last {
                    if p.exists() {
                        open_in_app_pdf_viewer(app, &p);
                    }
                }
            }
        }
        "save-as-copy" => {
            if let Some(path_str) = params.get("path") {
                let src = std::path::PathBuf::from(path_str);
                if src.exists() {
                    let app_c = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        #[cfg(target_os = "windows")]
                        {
                            let hwnd = app_c
                                .get_webview_window("main")
                                .and_then(|w| w.hwnd().ok())
                                .map(|h| h.0)
                                .unwrap_or(std::ptr::null_mut());
                            let default_name = src.file_name().and_then(|n| n.to_str()).unwrap_or("Dokumen.pdf");
                            let init_dir = LAST_SAVE_DIR
                                .lock()
                                .unwrap()
                                .clone()
                                .filter(|p| p.is_dir())
                                .unwrap_or_else(|| src.parent().unwrap_or(std::path::Path::new(".")).to_path_buf());
                            if let Some(dest) = show_windows_save_dialog(hwnd, &init_dir, default_name) {
                                if let Some(parent) = dest.parent() {
                                    *LAST_SAVE_DIR.lock().unwrap() = Some(parent.to_path_buf());
                                }
                                if std::fs::copy(&src, &dest).is_ok() {
                                    *LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap() = Some(dest.clone());
                                    if let Some(mw) = app_c.get_webview_window("main") {
                                        let _ = mw.eval("if(typeof window.waliteCloseDownloadModal==='function') window.waliteCloseDownloadModal();");
                                    }
                                    if SHOW_DOWNLOAD_NOTIF.load(Ordering::SeqCst) {
                                        show_download_finished_toast(&app_c, &dest);
                                    }
                                }
                            } else if let Some(mw) = app_c.get_webview_window("main") {
                                let _ = mw.eval("var s=document.getElementById('walite-dl-status');if(s)s.textContent='Penyimpanan dibatalkan.';");
                            }
                        }
                        #[cfg(target_os = "linux")]
                        {
                            let default_name = src.file_name().and_then(|n| n.to_str()).unwrap_or("Dokumen.pdf");
                            let init_dir = LAST_SAVE_DIR
                                .lock()
                                .unwrap()
                                .clone()
                                .filter(|p| p.is_dir())
                                .unwrap_or_else(|| src.parent().unwrap_or(std::path::Path::new(".")).to_path_buf());
                            if let Some(dest) = show_linux_save_dialog(&init_dir, default_name) {
                                if let Some(parent) = dest.parent() {
                                    *LAST_SAVE_DIR.lock().unwrap() = Some(parent.to_path_buf());
                                }
                                if std::fs::copy(&src, &dest).is_ok() {
                                    *LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap() = Some(dest.clone());
                                    if let Some(mw) = app_c.get_webview_window("main") {
                                        let _ = mw.eval("if(typeof window.waliteCloseDownloadModal==='function') window.waliteCloseDownloadModal();");
                                    }
                                    if SHOW_DOWNLOAD_NOTIF.load(Ordering::SeqCst) {
                                        show_download_finished_toast(&app_c, &dest);
                                    }
                                }
                            } else if let Some(mw) = app_c.get_webview_window("main") {
                                let _ = mw.eval("var s=document.getElementById('walite-dl-status');if(s)s.textContent='Penyimpanan dibatalkan.';");
                            }
                        }
                    });
                }
            }
        }
        "open-file" => {
            if let Some(path_str) = params.get("path") {
                let path = std::path::Path::new(path_str);
                if path.exists() {
                    open_file_with_default_app(path_str);
                }
            }
        }
        "open-folder" => {
            if let Some(path_str) = params.get("path") {
                open_folder_and_select(path_str);
            }
        }
        "set-setting" => {
            if let Some(key) = params.get("key") {
                if let Some(val) = params.get("val") {
                    let bool_val = val == "true" || val == "1";
                    match key.as_str() {
                        "saveAs" => {
                            ALWAYS_ASK_SAVE_AS.store(bool_val, Ordering::SeqCst);
                        }
                        "downloadNotif" => {
                            SHOW_DOWNLOAD_NOTIF.store(bool_val, Ordering::SeqCst);
                        }
                        "openInAppPdf" => {
                            OPEN_INAPP_PDF_VIEWER.store(bool_val, Ordering::SeqCst);
                        }
                        "quickReply" => {
                            QUICK_REPLY_ENABLED.store(bool_val, Ordering::SeqCst);
                        }
                        "autoStart" => {
                            set_run_on_startup(bool_val);
                        }
                        "autoUpdate" => {
                            AUTO_UPDATE_ENABLED.store(bool_val, Ordering::SeqCst);
                        }
                        _ => {}
                    }
                }
            }
        }
        "check-update" => {
            let manual = params.get("manual").map(|v| v == "true").unwrap_or(false);
            if manual || AUTO_UPDATE_ENABLED.load(Ordering::SeqCst) {
                check_github_latest_release(app, manual);
            }
        }
        "install-update" => {
            download_and_install_update(app);
        }
        "set-zoom" => {
            if let Some(level_str) = params.get("level") {
                if let Ok(level) = level_str.parse::<f64>() {
                    let clamped = level.clamp(0.5, 2.0);
                    let app_z = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Some(mw) = app_z.get_webview_window("main") {
                            let _ = mw.set_zoom(clamped);
                        }
                    });
                }
            }
        }
        _ => {}
    }
    true
}

fn graceful_force_quit(app: &tauri::AppHandle) {
    IS_QUITTING.store(true, Ordering::SeqCst);
    // Safety net: guarantee exit within 300ms even if WebView2 COM STA hangs
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(300));
        std::process::exit(0);
    });
    let app_h = app.clone();
    let _ = app.run_on_main_thread(move || {
        for (_, child) in app_h.webviews() {
            let _ = child.close();
        }
        for (_, window) in app_h.webview_windows() {
            let _ = window.destroy();
        }
        app_h.exit(0);
    });
}

#[tauri::command]
async fn walite_action(
    app: tauri::AppHandle,
    action: String,
    params: Option<std::collections::HashMap<String, String>>,
) {
    let map = params.unwrap_or_default();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        handle_action_map(&app, &action, &map);
    })
    .await;
}

fn handle_walite_action(app: &tauri::AppHandle, url: &Url) -> bool {
    if url.scheme() != "walite-action" {
        return false;
    }
    let action = url
        .host_str()
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| url.path().trim_start_matches('/'));
    let mut params = std::collections::HashMap::new();
    for (k, v) in url.query_pairs() {
        params.insert(k.to_string(), v.to_string());
    }
    handle_action_map(app, action, &params)
}

#[cfg(target_os = "windows")]
fn ensure_webview_pdf_preferences() {
    let base_dirs = vec![get_persistent_data_dir().join("EBWebView")];

    for base_dir in base_dirs {
        let default_dir = base_dir.join("Default");
        let _ = std::fs::create_dir_all(&default_dir);
        let prefs_path = default_dir.join("Preferences");

        let mut json = if prefs_path.exists() {
            std::fs::read_to_string(&prefs_path)
                .ok()
                .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
                .unwrap_or_else(|| serde_json::json!({}))
        } else {
            serde_json::json!({})
        };

        if let Some(obj) = json.as_object_mut() {
            let plugins = obj.entry("plugins").or_insert_with(|| serde_json::json!({}));
            if let Some(p_obj) = plugins.as_object_mut() {
                p_obj.insert("always_open_pdf_externally".to_string(), serde_json::json!(false));
            }
            if let Ok(serialized) = serde_json::to_string(&json) {
                let _ = std::fs::write(&prefs_path, serialized);
            }
        }
    }
}

#[test]
fn test_url_parse() {
    let u = Url::parse("walite-action://debug-log?msg=hello_world").unwrap();
    println!("scheme: {}", u.scheme());
    println!("host: {:?}", u.host_str());
    println!("path: {}", u.path());
    for (k, v) in u.query_pairs() {
        println!("query: {} = {}", k, v);
    }
}

#[test]
fn test_pdf_url_derivation() {
    #[cfg(target_os = "windows")]
    let p = std::path::Path::new("C:\\Users\\Vianto\\Downloads\\3a. Distribusi Frekuensi.pdf");
    #[cfg(not(target_os = "windows"))]
    let p = std::path::Path::new("/tmp/3a. Distribusi Frekuensi.pdf");
    let u = Url::from_file_path(p).unwrap();
    assert_eq!(u.scheme(), "file");
    assert!(is_allowed_internal_url(&u));

    let _check = |main_win: &tauri::WebviewWindow, url: Url| {
        let win = main_win.as_ref().window();
        let builder = tauri::webview::WebviewBuilder::new("pdf_child", WebviewUrl::External(url));
        let _ = win.add_child(
            builder,
            tauri::LogicalPosition::new(0.0, 50.0),
            tauri::LogicalSize::new(800.0, 600.0),
        );
    };
}

#[test]
fn test_winrt_tag_hash_length() {
    use std::hash::{Hash, Hasher};
    let long_tag = "false_62812345678901234567890@g.us_3EB0ABCDEF1234567890ABCDEF1234567890";
    let long_title = "Grup Diskusi Proyek Sangat Panjang Sekali Nama Grupnya";
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    long_tag.hash(&mut hasher);
    long_title.hash(&mut hasher);
    let win_tag = format!("wl_m_{:x}", hasher.finish());
    assert!(win_tag.len() <= 64);
    assert!(win_tag.starts_with("wl_m_"));
}

#[test]
fn test_escape_js_str() {
    let input = "Budi's \"Reply\"\nLine2\\Path";
    let escaped = escape_js_str(input);
    assert!(!escaped.contains('\n'));
    assert!(escaped.contains("\\'"));
    assert!(escaped.contains("\\\""));
    assert!(escaped.contains("\\\\"));
}

#[test]
fn test_semver_comparison() {
    assert!(is_newer_version("v0.2.1", "0.2.0"));
    assert!(is_newer_version("0.3.0", "0.2.9"));
    assert!(is_newer_version("1.0.0", "0.9.9"));
    assert!(!is_newer_version("v0.2.0", "0.2.0"));
    assert!(!is_newer_version("0.1.9", "0.2.0"));
}

#[cfg(target_os = "windows")]
#[test]
fn test_encode_ps_utf16_base64() {
    // "OK" in UTF-16LE is [0x4F, 0x00, 0x4B, 0x00] -> Base64 "TwBLAA=="
    assert_eq!(encode_ps_utf16_base64("OK"), "TwBLAA==");
}

#[test]
fn test_organized_download_structure() {
    assert_eq!(classify_download_category("foto.JPG"), "Gambar");
    assert_eq!(classify_download_category("stiker.webp"), "Gambar");
    assert_eq!(classify_download_category("laporan.pdf"), "Dokumen");
    assert_eq!(classify_download_category("rekap.xlsx"), "Dokumen");
    assert_eq!(classify_download_category("clip.mp4"), "Video");
    assert_eq!(classify_download_category("vn.opus"), "Audio");
    assert_eq!(classify_download_category("materi.zip"), "Arsip");
    assert_eq!(classify_download_category("mystery.dat"), "Lainnya");

    let date_folder = format_local_date_folder();
    assert!(date_folder.len() >= 18);
    assert!(date_folder.contains('(') && date_folder.ends_with(')'));

    let base = std::path::Path::new("Downloads");
    let org = build_organized_download_dir(base, "tugas.pdf");
    assert!(org.starts_with(base.join("WaLite").join("Dokumen")));
}

#[test]
fn test_detect_incoming_call_label() {
    // 1-on-1 voice & video calls (ID & EN)
    assert_eq!(
        detect_incoming_call_label("Budi", "Panggilan suara masuk", ""),
        Some("Panggilan Suara Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Budi", "Panggilan video masuk", ""),
        Some("Panggilan Video Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Budi", "🎥 Panggilan video", ""),
        Some("Panggilan Video Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Budi", "Incoming video call", ""),
        Some("Panggilan Video Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Budi", "Video call", ""),
        Some("Panggilan Video Masuk")
    );

    // Group voice & video calls (ID & EN)
    assert_eq!(
        detect_incoming_call_label("Grup Keluarga", "Panggilan grup masuk", ""),
        Some("Panggilan Suara Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Grup Keluarga", "Panggilan suara grup masuk", ""),
        Some("Panggilan Suara Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Grup Keluarga", "Panggilan video grup masuk", ""),
        Some("Panggilan Video Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Grup Proyek", "Budi mengundang Anda ke panggilan video grup", ""),
        Some("Panggilan Video Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Grup Proyek", "Budi mengundang Anda ke panggilan grup", ""),
        Some("Panggilan Suara Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Team Dev", "Incoming group video call", ""),
        Some("Panggilan Video Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Team Dev", "Incoming group voice call", ""),
        Some("Panggilan Suara Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Team Dev", "Group video call", ""),
        Some("Panggilan Video Grup Masuk")
    );
    assert_eq!(
        detect_incoming_call_label("Team Dev", "Alice invited you to a group call", ""),
        Some("Panggilan Suara Grup Masuk")
    );

    // Must NOT match missed/ended calls or normal chat text
    assert_eq!(
        detect_incoming_call_label("Budi", "Panggilan tak terjawab", "missed-call"),
        None
    );
    assert_eq!(
        detect_incoming_call_label("Budi", "Missed video call", "call_log_123"),
        None
    );
    assert_eq!(
        detect_incoming_call_label("Budi", "nanti kita video call jam 9 ya", ""),
        None
    );
    assert_eq!(
        detect_incoming_call_label("Grup Keluarga", "besok panggilan grup ya", ""),
        None
    );
}

#[cfg(target_os = "linux")]
fn get_linux_autostart_path() -> Option<PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        Some(PathBuf::from(xdg).join("autostart").join("walite.desktop"))
    } else if let Ok(home) = std::env::var("HOME") {
        Some(PathBuf::from(home).join(".config").join("autostart").join("walite.desktop"))
    } else {
        None
    }
}

fn is_run_on_startup_enabled() -> bool {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(key) = hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run") {
            let val: Result<String, _> = key.get_value("WaLite");
            return val.is_ok();
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(path) = get_linux_autostart_path() {
            return path.exists();
        }
    }
    false
}

fn set_run_on_startup(enable: bool) {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok((key, _)) = hkcu.create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run") {
            if enable {
                if let Ok(exe) = std::env::current_exe() {
                    let exe_path = format!("\"{}\"", exe.to_string_lossy());
                    let _ = key.set_value("WaLite", &exe_path);
                }
            } else {
                let _ = key.delete_value("WaLite");
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(path) = get_linux_autostart_path() {
            if enable {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let exec_path = std::env::var("APPIMAGE")
                    .ok()
                    .filter(|s| !s.is_empty())
                    .or_else(|| std::env::current_exe().ok().map(|p| p.to_string_lossy().to_string()))
                    .unwrap_or_else(|| "walite".to_string());
                let desktop = format!(
                    "[Desktop Entry]\nType=Application\nName=WaLite\nComment=Lightweight WhatsApp Desktop\nExec=\"{}\"\nIcon=walite\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
                    exec_path
                );
                let _ = std::fs::write(&path, desktop);
            } else if path.exists() {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn init_windows_app_identity() {
    use std::os::windows::ffi::OsStrExt;
    const APP_ID: &str = "id.my.vianto06.walite";
    let wide_id: Vec<u16> = std::ffi::OsStr::new(APP_ID).encode_wide().chain(Some(0)).collect();
    unsafe {
        #[link(name = "shell32")]
        extern "system" {
            fn SetCurrentProcessExplicitAppUserModelID(AppID: *const u16) -> i32;
            fn SHChangeNotify(wEventId: i32, uFlags: u32, dwItem1: *const std::ffi::c_void, dwItem2: *const std::ffi::c_void);
        }
        let _ = SetCurrentProcessExplicitAppUserModelID(wide_id.as_ptr());
        const SHCNE_ASSOCCHANGED: i32 = 0x08000000;
        const SHCNF_IDLIST: u32 = 0x0000;
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, std::ptr::null(), std::ptr::null());

        #[link(name = "user32")]
        extern "system" {
            fn SystemParametersInfoW(uiAction: u32, uiParam: u32, pvParam: *mut std::ffi::c_void, fWinIni: u32) -> i32;
        }
        const SPI_SETMOUSEVANISH: u32 = 0x1021;
        // Disable Windows "hide mouse pointer while typing" feature to resolve WebView2 disappearing cursor
        let _ = SystemParametersInfoW(SPI_SETMOUSEVANISH, 0, std::ptr::null_mut(), 0);
    }

    // Register AUMID in HKCU\Software\Classes\AppUserModelId\id.my.vianto06.walite
    // so Windows Action Center and WinRT Toast Notification Manager recognize it as "WaLite"
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok((key, _)) = hkcu.create_subkey(format!(r"Software\Classes\AppUserModelId\{}", APP_ID)) {
            let _ = key.set_value("DisplayName", &"WaLite");
            if let Ok(exe) = std::env::current_exe() {
                let _ = key.set_value("IconUri", &exe.to_string_lossy().to_string());
            }
        }

        // Also create/update Start Menu shortcut so Action Center displays "WaLite" with icon
        if let (Ok(exe), Ok(appdata)) = (std::env::current_exe(), std::env::var("APPDATA")) {
            let programs = std::path::PathBuf::from(appdata)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            let lnk = programs.join("WaLite.lnk");
            let stale_lnk = programs.join("WaLite - Obrolan Baru.lnk");
            if stale_lnk.exists() {
                let _ = std::fs::remove_file(&stale_lnk);
            }
            if !lnk.exists() {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let ps = format!(
                    "$w = New-Object -ComObject WScript.Shell; $s = $w.CreateShortcut('{0}'); $s.TargetPath = '{1}'; $s.Save();",
                    lnk.display(),
                    exe.display()
                );
                let _ = std::process::Command::new("powershell")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
                    .creation_flags(CREATE_NO_WINDOW)
                    .status();
            }
        }
        // Deep link whatsapp: JANGAN mendaftarkan atau menimpa handler protokol yang sudah ada
        // (WhatsApp Desktop terpasang di komputer ini) tanpa pengaturan opt-in. Default: tidak didaftarkan.
        // Hapus kunci override di HKCU jika ada sisa dari build lama agar WhatsApp Desktop tetap menjadi default.
        {
            use winreg::enums::HKEY_CURRENT_USER;
            use winreg::RegKey;
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let _ = hkcu.delete_subkey_all(r"Software\Classes\whatsapp");
        }
        // Auto-start with Windows is optional and OFF by default. Controlled exclusively via user settings.
    }
}

fn main() {
    #[cfg(target_os = "windows")]
    {
        ensure_webview_pdf_preferences();
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", BROWSER_ARGS);
        init_windows_app_identity();
    }

    #[cfg(target_os = "linux")]
    {
        // Avoid WebKitGTK's DMA-BUF renderer: on some Linux GPU/Wayland stacks it
        // produces a black/blank webview before the page can be painted.
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        // Expose SharedArrayBuffer in the webview. WhatsApp Web's Chrome codepath
        // runs its wasm media/crypto workers on SharedArrayBuffer. Distro WebKitGTK ships it
        // OFF by default, causing media/crypto processing to hang or fail.
        if std::env::var_os("JSC_useSharedArrayBuffer").is_none() {
            std::env::set_var("JSC_useSharedArrayBuffer", "1");
        }
        // Keep UI GPU compositing enabled across all Linux hardware (Intel, AMD, NVIDIA).
        // Leaving GPU compositing enabled ensures 60-144 FPS smooth scrolling, zero typing lag,
        // and low CPU utilization.
        // Disable GStreamer GL & DMA-BUF video sinks to prevent uninitialized EGL/GBM YUV textures
        // (which cause solid green video cards and playback failures on NVIDIA drivers).
        // The Cairo video sink renders video frames directly to standard system memory surfaces with
        // 100% color accuracy, zero green artifacts, and continuous audio/video playback.
        if std::env::var("WEBKIT_GST_DISABLE_GL_SINK").is_err() {
            std::env::set_var("WEBKIT_GST_DISABLE_GL_SINK", "1");
        }
        if std::env::var("WEBKIT_GST_DMABUF_SINK_DISABLED").is_err() {
            std::env::set_var("WEBKIT_GST_DMABUF_SINK_DISABLED", "1");
        }
        if std::env::var("GST_GL_DISABLE").is_err() {
            std::env::set_var("GST_GL_DISABLE", "1");
        }
        if std::env::var("__NV_DISABLE_EXPLICIT_SYNC").is_err() {
            std::env::set_var("__NV_DISABLE_EXPLICIT_SYNC", "1");
        }
        // Enable WebKitGTK Web Inspector remote debugging on localhost:9222
        if std::env::var("WEBKIT_INSPECTOR_SERVER").is_err() {
            std::env::set_var("WEBKIT_INSPECTOR_SERVER", "127.0.0.1:9222");
        }
        // Enable NVIDIA NVDEC hardware decoders (nvh264dec, nvh265dec) with rank 260.
        // NVDEC decodes H.264/H.265 directly with dedicated GPU ASICs (0% CPU, high FPS, full PPS/B-frame support).
        // With GL sinks disabled, NVDEC outputs directly to standard system memory surfaces (video/x-raw NV12),
        // completely avoiding green screen artifacts while avoiding avdec_h264's PPS errors.
        // Disable Vulkan & VA-API decoders to prevent VulkanImage memory mismatches and NVIDIA VA-API conflicts.
        if std::env::var("GST_VAAPI_ALL_DRIVERS_DISABLE").is_err() {
            std::env::set_var("GST_VAAPI_ALL_DRIVERS_DISABLE", "1");
        }
        std::env::set_var(
            "GST_PLUGIN_FEATURE_RANK",
            "glupload:NONE,glcolorconvert:NONE,glimagesink:NONE,glimagesinkelement:NONE,\
             glsinkbin:NONE,qmlglsink:NONE,\
             nvh264dec:260,nvh265dec:260,nvvp8dec:NONE,nvvp9dec:NONE,nvav1dec:NONE,\
             nvjpegdec:NONE,nvmpeg4videodec:NONE,nvmpeg2videodec:NONE,nvmpegvideodec:NONE,\
             vulkanh264dec:NONE,vulkanh265dec:NONE,vulkanvp9dec:NONE,vulkanav1dec:NONE,\
             vaapih264dec:NONE,vaapih265dec:NONE,vaapivp8dec:NONE,vaapivp9dec:NONE,\
             openh264dec:NONE,openh264enc:NONE,\
             h264parse:258,fdkaacdec:256,faad:200,avdec_aac:64,avdec_aac_fixed:64,avdec_aac_latm:64",
        );

        // Quiet GStreamer scanner warnings (level 1 = errors only) to keep terminal output clean
        if std::env::var("GST_DEBUG").is_err() {
            std::env::set_var("GST_DEBUG", "1");
        }

        // GStreamer plugin discovery for Linux (AppImage & Native):
        // Ensure GStreamer discovers host plugins properly. In AppImage, linuxdeploy's AppRun.wrapped
        // hardcodes GST_PLUGIN_SYSTEM_PATH_1_0 to $APPDIR/usr/lib/gstreamer-1.0 (which does not exist in AppImage).
        // We MUST unconditionally override it with existing host plugin paths; otherwise GStreamer fails to find
        // essential elements (appsrc, appsink, autoaudiosink), causing WebKitWebProcess to freeze/crash on chat opening or media.
        // We canonicalize paths so symlinks like /usr/lib64 -> /usr/lib don't cause duplicate scanning.
        let plugin_dirs = [
            "/usr/lib/gstreamer-1.0",
            "/usr/lib/x86_64-linux-gnu/gstreamer-1.0",
            "/usr/lib64/gstreamer-1.0",
            "/usr/local/lib/gstreamer-1.0",
            "/usr/local/lib/x86_64-linux-gnu/gstreamer-1.0",
            "/usr/local/lib64/gstreamer-1.0",
        ];
        let mut found_dirs: Vec<PathBuf> = Vec::new();
        for d in plugin_dirs {
            let p = std::path::Path::new(d);
            if p.is_dir() {
                if let Ok(canon) = p.canonicalize() {
                    if !found_dirs.contains(&canon) {
                        found_dirs.push(canon);
                    }
                }
            }
        }
        if !found_dirs.is_empty() {
            let path_str = found_dirs
                .iter()
                .filter_map(|p| p.to_str())
                .collect::<Vec<_>>()
                .join(":");
            std::env::set_var("GST_PLUGIN_SYSTEM_PATH_1_0", &path_str);
            std::env::set_var("GST_PLUGIN_PATH_1_0", &path_str);
        }

        let scanners = [
            "/usr/lib/gstreamer-1.0/gst-plugin-scanner",
            "/usr/lib/x86_64-linux-gnu/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner",
            "/usr/lib/x86_64-linux-gnu/gstreamer-1.0/gst-plugin-scanner",
            "/usr/libexec/gstreamer-1.0/gst-plugin-scanner",
            "/usr/lib64/gstreamer-1.0/gst-plugin-scanner",
        ];
        for s in scanners {
            if std::path::Path::new(s).exists() {
                std::env::set_var("GST_PLUGIN_SCANNER", s);
                break;
            }
        }

        // AppImage compatibility: When running inside an AppImage on rolling/modern distros
        // (Arch, Fedora, openSUSE), AppImage bundles older libraries (like liblzma from Ubuntu 22.04).
        // Sanitize LD_LIBRARY_PATH for child processes (WebKitWebProcess, gst-plugin-scanner) so
        // they link against modern host libraries without version symbol conflicts.
        if let Ok(appdir) = std::env::var("APPDIR") {
            if let Ok(ld_path) = std::env::var("LD_LIBRARY_PATH") {
                let filtered: Vec<&str> = ld_path
                    .split(':')
                    .filter(|p| !p.is_empty() && !p.starts_with(&appdir))
                    .collect();
                if filtered.is_empty() {
                    std::env::remove_var("LD_LIBRARY_PATH");
                } else {
                    std::env::set_var("LD_LIBRARY_PATH", filtered.join(":"));
                }
            }
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![walite_action])
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            for arg in &argv {
                if arg == "--quit" {
                    IS_QUITTING.store(true, Ordering::SeqCst);
                    for (_, window) in app.webview_windows() {
                        let _ = window.destroy();
                    }
                    app.exit(0);
                    return;
                }
                if let Some(action_str) = arg.strip_prefix("--action=") {
                    let dummy_url = format!("walite-action://{}", action_str);
                    if let Ok(parsed) = Url::parse(&dummy_url) {
                        handle_walite_action(app, &parsed);
                    }
                }
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();

                #[cfg(target_os = "windows")]
                if let Ok(hwnd) = window.hwnd() {
                    unsafe {
                        #[link(name = "user32")]
                        extern "system" {
                            fn ShowWindow(hWnd: *mut std::ffi::c_void, nCmdShow: i32) -> i32;
                            fn SetForegroundWindow(hWnd: *mut std::ffi::c_void) -> i32;
                            fn BringWindowToTop(hWnd: *mut std::ffi::c_void) -> i32;
                        }
                        const SW_RESTORE: i32 = 9;
                        ShowWindow(hwnd.0, SW_RESTORE);
                        BringWindowToTop(hwnd.0);
                        SetForegroundWindow(hwnd.0);
                    }
                }

                for arg in argv {
                    if let Some(code) = arg.strip_prefix("--eval=") {
                        let _ = window.eval(code);
                    }
                }
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .on_permission_request(|webview, kind| {
            if let Ok(url) = webview.url() {
                if is_allowed_internal_url(&url) {
                    match kind {
                        PermissionKind::Notifications
                        | PermissionKind::Microphone
                        | PermissionKind::Camera
                        | PermissionKind::Autoplay => PermissionResponse::Allow,
                        _ => PermissionResponse::Default,
                    }
                } else {
                    PermissionResponse::Deny
                }
            } else {
                PermissionResponse::Deny
            }
        })
        .setup(|app| {
            let data_dir = get_persistent_data_dir();
            #[cfg(target_os = "windows")]
            migrate_session_data_if_needed(&data_dir);
            let _ = std::fs::create_dir_all(&data_dir);

            let main_url = TARGET_URL.parse().expect("valid target url");
            let app_handle = app.handle().clone();

            let saved_state = load_window_state();
            let init_w = saved_state.as_ref().map(|s| s.width).unwrap_or(1024.0);
            let init_h = saved_state.as_ref().map(|s| s.height).unwrap_or(768.0);

            let meta_init_script = format!(
                "window.__WALITE_VERSION__='{}';window.__WALITE_PLATFORM__='{}';",
                CURRENT_APP_VERSION,
                if cfg!(target_os = "linux") { "linux" } else { "windows" }
            );
            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(main_url))
                .title("WaLite")
                .inner_size(init_w, init_h)
                .min_inner_size(680.0, 500.0)
                .data_directory(data_dir)
                .additional_browser_args(BROWSER_ARGS)
                .disable_drag_drop_handler()
                .initialization_script(&meta_init_script)
                .initialization_script(include_str!("../wa-download-manager.js"))
                .initialization_script(include_str!("../wa-privacy-settings.js"));

            #[cfg(target_os = "windows")]
            {
                builder = builder.drag_and_drop(false);
                // Do NOT hardcode Chrome/133. Use dynamic native WebView2 User-Agent.
            }

            #[cfg(target_os = "linux")]
            {
                // Deliver standard Google Chrome on Linux User Agent matching modern Chrome releases.
                // This causes WhatsApp Web to serve standard web media (H.264/AAC MP4 & WebM)
                // matching Linux web capabilities.
                builder = builder.user_agent(
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"
                );
            }

            #[cfg(target_os = "windows")]
            let app_icon = tauri::image::Image::from_app_icon_resource(128)
                .or_else(|_| tauri::image::Image::from_app_icon_resource(32))
                .ok();
            #[cfg(not(target_os = "windows"))]
            let app_icon: Option<tauri::image::Image<'static>> = None;

            let final_icon = app_icon.as_ref().or_else(|| app.default_window_icon());

            if let Some(icon) = final_icon {
                builder = builder.icon(icon.clone())?;
            }

            // Enable Web Inspector & DevTools (right-click Inspect Element)
            builder = builder.devtools(true);

            // Navigation handler: keep Walite on WhatsApp Web, open external links in browser.
            // On Linux, navigation policy and full autoplay permissions are managed directly via
            // WebKitGTK's decide-policy signal in `with_webview` to avoid Wry overriding autoplay policies.
            #[cfg(not(target_os = "linux"))]
            {
                let app_nav = app_handle.clone();
                builder = builder.on_navigation(move |url| {
                    if url.scheme() == "walite-action" {
                        handle_walite_action(&app_nav, url);
                        return false;
                    }
                    let url_str = url.as_str();
                    let allowed = is_allowed_internal_url(&url);
                    #[cfg(debug_assertions)]
                    if let Ok(appdata) = std::env::var("LOCALAPPDATA") {
                        let log_file = std::path::PathBuf::from(appdata).join("Walite").join("dom_debug.log");
                        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log_file) {
                            use std::io::Write;
                            let _ = writeln!(f, "[NAV] allowed={} url={}", allowed, url_str);
                        }
                    }
                    if allowed {
                        true
                    } else {
                        if is_safe_external_scheme(url.scheme()) {
                            open_in_default_browser(url_str);
                        }
                        false
                    }
                });
            }

            // New window handler (e.g. target="_blank", window.open)
            builder = builder.on_new_window(move |url, _features| {
                let url_str = url.as_str();
                let allowed = is_allowed_internal_url(&url);
                #[cfg(debug_assertions)]
                if let Ok(appdata) = std::env::var("LOCALAPPDATA") {
                    let log_file = std::path::PathBuf::from(appdata).join("Walite").join("dom_debug.log");
                    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log_file) {
                        use std::io::Write;
                        let _ = writeln!(f, "[NEW_WINDOW] allowed={} url={}", allowed, url_str);
                    }
                }
                if url_str == "about:blank" || url_str.is_empty() {
                    return NewWindowResponse::Deny;
                }
                if url.scheme() == "blob" || url.scheme() == "data" {
                    return NewWindowResponse::Allow;
                }
                if allowed {
                    return NewWindowResponse::Allow;
                }
                if is_safe_external_scheme(url.scheme()) {
                    open_in_default_browser(url_str);
                }
                NewWindowResponse::Deny
            });

            // Download handler: save directly to Downloads folder (modeled on Official WhatsApp Desktop MediaDownloadManager)
            let app_handle_dl = app_handle.clone();
            builder = builder.on_download(move |webview, event| {
                match event {
                    DownloadEvent::Requested { url, destination } => {
                        #[cfg(debug_assertions)]
                        if let Ok(appdata) = std::env::var("LOCALAPPDATA") {
                            let log_file = std::path::PathBuf::from(appdata).join("Walite").join("dom_debug.log");
                            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log_file) {
                                use std::io::Write;
                                let _ = writeln!(f, "[DOWNLOAD] url={} dest={}", url, destination.display());
                            }
                        }
                        let dl_dir = app_handle_dl
                            .path()
                            .download_dir()
                            .unwrap_or_else(|_| PathBuf::from("."));
                        let file_name = destination
                            .file_name()
                            .and_then(|n| n.to_str())
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| {
                                url.path_segments()
                                    .and_then(|mut s| s.next_back())
                                    .filter(|s| !s.is_empty() && s.contains('.'))
                                    .map(|s| s.to_string())
                                    .unwrap_or_else(|| {
                                        let now = std::time::SystemTime::now()
                                            .duration_since(std::time::UNIX_EPOCH)
                                            .unwrap_or_default()
                                            .as_secs();
                                        format!("walite_download_{}.bin", now)
                                    })
                            });

                        let organized_dir = build_organized_download_dir(&dl_dir, &file_name);
                        let target_dir = if std::fs::create_dir_all(&organized_dir).is_ok() {
                            organized_dir
                        } else {
                            dl_dir
                        };
                        let fallback_path = get_unique_download_path(&target_dir, &file_name);
                        *LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap() = Some(fallback_path.clone());
                        *destination = fallback_path;
                        true
                    }
                    DownloadEvent::Finished { url: _, path, success } => {
                        let chosen = LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap().take();
                        let final_path = path.or(chosen);
                        let _ = webview.eval("if(typeof window.waliteCloseStuckPdfOverlay==='function') window.waliteCloseStuckPdfOverlay();");
                        if success {
                            if let Some(saved_path) = final_path {
                                *LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap() = Some(saved_path.clone());
                                let is_pdf = saved_path
                                    .extension()
                                    .and_then(|e| e.to_str())
                                    .map(|e| e.eq_ignore_ascii_case("pdf"))
                                    .unwrap_or(false);

                                if is_pdf && OPEN_INAPP_PDF_VIEWER.load(Ordering::SeqCst) {
                                    open_in_app_pdf_viewer(&app_handle_dl, &saved_path);
                                } else if ALWAYS_ASK_SAVE_AS.load(Ordering::SeqCst) {
                                    let app_c = app_handle_dl.clone();
                                    let src = saved_path.clone();
                                    let _ = app_handle_dl.run_on_main_thread(move || {
                                        #[cfg(target_os = "windows")]
                                        {
                                            let hwnd = app_c
                                                .get_webview_window("main")
                                                .and_then(|w| w.hwnd().ok())
                                                .map(|h| h.0)
                                                .unwrap_or(std::ptr::null_mut());
                                            let file_name = src.file_name().and_then(|n| n.to_str()).unwrap_or("download");
                                            let init_dir = LAST_SAVE_DIR
                                                .lock()
                                                .unwrap()
                                                .clone()
                                                .filter(|p| p.is_dir())
                                                .unwrap_or_else(|| src.parent().unwrap_or(std::path::Path::new(".")).to_path_buf());
                                            if let Some(chosen_dest) = show_windows_save_dialog(hwnd, &init_dir, file_name) {
                                                if let Some(parent) = chosen_dest.parent() {
                                                    *LAST_SAVE_DIR.lock().unwrap() = Some(parent.to_path_buf());
                                                }
                                                let final_dest = if std::fs::rename(&src, &chosen_dest).is_ok() {
                                                    chosen_dest
                                                } else if std::fs::copy(&src, &chosen_dest).is_ok() {
                                                    let _ = std::fs::remove_file(&src);
                                                    chosen_dest
                                                } else {
                                                    src.clone()
                                                };
                                                *LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap() = Some(final_dest.clone());
                                                if SHOW_DOWNLOAD_NOTIF.load(Ordering::SeqCst) {
                                                    show_download_finished_toast(&app_c, &final_dest);
                                                }
                                            } else if let Some(mw) = app_c.get_webview_window("main") {
                                                let fn_str = src.file_name().and_then(|n| n.to_str()).unwrap_or("Berkas");
                                                let fsize = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
                                                let js = format!(
                                                    "if(typeof window.waliteShowDownloadModal==='function') window.waliteShowDownloadModal('{}','{}',{});",
                                                    escape_js_str(fn_str),
                                                    escape_js_str(&src.to_string_lossy()),
                                                    fsize
                                                );
                                                let _ = mw.eval(&js);
                                            }
                                        }
                                        #[cfg(target_os = "linux")]
                                        {
                                            let file_name = src.file_name().and_then(|n| n.to_str()).unwrap_or("download");
                                            let init_dir = LAST_SAVE_DIR
                                                .lock()
                                                .unwrap()
                                                .clone()
                                                .filter(|p| p.is_dir())
                                                .unwrap_or_else(|| src.parent().unwrap_or(std::path::Path::new(".")).to_path_buf());
                                            if let Some(chosen_dest) = show_linux_save_dialog(&init_dir, file_name) {
                                                if let Some(parent) = chosen_dest.parent() {
                                                    *LAST_SAVE_DIR.lock().unwrap() = Some(parent.to_path_buf());
                                                }
                                                let final_dest = if std::fs::rename(&src, &chosen_dest).is_ok() {
                                                    chosen_dest
                                                } else if std::fs::copy(&src, &chosen_dest).is_ok() {
                                                    let _ = std::fs::remove_file(&src);
                                                    chosen_dest
                                                } else {
                                                    src.clone()
                                                };
                                                *LAST_CHOSEN_DOWNLOAD_PATH.lock().unwrap() = Some(final_dest.clone());
                                                if SHOW_DOWNLOAD_NOTIF.load(Ordering::SeqCst) {
                                                    show_download_finished_toast(&app_c, &final_dest);
                                                }
                                            } else if let Some(mw) = app_c.get_webview_window("main") {
                                                let fn_str = src.file_name().and_then(|n| n.to_str()).unwrap_or("Berkas");
                                                let fsize = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
                                                let js = format!(
                                                    "if(typeof window.waliteShowDownloadModal==='function') window.waliteShowDownloadModal('{}','{}',{});",
                                                    escape_js_str(fn_str),
                                                    escape_js_str(&src.to_string_lossy()),
                                                    fsize
                                                );
                                                let _ = mw.eval(&js);
                                            }
                                        }
                                        #[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
                                        {
                                            if let Some(mw) = app_c.get_webview_window("main") {
                                                let fn_str = src.file_name().and_then(|n| n.to_str()).unwrap_or("Berkas");
                                                let fsize = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
                                                let js = format!(
                                                    "if(typeof window.waliteShowDownloadModal==='function') window.waliteShowDownloadModal('{}','{}',{});",
                                                    escape_js_str(fn_str),
                                                    escape_js_str(&src.to_string_lossy()),
                                                    fsize
                                                );
                                                let _ = mw.eval(&js);
                                            }
                                        }
                                    });
                                } else {
                                    let fname = saved_path.file_name().and_then(|n| n.to_str()).unwrap_or("Berkas");
                                    let fsize = std::fs::metadata(&saved_path).map(|m| m.len()).unwrap_or(0);
                                    let js = format!(
                                        "if(typeof window.waliteShowDownloadModal==='function') window.waliteShowDownloadModal('{}','{}',{});",
                                        escape_js_str(fname),
                                        escape_js_str(&saved_path.to_string_lossy()),
                                        fsize
                                    );
                                    let _ = webview.eval(&js);
                                }
                            }
                        }
                        true
                    }
                    _ => true,
                }
            });

            let window = builder.build()?;
            let _ = window.show();
            #[cfg(debug_assertions)]
            window.open_devtools();

            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = window.hwnd() {
                enable_dark_title_bar(hwnd.0);
            }

            if let Some(ref st) = saved_state {
                let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition { x: st.x, y: st.y }));
                if st.is_maximized {
                    let _ = window.maximize();
                }
            }

            let window_clone = window.clone();
            window.on_window_event(move |event| {
                match event {
                    WindowEvent::Moved(_) => {
                        save_window_state(&window_clone);
                    }
                    WindowEvent::Resized(_) => {
                        save_window_state(&window_clone);
                        resize_in_app_pdf_viewer(&window_clone);
                    }
                    _ => {}
                }
            });

            #[cfg(target_os = "windows")]
            {
                let app_win = app_handle.clone();
                let _ = window.with_webview(move |wv| unsafe {
                    use webview2_com::Microsoft::Web::WebView2::Win32::{
                        ICoreWebView2Settings3, ICoreWebView2_24, COREWEBVIEW2_KEY_EVENT_KIND,
                        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                        COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
                        COREWEBVIEW2_PHYSICAL_KEY_STATUS,
                    };
                    use webview2_com::{
                        take_pwstr, AcceleratorKeyPressedEventHandler,
                        NotificationReceivedEventHandler,
                    };
                    use windows::core::{Interface, PWSTR};
                    use windows::Win32::UI::Input::KeyboardAndMouse::{
                        GetKeyState, VK_CONTROL, VK_F12, VK_F5, VK_MENU, VK_SHIFT,
                    };

                    let controller = wv.controller();
                    if let Ok(core) = controller.CoreWebView2() {
                        if let Ok(settings) = core.Settings() {
                            if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                                let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                            }
                        }

                        // Native WebView2 NotificationReceived bridge (catches ServiceWorker notifications)
                        if let Ok(core24) = core.cast::<ICoreWebView2_24>() {
                            let app_notif = app_win.clone();
                            let mut notif_token = 0i64;
                            let _ = core24.add_NotificationReceived(
                                &NotificationReceivedEventHandler::create(Box::new(move |_, args| {
                                    let Some(args) = args else {
                                        return Ok(());
                                    };
                                    if let Ok(notif) = args.Notification() {
                                        let mut title_ptr = PWSTR::null();
                                        let mut body_ptr = PWSTR::null();
                                        let mut tag_ptr = PWSTR::null();
                                        let _ = notif.Title(&mut title_ptr);
                                        let _ = notif.Body(&mut body_ptr);
                                        let _ = notif.Tag(&mut tag_ptr);
                                        let title = if !title_ptr.is_null() {
                                            take_pwstr(title_ptr)
                                        } else {
                                            String::new()
                                        };
                                        let body = if !body_ptr.is_null() {
                                            take_pwstr(body_ptr)
                                        } else {
                                            String::new()
                                        };
                                        let tag = if !tag_ptr.is_null() {
                                            take_pwstr(tag_ptr)
                                        } else {
                                            String::new()
                                        };

                                        let _ = args.SetHandled(true);
                                        let _ = notif.ReportShown();

                                        let clean_title = title.trim();
                                        let clean_body = body.trim();
                                        if let Some(call_label) = detect_incoming_call_label(clean_title, clean_body, &tag) {
                                            let caller = if clean_title.is_empty() {
                                                "Kontak WhatsApp"
                                            } else {
                                                clean_title
                                            };
                                            show_incoming_call_toast(&app_notif, caller, call_label);
                                        } else if !clean_body.is_empty() {
                                            let disp = if clean_title.is_empty() {
                                                "WhatsApp"
                                            } else {
                                                clean_title
                                            };
                                            if let Some(mw) = app_notif.get_webview_window("main") {
                                                let sw_js = format!(
                                                    "if(typeof window.__walite_on_sw_notification==='function') window.__walite_on_sw_notification('{}','{}','{}');",
                                                    escape_js_str(disp),
                                                    escape_js_str(clean_body),
                                                    escape_js_str(&tag)
                                                );
                                                let _ = mw.eval(&sw_js);
                                            }
                                        }
                                    }
                                    Ok(())
                                })),
                                &mut notif_token,
                            );
                        }
                    }

                    // Native AcceleratorKeyPressed handler: guarantees Ctrl+H opens Settings
                    // before WebView2 History accelerator or page handlers can swallow it.
                    let app_acc = app_win.clone();
                    let mut acc_token = 0i64;
                    let _ = controller.add_AcceleratorKeyPressed(
                        &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                            let Some(args) = args else {
                                return Ok(());
                            };
                            let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                            let _ = args.KeyEventKind(&mut kind);
                            if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                                && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                            {
                                return Ok(());
                            }
                            let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                            let _ = args.PhysicalKeyStatus(&mut status);
                            if status.WasKeyDown.as_bool() {
                                return Ok(());
                            }
                            let mut vk = 0u32;
                            let _ = args.VirtualKey(&mut vk);

                            let ctrl_down = GetKeyState(VK_CONTROL.0 as i32) < 0;
                            let alt_down = GetKeyState(VK_MENU.0 as i32) < 0;
                            let shift_down = GetKeyState(VK_SHIFT.0 as i32) < 0;

                            // Ctrl + H -> Toggle WaLite Settings Modal
                            if vk == 0x48 && ctrl_down && !alt_down && !shift_down {
                                let _ = args.SetHandled(true);
                                let app_s = app_acc.clone();
                                let _ = app_acc.run_on_main_thread(move || {
                                    if let Some(mw) = app_s.get_webview_window("main") {
                                        let _ = mw.eval("if(typeof window.waliteOpenSettings==='function') window.waliteOpenSettings();");
                                    }
                                });
                            } else if vk == VK_F12.0 as u32 && !ctrl_down && !alt_down && !shift_down {
                                let _ = args.SetHandled(true);
                                let app_d = app_acc.clone();
                                let _ = app_acc.run_on_main_thread(move || {
                                    if let Some(mw) = app_d.get_webview_window("main") {
                                        mw.open_devtools();
                                    }
                                });
                            } else if (vk == VK_F5.0 as u32 || (vk == 0x52 && ctrl_down))
                                && !alt_down
                                && !shift_down
                            {
                                let _ = args.SetHandled(true);
                                let app_r = app_acc.clone();
                                let _ = app_acc.run_on_main_thread(move || {
                                    if let Some(mw) = app_r.get_webview_window("main") {
                                        let _ = mw.eval("window.location.reload();");
                                    }
                                });
                            }
                            Ok(())
                        })),
                        &mut acc_token,
                    );
                });
            }

            #[cfg(target_os = "linux")]
            {
                use gtk::prelude::WidgetExt;
                use webkit2gtk::glib::Cast;
                use webkit2gtk::*;
                let app_handle_linux = app_handle.clone();
                let app_key_linux = app_handle.clone();
                let _ = window.with_webview(move |webview| {
                    let inner = webview.inner();
                    if let Some(settings) = webkit2gtk::WebViewExt::settings(&inner) {
                        settings.set_media_playback_requires_user_gesture(false);
                        settings.set_enable_javascript(true);
                        settings.set_enable_developer_extras(true);
                        // Enable MediaSource (MSE) so WhatsApp Web modern status features (audio notes,
                        // music, stickers, video) pass client capability checks without showing
                        // "Anda telah menerima status, tetapi versi WhatsApp Anda tidak mendukungnya".
                        settings.set_enable_mediasource(true);
                        settings.set_enable_webaudio(true);
                        settings.set_enable_webgl(true);
                        settings.set_enable_media_stream(true);
                        settings.set_enable_media_capabilities(true);
                        settings.set_enable_encrypted_media(true);
                        settings.set_enable_webrtc(true);
                        // Disable site-specific quirks so WebKitGTK doesn't override Chrome UA with an ancient Safari UA
                        settings.set_enable_site_specific_quirks(false);
                    }

                    // Native GTK key handler for Ctrl+H, F12, F5, Ctrl+R
                    inner.connect_key_press_event(move |_wv, ev| {
                        use gtk::gdk::ModifierType;
                        let keyval = ev.keyval();
                        let state = ev.state();
                        let ctrl = state.contains(ModifierType::CONTROL_MASK);
                        let alt = state.contains(ModifierType::MOD1_MASK);
                        let shift = state.contains(ModifierType::SHIFT_MASK);
                        let key_name = keyval.name();
                        let is_h = matches!(key_name.as_deref(), Some("h") | Some("H"));
                        let is_r = matches!(key_name.as_deref(), Some("r") | Some("R"));
                        let is_f12 = matches!(key_name.as_deref(), Some("F12"));
                        let is_f5 = matches!(key_name.as_deref(), Some("F5"));

                        if ctrl && !alt && !shift && is_h {
                            if let Some(mw) = app_key_linux.get_webview_window("main") {
                                let _ = mw.eval("if(typeof window.waliteOpenSettings==='function') window.waliteOpenSettings();");
                            }
                            return webkit2gtk::glib::Propagation::Stop;
                        }
                        if is_f12 && !ctrl && !alt && !shift {
                            if let Some(mw) = app_key_linux.get_webview_window("main") {
                                mw.open_devtools();
                            }
                            return webkit2gtk::glib::Propagation::Stop;
                        }
                        if (is_f5 || (ctrl && is_r)) && !alt && !shift {
                            if let Some(mw) = app_key_linux.get_webview_window("main") {
                                let _ = mw.eval("window.location.reload();");
                            }
                            return webkit2gtk::glib::Propagation::Stop;
                        }
                        webkit2gtk::glib::Propagation::Proceed
                    });

                    // Enforce AutoplayPolicy::Allow on ALL navigations so video and status audio
                    // are never muted by WebKitGTK's default ALLOW_WITHOUT_SOUND policy.
                    // Also handles internal navigation and routes external links to host browser.
                    inner.connect_decide_policy(move |_wv, decision, decision_type| {
                        if decision_type == PolicyDecisionType::NavigationAction {
                            if let Some(policy) = decision.dynamic_cast_ref::<NavigationPolicyDecision>() {
                                if let Some(nav_action) = policy.navigation_action() {
                                    if let Some(uri_req) = nav_action.request() {
                                        if let Some(uri) = uri_req.uri() {
                                            let uri_str = uri.as_str();
                                            if let Ok(parsed_url) = Url::parse(uri_str) {
                                                if parsed_url.scheme() == "walite-action" {
                                                    handle_walite_action(&app_handle_linux, &parsed_url);
                                                    decision.ignore();
                                                    return true;
                                                }
                                                if is_allowed_internal_url(&parsed_url) {
                                                    let policies = WebsitePolicies::builder()
                                                        .autoplay(AutoplayPolicy::Allow)
                                                        .build();
                                                    decision.use_with_policies(&policies);
                                                    return true;
                                                } else {
                                                    decision.ignore();
                                                    if is_safe_external_scheme(parsed_url.scheme()) {
                                                        open_in_default_browser(uri_str);
                                                    }
                                                    return true;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            let policies = WebsitePolicies::builder()
                                .autoplay(AutoplayPolicy::Allow)
                                .build();
                            decision.use_with_policies(&policies);
                            return true;
                        }
                        false
                    });
                });
            }

            if let Some(icon) = final_icon {
                let _ = window.set_icon(icon.clone());
            }

            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = window.hwnd() {
                unsafe {
                    #[link(name = "user32")]
                    extern "system" {
                        fn GetModuleHandleW(lpModuleName: *const u16) -> isize;
                        fn LoadIconW(hInstance: isize, lpIconName: *const u16) -> isize;
                        fn SendMessageW(hWnd: *mut std::ffi::c_void, Msg: u32, wParam: usize, lParam: isize) -> isize;
                        fn ChangeWindowMessageFilterEx(
                            hWnd: *mut std::ffi::c_void,
                            message: u32,
                            action: u32,
                            pChangeFilterStruct: *mut std::ffi::c_void,
                        ) -> i32;
                    }
                    let h_instance = GetModuleHandleW(std::ptr::null());
                    // 32512 is IDI_APPLICATION used by winres/tauri-build
                    let mut h_icon = LoadIconW(h_instance, 32512 as *const u16);
                    if h_icon == 0 {
                        h_icon = LoadIconW(h_instance, 1 as *const u16);
                    }
                    if h_icon != 0 {
                        const WM_SETICON: u32 = 0x0080;
                        const ICON_SMALL: usize = 0;
                        const ICON_BIG: usize = 1;
                        SendMessageW(hwnd.0, WM_SETICON, ICON_BIG, h_icon);
                        SendMessageW(hwnd.0, WM_SETICON, ICON_SMALL, h_icon);
                    }

                    // Ensure Windows Explorer drag-and-drop messages bypass any UIPI restrictions
                    const WM_DROPFILES: u32 = 0x0233;
                    const WM_COPYDATA: u32 = 0x004A;
                    const WM_COPYGLOBALDATA: u32 = 0x0049;
                    const MSGFLT_ALLOW: u32 = 1;
                    let _ = ChangeWindowMessageFilterEx(hwnd.0, WM_DROPFILES, MSGFLT_ALLOW, std::ptr::null_mut());
                    let _ = ChangeWindowMessageFilterEx(hwnd.0, WM_COPYDATA, MSGFLT_ALLOW, std::ptr::null_mut());
                    let _ = ChangeWindowMessageFilterEx(hwnd.0, WM_COPYGLOBALDATA, MSGFLT_ALLOW, std::ptr::null_mut());
                }
            }

            // System tray setup (Modeled on Official WhatsApp Desktop Windows TrayIconManager + WaLite Settings)
            let open_item = MenuItem::with_id(app, "open", "Buka WaLite", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", "Pengaturan (Ctrl+H)", true, None::<&str>)?;
            let reload_item = MenuItem::with_id(app, "reload", "Muat Ulang", true, None::<&str>)?;
            let autostart_item = CheckMenuItem::with_id(
                app,
                "toggle_autostart",
                "Jalankan Saat Windows Menyala",
                true,
                is_run_on_startup_enabled(),
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(app, "quit", "Keluar", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&open_item, &settings_item, &reload_item, &autostart_item, &quit_item])?;

            let autostart_item_clone = autostart_item.clone();
            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                    "settings" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                            let _ = window.eval("if(typeof window.waliteOpenSettings==='function') window.waliteOpenSettings();");
                        }
                    }
                    "reload" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.eval("window.location.reload();");
                        }
                    }
                    "toggle_autostart" => {
                        let next_state = !is_run_on_startup_enabled();
                        set_run_on_startup(next_state);
                        let _ = autostart_item_clone.set_checked(next_state);
                    }
                    "quit" => {
                        graceful_force_quit(app);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                });

            if let Some(icon) = final_icon {
                tray_builder = tray_builder.icon(icon.clone());
            }

            tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    if !IS_QUITTING.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running WaLite application");
}
