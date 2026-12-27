//! YetAnotherPDFReader application shell.
//!
//! Responsibilities of the Rust side:
//! * file access for the renderer (sessions with range reads, see [`session`]),
//! * every operation that writes PDF data (delegated to the `yapr-pdf` crate),
//! * crash-safe persistence of settings and other user data ([`store`]),
//! * OS integration: single instance, file associations / command-line files, logging.

mod commands;
mod error;
mod frame;
mod fsutil;
mod ocr;
mod portable;
mod session;
mod store;
mod windows;

use session::Sessions;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use store::Store;
use tauri::Manager;
use tauri_plugin_window_state::StateFlags;
use windows::{NewWindowOptions, WindowManager};

pub struct AppState {
    pub sessions: Arc<Sessions>,
    pub store: Arc<Store>,
    pub windows: WindowManager,
}

impl AppState {
    fn new(store_dir: std::path::PathBuf) -> Self {
        Self {
            sessions: Arc::new(Sessions::default()),
            store: Arc::new(Store::new(store_dir)),
            windows: WindowManager::default(),
        }
    }
}

/// Keep only arguments that point at existing files, resolved against `cwd`.
fn files_from_args<I: IntoIterator<Item = String>>(args: I, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .filter_map(|a| {
            let p = Path::new(&a);
            let full = normalize(&if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) });
            full.is_file().then(|| full.display().to_string())
        })
        .collect()
}

/// Lexically remove `.` and `..` segments (`C:\docs\.\a\..\b.pdf` → `C:\docs\b.pdf`), so the
/// same file always gets the same path in the recent list and view-state store.
fn normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// Never let the webview navigate away from the application (e.g. a link inside a PDF that
/// slipped past the front-end handler). External links are opened by the front-end through
/// the opener plugin after the user's confirmation.
fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|_webview, url| {
            let allowed = match url.scheme() {
                "tauri" | "asset" | "ipc" | "about" | "data" | "blob" => true,
                "http" | "https" => matches!(url.host_str(), Some("localhost") | Some("tauri.localhost") | Some("127.0.0.1")),
                _ => false,
            };
            if !allowed {
                log::warn!("blocked navigation to {url}");
            }
            allowed
        })
        .build()
}

fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!("panic: {info}");
        default_hook(info);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_panic_hook();
    portable::configure_webview();
    let log_target = match portable::root() {
        Some(root) => tauri_plugin_log::TargetKind::Folder { path: root.join("logs"), file_name: None },
        None => tauri_plugin_log::TargetKind::LogDir { file_name: None },
    };

    let log_level = if cfg!(debug_assertions) { log::LevelFilter::Debug } else { log::LevelFilter::Info };

    let isolated = portable::is_isolated_test();
    let mut builder = tauri::Builder::default();
    if !isolated {
        // Must be registered first so a second launch is forwarded before anything else runs.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let files = files_from_args(argv.into_iter().skip(1), Path::new(&cwd));
            log::info!("second instance forwarded {} file(s)", files.len());
            if files.is_empty() {
                windows::focus_preferred_window(app);
            } else {
                windows::deliver_files(app, files);
            }
        }));
    }

    builder = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log_level)
                .level_for("tao", log::LevelFilter::Warn)
                .level_for("wry", log::LevelFilter::Warn)
                .max_file_size(4 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
                .targets([
                    tauri_plugin_log::Target::new(log_target),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                ])
                .build(),
        )
        .plugin(navigation_guard())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    if !isolated {
        builder = builder.plugin(
            tauri_plugin_window_state::Builder::default()
                // Visibility is controlled by the front-end (window starts hidden to avoid a
                // white flash, then `app_ready` shows it). Only persist the primary window's
                // geometry so secondary windows don't pollute `.window-state.json`.
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .with_filter(|label| label == "main")
                .build(),
        );
    }

    let app = builder
        .setup(|app| {
            let data_dir = portable::data_dir(app.handle())?;
            app.manage(AppState::new(data_dir.join("store")));

            let cwd = std::env::current_dir().unwrap_or_default();
            let files = files_from_args(std::env::args().skip(1), &cwd);

            // Create the primary window via the shared helper so Windows enables WebView2 pinch
            // zoom before initial navigation and all windows share uniform event wiring.
            windows::create_reader_window(
                app.handle(),
                NewWindowOptions { files, is_primary: true, ..Default::default() },
            )
            .map_err(|e| std::io::Error::other(e.to_string()))?;

            log::info!(
                "YetAnotherPDFReader {} starting ({} {})",
                app.package_info().version,
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            if let Some(root) = portable::root() {
                log::info!("portable mode, data in {}", root.display());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::doc_open,
            commands::doc_read,
            commands::doc_read_all,
            commands::doc_close,
            commands::doc_check,
            commands::doc_annotations,
            commands::pdf_save,
            commands::pdf_build,
            commands::pdf_page_ops,
            commands::pdf_extract,
            commands::pdf_security_info,
            commands::pdf_security,
            ocr::ocr_recognize,
            commands::pdf_read_annotations,
            commands::pdf_fonts,
            commands::pdf_page_count,
            commands::fs_stat,
            commands::fs_read,
            commands::fs_write,
            commands::fs_copy,
            commands::clipboard_write_image,
            commands::store_read,
            commands::store_write,
            commands::store_remove,
            commands::app_ready,
            commands::app_take_pending_files,
            commands::app_log,
            commands::app_open_folder,
            commands::window_open_new,
            commands::window_list,
            commands::window_count,
            commands::tab_transfer_put,
            commands::tab_transfer_take,
            commands::tab_transfer_cancel,
            commands::tab_detach_to_new_window,
            commands::tab_transfer_to_window,
            commands::tab_transfer_complete,
            commands::tab_drag_update,
            commands::tab_drag_end,
            commands::app_request_exit,
            commands::app_exit_reply,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build the Tauri application");

    app.run(|app, event| {
        // macOS delivers file-association opens as an event instead of argv.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = &event {
            let files: Vec<String> = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.display().to_string())
                .collect();
            windows::deliver_files(app, files);
        }
        if let tauri::RunEvent::Exit = event {
            let open = app.state::<AppState>().sessions.len();
            log::info!("exiting ({open} document session(s) still open)");
            // On Intel Macs ONNX Runtime is a shared library whose static destructors abort the
            // process ("mutex lock failed") once OCR has run. Everything is saved by now (window
            // state is saved by its plugin before this callback), so end without running them.
            #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
            if ocr::engine_loaded() {
                log::logger().flush();
                unsafe extern "C" {
                    fn _exit(status: std::os::raw::c_int) -> !;
                }
                // SAFETY: terminates the process; nothing runs afterwards.
                unsafe { _exit(0) }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_existing_files_are_taken_from_args() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.pdf"), b"%PDF-1.4").unwrap();
        let files = files_from_args(
            vec!["a.pdf".to_string(), "--flag".to_string(), "missing.pdf".to_string()],
            dir.path(),
        );
        assert_eq!(files.len(), 1);
        assert!(files[0].ends_with("a.pdf"));
    }

    #[test]
    fn relative_args_resolve_to_one_spelling() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("a.pdf"), b"%PDF-1.4").unwrap();
        let direct = files_from_args(vec!["a.pdf".to_string()], dir.path());
        let dotted = files_from_args(vec![format!(".{0}sub{0}..{0}a.pdf", std::path::MAIN_SEPARATOR)], dir.path());
        assert_eq!(direct, dotted);
        assert_eq!(normalize(Path::new("/x/../../y/./z")), PathBuf::from("/y/z"));
    }
}
