//! Multi-window management, cross-window tab transfer storage and live drag probing.

use crate::error::{AppError, AppResult};
use crate::AppState;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent};

/// Event emitted to a window when the OS asks us to open files while running.
pub const OPEN_FILES_EVENT: &str = "app://open-files";
/// Event emitted to other windows when a shared store entry is modified.
pub const STORE_CHANGED_EVENT: &str = "app://store-changed";
/// Event emitted to a target window asking it to accept a transferred tab.
pub const TAB_TRANSFER_ACCEPT_EVENT: &str = "app://tab-transfer-accept";
/// Event emitted back to the source window once the target has accepted or rejected a transfer.
pub const TAB_TRANSFER_ACK_EVENT: &str = "app://tab-transfer-ack";
/// Event emitted to a target window while a tab is being dragged over it.
pub const TAB_DRAG_OVER_EVENT: &str = "app://tab-drag-over";
/// Event emitted to a target window when a dragged tab leaves it or dragging finishes.
pub const TAB_DRAG_LEAVE_EVENT: &str = "app://tab-drag-leave";
/// Event emitted to a window during whole-app exit so it can resolve unsaved changes.
pub const APP_EXIT_REQUEST_EVENT: &str = "app://exit-request";

/// Maximum payload size for an in-memory tab transfer (matches `DEFAULT_READ_LIMIT`).
pub const MAX_TRANSFER_BYTES: usize = 512 * 1024 * 1024;
/// Unclaimed tab transfers expire after this duration so aborted drags never leak memory.
const TRANSFER_TTL: Duration = Duration::from_secs(120);

/// Initial payload queued for a newly created window until its front-end calls `app_ready`.
#[derive(Debug, Default, Clone)]
pub struct WindowLaunch {
    pub files: Vec<String>,
    pub transfer_id: Option<String>,
    pub transfer_source: Option<String>,
    pub is_primary: bool,
}

/// Options for spawning a reader window.
#[derive(Debug, Default)]
pub struct NewWindowOptions {
    pub files: Vec<String>,
    pub transfer_id: Option<String>,
    pub transfer_source: Option<String>,
    pub is_primary: bool,
    /// Physical cursor coordinates for a tab tear-off (new window aligns its tab bar nearby).
    pub tearoff_cursor: Option<(f64, f64)>,
    /// Label of the window that initiated this creation (used for size & cascade position).
    pub source_window: Option<String>,
}

struct TabTransfer {
    source_window: String,
    payload: Vec<u8>,
    created_at: Instant,
}

#[derive(Clone, Serialize)]
struct OpenFilesPayload {
    files: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreChangedPayload {
    pub name: String,
    pub source_window: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabTransferAcceptPayload {
    pub transfer_id: String,
    pub source_window: String,
    pub insert_index: Option<usize>,
    /// Optional target-viewport CSS coordinates where the dragged tab was released.
    pub drop_x: Option<f64>,
    pub drop_y: Option<f64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabTransferAckPayload {
    pub transfer_id: String,
    pub accepted: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabDragOverPayload {
    pub source_window: String,
    pub title: String,
    /// Cursor position inside the target webview's viewport, in CSS pixels.
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabDragLeavePayload {
    pub source_window: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitRequestPayload {
    pub request_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSummary {
    pub label: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DragProbeResult {
    pub target_window: Option<String>,
    pub target_local_x: Option<f64>,
    pub target_local_y: Option<f64>,
    pub cursor_x: f64,
    pub cursor_y: f64,
    pub outside_source: bool,
}

pub struct WindowManager {
    next_window_id: AtomicU64,
    next_transfer_id: AtomicU64,
    next_exit_id: AtomicU64,
    launches: Mutex<HashMap<String, WindowLaunch>>,
    ready: Mutex<HashSet<String>>,
    /// Window labels ordered from least-recently to most-recently focused.
    focus_order: Mutex<Vec<String>>,
    transfers: Mutex<HashMap<String, TabTransfer>>,
    /// Source window label -> currently highlighted target window label.
    drag_targets: Mutex<HashMap<String, String>>,
    /// Pending exit confirmation channels keyed by request id.
    exit_waiters: Mutex<HashMap<String, mpsc::Sender<bool>>>,
    /// Prevents overlapping whole-app exit prompts.
    exiting: Mutex<bool>,
}

impl Default for WindowManager {
    fn default() -> Self {
        Self {
            next_window_id: AtomicU64::new(0),
            next_transfer_id: AtomicU64::new(0),
            next_exit_id: AtomicU64::new(0),
            launches: Mutex::new(HashMap::new()),
            ready: Mutex::new(HashSet::new()),
            focus_order: Mutex::new(Vec::new()),
            transfers: Mutex::new(HashMap::new()),
            drag_targets: Mutex::new(HashMap::new()),
            exit_waiters: Mutex::new(HashMap::new()),
            exiting: Mutex::new(false),
        }
    }
}

impl WindowManager {
    pub fn next_label(&self, is_primary: bool) -> String {
        if is_primary {
            "main".to_string()
        } else {
            let id = self.next_window_id.fetch_add(1, Ordering::Relaxed) + 1;
            format!("win-{id}")
        }
    }

    pub fn register_launch(&self, label: &str, launch: WindowLaunch) {
        self.launches.lock().insert(label.to_string(), launch);
        self.record_focus(label);
    }

    pub fn queue_files_for(&self, label: &str, files: Vec<String>) {
        if files.is_empty() {
            return;
        }
        let mut launches = self.launches.lock();
        launches.entry(label.to_string()).or_default().files.extend(files);
    }

    pub fn mark_ready(&self, label: &str) -> WindowLaunch {
        self.ready.lock().insert(label.to_string());
        self.record_focus(label);
        self.launches.lock().remove(label).unwrap_or_default()
    }

    pub fn is_ready(&self, label: &str) -> bool {
        self.ready.lock().contains(label)
    }

    pub fn take_pending_files(&self, label: &str) -> Vec<String> {
        let mut launches = self.launches.lock();
        launches.get_mut(label).map(|l| std::mem::take(&mut l.files)).unwrap_or_default()
    }

    pub fn record_focus(&self, label: &str) {
        let mut order = self.focus_order.lock();
        order.retain(|l| l != label);
        order.push(label.to_string());
    }

    /// Labels ordered from most-recently focused to least-recently focused.
    pub fn focus_order_recent_first(&self) -> Vec<String> {
        let mut order = self.focus_order.lock().clone();
        order.reverse();
        order
    }

    pub fn on_destroyed(&self, app: &AppHandle, label: &str) {
        self.ready.lock().remove(label);
        self.launches.lock().remove(label);
        self.focus_order.lock().retain(|l| l != label);
        if let Some(target) = self.drag_targets.lock().remove(label) {
            let _ = app.emit_to(&target, TAB_DRAG_LEAVE_EVENT, TabDragLeavePayload { source_window: label.to_string() });
        }
        // Clear any drag state pointing at this destroyed window.
        self.drag_targets.lock().retain(|_, target| target != label);
        self.prune_transfers();
    }

    fn prune_transfers(&self) {
        let now = Instant::now();
        self.transfers.lock().retain(|_, t| now.duration_since(t.created_at) < TRANSFER_TTL);
    }

    pub fn put_transfer(&self, source_window: String, payload: Vec<u8>) -> AppResult<String> {
        if payload.len() > MAX_TRANSFER_BYTES {
            return Err(AppError::TooLarge(payload.len() as u64));
        }
        self.prune_transfers();
        let id = self.next_transfer_id.fetch_add(1, Ordering::Relaxed) + 1;
        let transfer_id = format!("xfer-{id}");
        self.transfers.lock().insert(
            transfer_id.clone(),
            TabTransfer { source_window, payload, created_at: Instant::now() },
        );
        Ok(transfer_id)
    }

    pub fn take_transfer(&self, transfer_id: &str) -> AppResult<(String, Vec<u8>)> {
        self.transfers
            .lock()
            .remove(transfer_id)
            .map(|t| (t.source_window, t.payload))
            .ok_or_else(|| AppError::NotFound(format!("tab transfer {transfer_id}")))
    }

    pub fn transfer_source(&self, transfer_id: &str) -> Option<String> {
        self.transfers.lock().get(transfer_id).map(|t| t.source_window.clone())
    }

    pub fn cancel_transfer(&self, transfer_id: &str) -> bool {
        self.transfers.lock().remove(transfer_id).is_some()
    }

    pub fn register_exit_waiter(&self) -> (String, mpsc::Receiver<bool>) {
        let id = self.next_exit_id.fetch_add(1, Ordering::Relaxed) + 1;
        let request_id = format!("exit-{id}");
        let (tx, rx) = mpsc::channel();
        self.exit_waiters.lock().insert(request_id.clone(), tx);
        (request_id, rx)
    }

    pub fn resolve_exit_waiter(&self, request_id: &str, proceed: bool) {
        if let Some(tx) = self.exit_waiters.lock().remove(request_id) {
            let _ = tx.send(proceed);
        }
    }

    pub fn cancel_exit_waiter(&self, request_id: &str) {
        self.exit_waiters.lock().remove(request_id);
    }
}

/// Keep WebView2's built-in Ctrl+wheel / Ctrl+± zoom controls disabled while leaving pinch
/// gestures enabled so Windows precision-touchpad pinch reaches the document as synthetic
/// `wheel` (`ctrlKey: true`) events.
#[cfg(target_os = "windows")]
pub fn disable_webview_zoom_controls(window: &WebviewWindow) {
    if let Err(err) = window.with_webview(|wv| unsafe {
        let res = wv
            .controller()
            .CoreWebView2()
            .and_then(|core| core.Settings())
            .and_then(|settings| settings.SetIsZoomControlEnabled(false));
        if let Err(err) = res {
            log::warn!("failed to disable WebView2 zoom controls: {err}");
        }
    }) {
        log::warn!("failed to access WebView2 settings: {err}");
    }
}

/// Create a reader window (either the primary `"main"` window or a secondary `"win-N"` window).
pub fn create_reader_window(app: &AppHandle, options: NewWindowOptions) -> AppResult<WebviewWindow> {
    let state = app.state::<AppState>();
    let mut config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(|| AppError::Internal("missing window configuration".into()))?;

    let label = state.windows.next_label(options.is_primary);
    config.label = label.clone();
    config.create = false;
    config.visible = false;
    if !options.is_primary {
        config.center = false;
    }

    // Queue launch info BEFORE creating the webview so `app_ready` always observes it.
    state.windows.register_launch(
        &label,
        WindowLaunch {
            files: options.files,
            transfer_id: options.transfer_id.clone(),
            transfer_source: options.transfer_source.clone(),
            is_primary: options.is_primary,
        },
    );

    #[allow(unused_mut)]
    let mut builder = tauri::WebviewWindowBuilder::from_config(app, &config)
        .map_err(|e| AppError::Internal(format!("window builder failed: {e}")))?;
    #[cfg(target_os = "windows")]
    {
        builder = builder.zoom_hotkeys_enabled(true);
    }
    let window = match builder.build() {
        Ok(w) => w,
        Err(err) => {
            state.windows.on_destroyed(app, &label);
            return Err(AppError::Internal(format!("failed to create window: {err}")));
        }
    };

    #[cfg(target_os = "windows")]
    disable_webview_zoom_controls(&window);

    if !options.is_primary {
        position_secondary_window(app, &window, options.source_window.as_deref(), options.tearoff_cursor);
    }

    let app_handle = app.clone();
    let win_label = label.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(true) => {
            app_handle.state::<AppState>().windows.record_focus(&win_label);
        }
        WindowEvent::Destroyed => {
            app_handle.state::<AppState>().windows.on_destroyed(&app_handle, &win_label);
        }
        _ => {}
    });

    // Safety net: if the front-end failed to boot, still show the window so the user
    // is not left with an invisible process.
    let handle = app.clone();
    let safety_label = label.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(6));
        if !handle.state::<AppState>().windows.is_ready(&safety_label) {
            if let Some(w) = handle.get_webview_window(&safety_label) {
                log::warn!("front-end for {safety_label} did not report ready in time; showing anyway");
                let _ = w.show();
            }
        }
    });

    Ok(window)
}

fn position_secondary_window(
    app: &AppHandle,
    window: &WebviewWindow,
    source_label: Option<&str>,
    tearoff_cursor: Option<(f64, f64)>,
) {
    let source = source_label.and_then(|l| app.get_webview_window(l));
    let scale = source
        .as_ref()
        .and_then(|w| w.scale_factor().ok())
        .or_else(|| window.scale_factor().ok())
        .unwrap_or(1.0);

    // Choose size: copy the source window's inner size when it is not maximized; otherwise use a
    // comfortable default scaled to the monitor.
    let default_w = (1280.0 * scale).round() as u32;
    let default_h = (840.0 * scale).round() as u32;
    let (mut win_w, mut win_h) = match source.as_ref() {
        Some(src) if !src.is_maximized().unwrap_or(false) => {
            src.inner_size().map(|s| (s.width, s.height)).unwrap_or((default_w, default_h))
        }
        _ => (default_w, default_h),
    };

    // Find the target monitor: for tear-off use the monitor containing the cursor; otherwise the
    // source window's current monitor.
    let monitors = window.available_monitors().unwrap_or_default();
    let monitor = if let Some((cx, cy)) = tearoff_cursor {
        monitors
            .iter()
            .find(|m| {
                let pos = m.position();
                let sz = m.size();
                rect_contains(pos.x as f64, pos.y as f64, sz.width as f64, sz.height as f64, cx, cy)
            })
            .cloned()
    } else {
        source.as_ref().and_then(|s| s.current_monitor().ok().flatten())
    }
    .or_else(|| window.current_monitor().ok().flatten())
    .or_else(|| monitors.into_iter().next());

    if let Some(m) = &monitor {
        let area = m.work_area();
        let max_w = area.size.width.max(760);
        let max_h = area.size.height.max(500);
        win_w = win_w.min(max_w);
        win_h = win_h.min(max_h);
    }

    let _ = window.set_size(PhysicalSize::new(win_w, win_h));
    let outer_sz = window.outer_size().unwrap_or(PhysicalSize::new(win_w, win_h));

    let target_pos = if let Some((cx, cy)) = tearoff_cursor {
        let target_scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(scale);
        if let Some(m) = &monitor {
            let area = m.work_area();
            tearoff_position(
                cx,
                cy,
                outer_sz.width as i32,
                outer_sz.height as i32,
                target_scale,
                area.position.x,
                area.position.y,
                area.size.width as i32,
                area.size.height as i32,
            )
        } else {
            ((cx - 140.0 * target_scale).round() as i32, (cy - 72.0 * target_scale).round() as i32)
        }
    } else if let Some(src) = source.as_ref() {
        let step = (32.0 * scale).round() as i32;
        if src.is_maximized().unwrap_or(false) {
            if let Some(m) = &monitor {
                let area = m.work_area();
                let x = area.position.x + ((area.size.width as i32 - outer_sz.width as i32) / 2).max(0);
                let y = area.position.y + ((area.size.height as i32 - outer_sz.height as i32) / 2).max(0);
                (x, y)
            } else {
                (step, step)
            }
        } else if let Ok(src_pos) = src.outer_position() {
            if let Some(m) = &monitor {
                let area = m.work_area();
                cascaded_position(
                    src_pos.x,
                    src_pos.y,
                    outer_sz.width as i32,
                    outer_sz.height as i32,
                    step,
                    area.position.x,
                    area.position.y,
                    area.size.width as i32,
                    area.size.height as i32,
                )
            } else {
                (src_pos.x + step, src_pos.y + step)
            }
        } else {
            return;
        }
    } else {
        return;
    };

    let _ = window.set_position(PhysicalPosition::new(target_pos.0, target_pos.1));
}

/// Find the most recently focused living reader window.
pub fn preferred_window(app: &AppHandle) -> Option<WebviewWindow> {
    let state = app.state::<AppState>();
    let order = state.windows.focus_order_recent_first();
    for label in &order {
        if let Some(w) = app.get_webview_window(label) {
            return Some(w);
        }
    }
    app.get_webview_window("main").or_else(|| app.webview_windows().into_values().next())
}

pub fn focus_window(window: &WebviewWindow) {
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// Deliver externally opened files (second instance, OS file association) to the active reader
/// window, queuing them if the window is still starting or spawning a new window if none exist.
pub fn deliver_files(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let state = app.state::<AppState>();
    if let Some(window) = preferred_window(app) {
        let label = window.label().to_string();
        if state.windows.is_ready(&label) {
            if let Err(err) = app.emit_to(&label, OPEN_FILES_EVENT, OpenFilesPayload { files: files.clone() }) {
                log::error!("failed to forward files to window {label}: {err}");
                state.windows.queue_files_for(&label, files);
            }
        } else {
            state.windows.queue_files_for(&label, files);
        }
        focus_window(&window);
    } else if let Err(err) = create_reader_window(
        app,
        NewWindowOptions { files, is_primary: false, ..Default::default() },
    ) {
        log::error!("failed to spawn window for external files: {err}");
    }
}

/// Focus the most recently active window (e.g. when a second instance is launched with no files).
pub fn focus_preferred_window(app: &AppHandle) {
    if let Some(window) = preferred_window(app) {
        focus_window(&window);
    }
}

/// Broadcast a shared store update (`settings`, `recent`, `viewstates`, `signatures`) to every
/// other ready window so preferences and recent lists stay in sync across windows.
pub fn broadcast_store_change(app: &AppHandle, source_label: &str, name: &str) {
    if !matches!(name, "settings" | "recent" | "viewstates" | "signatures") {
        return;
    }
    let payload = StoreChangedPayload { name: name.to_string(), source_window: source_label.to_string() };
    for (label, _) in app.webview_windows() {
        if label != source_label {
            let _ = app.emit_to(&label, STORE_CHANGED_EVENT, payload.clone());
        }
    }
}

/// Resolve the live cursor position in physical screen coordinates, falling back to the source
/// window's inner origin plus CSS client coordinates when the platform cannot query global pointer
/// coordinates (e.g. some Wayland compositors).
pub fn resolve_cursor(app: &AppHandle, source: &WebviewWindow, fallback_client_x: f64, fallback_client_y: f64) -> (f64, f64) {
    if let Ok(pos) = app.cursor_position() {
        return (pos.x, pos.y);
    }
    let inner = source.inner_position().unwrap_or(PhysicalPosition::new(0, 0));
    let scale = source.scale_factor().unwrap_or(1.0);
    (inner.x as f64 + fallback_client_x * scale, inner.y as f64 + fallback_client_y * scale)
}

/// Visible window bounds excluding invisible Windows DWM resize shadows while keeping the title bar.
fn visible_bounds(win: &WebviewWindow) -> Option<(f64, f64, f64, f64)> {
    let outer_pos = win.outer_position().ok()?;
    let outer_size = win.outer_size().ok()?;
    if let (Ok(inner_pos), Ok(inner_size)) = (win.inner_position(), win.inner_size()) {
        if inner_size.width > 0 && inner_size.height > 0 {
            let left = inner_pos.x as f64;
            let top = outer_pos.y.min(inner_pos.y) as f64;
            let right = (inner_pos.x + inner_size.width as i32) as f64;
            let bottom = (inner_pos.y + inner_size.height as i32) as f64;
            return Some((left, top, (right - left).max(0.0), (bottom - top).max(0.0)));
        }
    }
    Some((outer_pos.x as f64, outer_pos.y as f64, outer_size.width as f64, outer_size.height as f64))
}

/// Check whether the dragged tab cursor is outside `source` and/or over another YAPR window,
/// updating drag-over highlights on target windows as needed.
pub fn probe_tab_drag(
    app: &AppHandle,
    source: &WebviewWindow,
    title: String,
    fallback_client_x: f64,
    fallback_client_y: f64,
    allow_target_match: bool,
) -> DragProbeResult {
    let source_label = source.label().to_string();
    let (cx, cy) = resolve_cursor(app, source, fallback_client_x, fallback_client_y);

    let in_source = match visible_bounds(source) {
        Some((x, y, w, h)) => rect_contains(x, y, w, h, cx, cy),
        None => false,
    };

    let state = app.state::<AppState>();
    let mut hit: Option<(String, f64, f64)> = None;

    // While the cursor is still over the source window (which is foregrounded during drag), other
    // windows underneath it are occluded. Only target other windows once the pointer leaves the
    // source window bounds.
    if allow_target_match && !in_source {
        let mut order = state.windows.focus_order_recent_first();
        for label in app.webview_windows().keys() {
            if !order.contains(label) {
                order.push(label.clone());
            }
        }
        let mut candidates = Vec::new();
        for label in order {
            if label == source_label || !state.windows.is_ready(&label) {
                continue;
            }
            let Some(win) = app.get_webview_window(&label) else { continue };
            let visible = win.is_visible().unwrap_or(false);
            let minimized = win.is_minimized().unwrap_or(false);
            let Some((bx, by, bw, bh)) = visible_bounds(&win) else { continue };
            let inner_pos = win.inner_position().unwrap_or(PhysicalPosition::new(bx as i32, by as i32));
            let scale = win.scale_factor().unwrap_or(1.0);
            candidates.push(DragCandidate {
                label,
                bounds: (bx, by, bw, bh),
                inner_origin: (inner_pos.x as f64, inner_pos.y as f64),
                scale,
                visible,
                minimized,
            });
        }
        hit = pick_drag_target(cx, cy, &candidates);
    }

    let prev_target = {
        let mut map = state.windows.drag_targets.lock();
        match &hit {
            Some((target, _, _)) => map.insert(source_label.clone(), target.clone()),
            None => map.remove(&source_label),
        }
    };

    if let Some(prev) = prev_target {
        if hit.as_ref().map(|(l, _, _)| l.as_str()) != Some(prev.as_str()) {
            let _ = app.emit_to(&prev, TAB_DRAG_LEAVE_EVENT, TabDragLeavePayload { source_window: source_label.clone() });
        }
    }

    if let Some((ref target, local_x, local_y)) = hit {
        let _ = app.emit_to(
            target,
            TAB_DRAG_OVER_EVENT,
            TabDragOverPayload { source_window: source_label, title, x: local_x, y: local_y },
        );
    }

    DragProbeResult {
        target_window: hit.as_ref().map(|(l, _, _)| l.clone()),
        target_local_x: hit.as_ref().map(|(_, x, _)| *x),
        target_local_y: hit.as_ref().map(|(_, _, y)| *y),
        cursor_x: cx,
        cursor_y: cy,
        outside_source: !in_source,
    }
}

/// Clear any active drag-over highlight initiated by `source_label`.
pub fn end_tab_drag(app: &AppHandle, source_label: &str) {
    let target = app.state::<AppState>().windows.drag_targets.lock().remove(source_label);
    if let Some(target) = target {
        let _ = app.emit_to(&target, TAB_DRAG_LEAVE_EVENT, TabDragLeavePayload { source_window: source_label.to_string() });
    }
}

/// Gracefully close every open window in order. If the user cancels an unsaved-changes prompt in
/// any window, exit stops and remaining windows stay open.
pub async fn request_app_exit(app: AppHandle) -> AppResult<()> {
    let state = app.state::<AppState>();
    {
        let mut exiting = state.windows.exiting.lock();
        if *exiting {
            return Ok(());
        }
        *exiting = true;
    }

    let result = (async {
        let mut labels = state.windows.focus_order_recent_first();
        for label in app.webview_windows().keys() {
            if !labels.contains(label) {
                labels.push(label.clone());
            }
        }
        for label in labels {
            let Some(win) = app.get_webview_window(&label) else { continue };
            if !state.windows.is_ready(&label) {
                let _ = win.destroy();
                continue;
            }
            focus_window(&win);
            let (request_id, rx) = state.windows.register_exit_waiter();
            if app.emit_to(&label, APP_EXIT_REQUEST_EVENT, ExitRequestPayload { request_id: request_id.clone() }).is_err() {
                state.windows.cancel_exit_waiter(&request_id);
                continue;
            }
            let proceed = tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(true))
                .await
                .unwrap_or(false);
            if !proceed {
                break;
            }
        }
        Ok(())
    })
    .await;

    *state.windows.exiting.lock() = false;
    result
}

// ---------------------------------------------------------------------------------------------
// Pure geometry helpers (unit tested)
// ---------------------------------------------------------------------------------------------

pub struct DragCandidate {
    pub label: String,
    /// Visible window outer rect `(x, y, width, height)` in physical screen pixels.
    pub bounds: (f64, f64, f64, f64),
    /// Inner webview client-area origin `(x, y)` in physical screen pixels.
    pub inner_origin: (f64, f64),
    pub scale: f64,
    pub visible: bool,
    pub minimized: bool,
}

/// Pick the topmost visible, non-minimized target window containing physical cursor `(cx, cy)`
/// and convert the cursor into that window's CSS viewport coordinates.
pub fn pick_drag_target(cx: f64, cy: f64, candidates: &[DragCandidate]) -> Option<(String, f64, f64)> {
    for c in candidates {
        if !c.visible || c.minimized {
            continue;
        }
        let (bx, by, bw, bh) = c.bounds;
        if !rect_contains(bx, by, bw, bh, cx, cy) {
            continue;
        }
        let scale = if c.scale > 0.0 { c.scale } else { 1.0 };
        let local_x = (cx - c.inner_origin.0) / scale;
        let local_y = (cy - c.inner_origin.1) / scale;
        return Some((c.label.clone(), local_x, local_y));
    }
    None
}

pub fn rect_contains(x: f64, y: f64, w: f64, h: f64, px: f64, py: f64) -> bool {
    w > 0.0 && h > 0.0 && px >= x && px < x + w && py >= y && py < y + h
}

#[allow(clippy::too_many_arguments)]
pub fn clamp_window_to_area(
    x: i32,
    y: i32,
    win_w: i32,
    win_h: i32,
    area_x: i32,
    area_y: i32,
    area_w: i32,
    area_h: i32,
) -> (i32, i32) {
    let max_x = area_x + (area_w - win_w).max(0);
    let max_y = area_y + (area_h - win_h).max(0);
    (x.clamp(area_x, max_x), y.clamp(area_y, max_y))
}

#[allow(clippy::too_many_arguments)]
pub fn cascaded_position(
    src_x: i32,
    src_y: i32,
    win_w: i32,
    win_h: i32,
    step: i32,
    area_x: i32,
    area_y: i32,
    area_w: i32,
    area_h: i32,
) -> (i32, i32) {
    let mut x = src_x + step;
    let mut y = src_y + step;
    if x + win_w > area_x + area_w {
        x = area_x + step;
    }
    if y + win_h > area_y + area_h {
        y = area_y + step;
    }
    clamp_window_to_area(x, y, win_w, win_h, area_x, area_y, area_w, area_h)
}

#[allow(clippy::too_many_arguments)]
pub fn tearoff_position(
    cursor_x: f64,
    cursor_y: f64,
    win_w: i32,
    win_h: i32,
    scale: f64,
    area_x: i32,
    area_y: i32,
    area_w: i32,
    area_h: i32,
) -> (i32, i32) {
    // Align the newly created window's first tab near the release point.
    let x = (cursor_x - 140.0 * scale).round() as i32;
    let y = (cursor_y - 72.0 * scale).round() as i32;
    clamp_window_to_area(x, y, win_w, win_h, area_x, area_y, area_w, area_h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rect_contains_edges() {
        assert!(rect_contains(100.0, 50.0, 800.0, 600.0, 100.0, 50.0));
        assert!(rect_contains(100.0, 50.0, 800.0, 600.0, 899.9, 649.9));
        assert!(!rect_contains(100.0, 50.0, 800.0, 600.0, 900.0, 50.0));
        assert!(!rect_contains(100.0, 50.0, 800.0, 600.0, 99.9, 50.0));
        assert!(!rect_contains(0.0, 0.0, 0.0, 100.0, 0.0, 0.0));
    }

    #[test]
    fn cascaded_position_wraps_inside_work_area() {
        assert_eq!(cascaded_position(100, 100, 800, 600, 32, 0, 0, 1920, 1040), (132, 132));
        // Near bottom-right corner wraps back to top-left offset rather than falling off screen.
        assert_eq!(cascaded_position(1100, 420, 800, 600, 32, 0, 0, 1920, 1040), (32, 32));
        // Window larger than work area clamps to work-area origin.
        assert_eq!(cascaded_position(100, 100, 2000, 1200, 32, 10, 20, 1920, 1040), (10, 20));
    }

    #[test]
    fn tearoff_position_clamps_to_monitor() {
        assert_eq!(tearoff_position(500.0, 300.0, 800, 600, 1.0, 0, 0, 1920, 1040), (360, 228));
        // Near top-left edge clamps so title bar stays reachable.
        assert_eq!(tearoff_position(40.0, 20.0, 800, 600, 1.5, 0, 0, 1920, 1040), (0, 0));
        // Near bottom-right edge clamps cleanly inside work area.
        assert_eq!(tearoff_position(1900.0, 1020.0, 800, 600, 1.0, 0, 0, 1920, 1040), (1120, 440));
    }

    #[test]
    fn window_manager_tracks_launches_focus_and_transfers() {
        let mgr = WindowManager::default();
        assert_eq!(mgr.next_label(true), "main");
        assert_eq!(mgr.next_label(false), "win-1");
        assert_eq!(mgr.next_label(false), "win-2");

        mgr.register_launch(
            "main",
            WindowLaunch {
                files: vec!["a.pdf".into()],
                transfer_id: None,
                transfer_source: None,
                is_primary: true,
            },
        );
        mgr.queue_files_for("main", vec!["b.pdf".into()]);
        let launch = mgr.mark_ready("main");
        assert!(launch.is_primary);
        assert_eq!(launch.files, vec!["a.pdf", "b.pdf"]);
        assert!(mgr.is_ready("main"));

        mgr.record_focus("win-1");
        mgr.record_focus("main");
        assert_eq!(mgr.focus_order_recent_first(), vec!["main", "win-1"]);

        let tid = mgr.put_transfer("main".into(), vec![1, 2, 3]).unwrap();
        assert_eq!(mgr.transfer_source(&tid).as_deref(), Some("main"));
        let (src, data) = mgr.take_transfer(&tid).unwrap();
        assert_eq!(src, "main");
        assert_eq!(data, vec![1, 2, 3]);
        assert!(mgr.take_transfer(&tid).is_err());
    }

    #[test]
    fn pick_drag_target_respects_z_order_visibility_and_dpi() {
        let candidates = vec![
            DragCandidate {
                label: "minimized".into(),
                bounds: (0.0, 0.0, 1000.0, 800.0),
                inner_origin: (0.0, 40.0),
                scale: 1.0,
                visible: true,
                minimized: true,
            },
            DragCandidate {
                label: "hidden".into(),
                bounds: (0.0, 0.0, 1000.0, 800.0),
                inner_origin: (0.0, 40.0),
                scale: 1.0,
                visible: false,
                minimized: false,
            },
            DragCandidate {
                label: "top".into(),
                bounds: (200.0, 100.0, 900.0, 600.0),
                inner_origin: (200.0, 145.0),
                scale: 1.5,
                visible: true,
                minimized: false,
            },
            DragCandidate {
                label: "bottom".into(),
                bounds: (100.0, 50.0, 900.0, 600.0),
                inner_origin: (100.0, 90.0),
                scale: 1.0,
                visible: true,
                minimized: false,
            },
        ];

        // Inside overlapping region picks topmost visible non-minimized window and converts using its DPI scale.
        let hit = pick_drag_target(350.0, 220.0, &candidates).unwrap();
        assert_eq!(hit.0, "top");
        assert!((hit.1 - 100.0).abs() < 1e-6);
        assert!((hit.2 - 50.0).abs() < 1e-6);

        // Exposed strip of lower window hits "bottom".
        let hit2 = pick_drag_target(150.0, 150.0, &candidates).unwrap();
        assert_eq!(hit2.0, "bottom");
        assert!((hit2.1 - 50.0).abs() < 1e-6);
        assert!((hit2.2 - 60.0).abs() < 1e-6);

        // Outside all windows returns None.
        assert!(pick_drag_target(1500.0, 1500.0, &candidates).is_none());
    }
}
