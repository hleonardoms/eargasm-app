//! Eargasm: system-wide parametric EQ for macOS.
//!
//! Hosts the UI (src/renderer) in a Tauri window, runs the audio engine in-process and
//! keeps working from the menu bar when the window is closed.

mod engine;

use std::fs;
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent, Wry};

use engine::Msg;

const ENGINE_EVENT: &str = "engine:message";

struct Tray {
    icon: TrayIcon<Wry>,
    active: CheckMenuItem<Wry>,
    bypass: CheckMenuItem<Wry>,
}

#[derive(Default)]
struct TrayState {
    running: bool,
    bypass: bool,
}

struct AppState {
    engine: Sender<Msg>,
    tray_state: Mutex<TrayState>,
    tray: Mutex<Option<Tray>>,
}

fn to_renderer(app: &AppHandle, msg: Value) {
    let _ = app.emit(ENGINE_EVENT, msg);
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    // Same folder Electron used (~/Library/Application Support/Eargasm), so existing
    // settings carry over.
    app.path().data_dir().ok().map(|dir| dir.join("Eargasm").join("settings.json"))
}

#[tauri::command]
fn settings_load(app: AppHandle) -> Option<Value> {
    let text = fs::read_to_string(settings_path(&app)?).ok()?;
    serde_json::from_str(&text).ok()
}

#[tauri::command]
fn settings_save(app: AppHandle, settings: Value) -> Result<(), String> {
    let path = settings_path(&app).ok_or("No se encontró la carpeta de ajustes")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_privacy(pane: Option<String>) {
    let pane = pane.unwrap_or_else(|| "Privacy_AudioCapture".into());
    // Only the known panes, so the UI cannot open arbitrary URLs.
    if !pane.starts_with("Privacy_") || !pane.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return;
    }
    let _ = std::process::Command::new("open")
        .arg(format!("x-apple.systempreferences:com.apple.preference.security?{pane}"))
        .spawn();
}

#[tauri::command]
fn engine_send(state: State<AppState>, cmd: Value) {
    let name = cmd["cmd"].as_str().unwrap_or_default().to_string();
    {
        let mut tray = state.tray_state.lock().unwrap();
        match name.as_str() {
            "start" => tray.running = true,
            "stop" => tray.running = false,
            "eq" => tray.bypass = cmd["bypass"].as_bool().unwrap_or(false),
            _ => {}
        }
    }

    let _ = state.engine.send(Msg::Command(cmd));

    if matches!(name.as_str(), "start" | "stop" | "eq") {
        update_tray(&state);
    }
}

fn update_tray(state: &AppState) {
    let (running, bypass) = {
        let s = state.tray_state.lock().unwrap();
        (s.running, s.bypass)
    };
    if let Some(tray) = state.tray.lock().unwrap().as_ref() {
        let _ = tray.icon.set_title(Some(if running && !bypass { "EQ ●" } else { "EQ ○" }));
        let _ = tray.active.set_checked(running);
        let _ = tray.bypass.set_checked(bypass);
    }
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<Tray> {
    let show = MenuItem::with_id(app, "show", "Mostrar Eargasm", true, None::<&str>)?;
    let active = CheckMenuItem::with_id(app, "active", "Ecualizador activo", true, false, None::<&str>)?;
    let bypass = CheckMenuItem::with_id(app, "bypass", "Bypass", true, false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[
        &show,
        &PredefinedMenuItem::separator(app)?,
        &active,
        &bypass,
        &PredefinedMenuItem::separator(app)?,
        &quit,
    ])?;

    let icon = TrayIconBuilder::with_id("main")
        .title("EQ ○")
        .tooltip("Eargasm")
        .menu(&menu)
        .on_menu_event(|app, event| {
            let state = app.state::<AppState>();
            match event.id().as_ref() {
                "show" => show_window(app),
                // The menu bar controls the system chain through the UI, so the saved
                // settings stay in sync. The new state is the opposite of the current one.
                "active" => {
                    let running = state.tray_state.lock().unwrap().running;
                    to_renderer(app, json!({ "type": "tray", "action": if running { "stop" } else { "start" } }));
                    update_tray(&state);
                }
                "bypass" => {
                    let bypass = state.tray_state.lock().unwrap().bypass;
                    to_renderer(app, json!({ "type": "tray", "action": "bypass", "value": !bypass }));
                    update_tray(&state);
                }
                "quit" => app.exit(0),
                _ => {}
            }
        })
        .build(app)?;
    Ok(Tray { icon, active, bypass })
}

fn main() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![engine_send, settings_load, settings_save, open_privacy])
        .setup(|app| {
            let handle = app.handle().clone();
            // EARGASM_DEBUG=1 logs every engine event except the meters to stderr; =all adds them.
            let debug = std::env::var("EARGASM_DEBUG").ok();
            let engine = engine::spawn(move |msg| {
                let meters = msg["type"] == "meters";
                if debug.as_deref().is_some_and(|level| level == "all" || !meters) {
                    eprintln!("[engine] {msg}");
                }
                to_renderer(&handle, msg)
            });
            app.manage(AppState {
                engine,
                tray_state: Mutex::new(TrayState::default()),
                tray: Mutex::new(None),
            });
            let tray = build_tray(app.handle())?;
            *app.state::<AppState>().tray.lock().unwrap() = Some(tray);
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the EQ running from the menu bar.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("no se pudo iniciar Eargasm");

    app.run(|app, event| match event {
        RunEvent::Reopen { .. } => show_window(app),
        RunEvent::Exit => {
            // Tear down the tap and aggregate devices before the process goes away.
            let (done_tx, done_rx) = mpsc::channel();
            if app.state::<AppState>().engine.send(Msg::Quit(done_tx)).is_ok() {
                let _ = done_rx.recv_timeout(Duration::from_secs(3));
            }
        }
        _ => {}
    });
}
