#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    process::{ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};
#[cfg(not(target_os = "linux"))]
use tauri::LogicalPosition;
use tauri::{
    image::Image,
    menu::MenuBuilder,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tokio::sync::oneshot;

type Reply = Result<Value, String>;
type ResultBox<T> = Result<T, Box<dyn std::error::Error>>;
const KEY: &str = "Control+Alt+B";
struct Bridge {
    input: Mutex<ChildStdin>,
    waiting: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    next: AtomicU64,
}
impl Bridge {
    fn send(&self, value: Value) -> Result<(), String> {
        writeln!(self.input.lock().unwrap(), "{}", value).map_err(|e| e.to_string())
    }
}
fn event(app: &AppHandle, value: Value) {
    if let Some(b) = app.try_state::<Bridge>() {
        let _ = b.send(value);
    }
}

// The WebView can only issue viewer requests. Native effects are requested by
// the bundled sidecar, never deserialized from renderer input.
#[tauri::command]
async fn viewer(window: WebviewWindow, method: String, args: Vec<Value>) -> Reply {
    let b = window.state::<Bridge>();
    let id = b.next.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    b.waiting.lock().unwrap().insert(id, tx);
    if let Err(e) = b.send(json!({"id":id,"label":window.label(),"method":method,"args":args})) {
        b.waiting.lock().unwrap().remove(&id);
        return Err(e);
    }
    match tokio::time::timeout(Duration::from_secs(180), rx).await {
        Ok(Ok(result)) => result,
        _ => {
            b.waiting.lock().unwrap().remove(&id);
            Err("Dashboard did not respond. Check activity before retrying.".into())
        }
    }
}
#[cfg(target_os = "macos")]
fn image(alert: bool) -> tauri::Result<Image<'static>> {
    Image::from_bytes(if alert {
        include_bytes!("../../assets/bridgeAlertTemplate.png")
    } else {
        include_bytes!("../../assets/bridgeTemplate.png")
    })
}
#[cfg(not(target_os = "macos"))]
fn image(alert: bool) -> tauri::Result<Image<'static>> {
    // Keep a solid tile behind the mark so it stays legible on either taskbar theme.
    Image::from_bytes(if alert {
        include_bytes!("../../assets/bridgeAlertLight@2x.png")
    } else {
        include_bytes!("../icons/icon.png")
    })
}
fn pin(w: &WebviewWindow, on: bool) -> tauri::Result<()> {
    w.set_always_on_top(on)?;
    #[cfg(target_os = "macos")]
    w.set_visible_on_all_workspaces(on)?;
    Ok(())
}
#[cfg(target_os = "linux")]
fn position_popup(_app: &AppHandle, w: &WebviewWindow) -> ResultBox<()> {
    // AppIndicator does not expose the physical tray rectangle.
    w.center()?;
    Ok(())
}
#[cfg(not(target_os = "linux"))]
fn position_popup(app: &AppHandle, w: &WebviewWindow) -> ResultBox<()> {
    let Some(rect) = app
        .tray_by_id("bridge")
        .and_then(|t| t.rect().ok().flatten())
    else {
        return Ok(());
    };
    let scale = app
        .primary_monitor()?
        .map(|m| m.scale_factor())
        .unwrap_or(1.);
    let p = rect.position.to_logical::<f64>(scale);
    let size = rect.size.to_logical::<f64>(scale);
    if let Some(m) = app
        .monitor_from_point(p.x * scale, p.y * scale)?
        .or(app.primary_monitor()?)
    {
        let area = m.work_area();
        let origin = area.position.to_logical::<f64>(m.scale_factor());
        let screen = area.size.to_logical::<f64>(m.scale_factor());
        let x = (p.x * scale / m.scale_factor() + size.width * scale / m.scale_factor() / 2.
            - 190.)
            .min(origin.x + screen.width - 380.)
            .max(origin.x);
        let y = ((p.y + size.height) * scale / m.scale_factor() + 6.)
            .min(origin.y + screen.height - 510.)
            .max(origin.y);
        w.set_position(LogicalPosition::new(x, y))?;
    }
    Ok(())
}
fn show(app: &AppHandle, label: &str, m: &Value) -> ResultBox<()> {
    let popup = label == "popup";
    let existing = app.get_webview_window(label);
    let w = if let Some(w) = existing {
        event(app, json!({"event":"ready","label":label}));
        w
    } else {
        let platform = if cfg!(windows) {
            "win32"
        } else if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        };
        let url = format!("index.html?mode={label}&platform={platform}");
        let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
            .title("AgentBridge Tauri")
            .visible(false)
            .on_navigation(|url| {
                let local = if cfg!(windows) {
                    url.scheme() == "http"
                        && url.host_str() == Some("tauri.localhost")
                        && url.port().is_none()
                } else {
                    url.scheme() == "tauri" && url.host_str() == Some("localhost")
                };
                local && matches!(url.path(), "/" | "/index.html")
            })
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
        #[cfg(windows)]
        {
            // Separate WebView2 process groups for isolated test/alternate profiles.
            if let Some(profile) = std::env::var_os("AGENT_BRIDGE_VIEWER_PROFILE") {
                builder =
                    builder.data_directory(std::path::PathBuf::from(profile).join("WebView2"));
            }
            builder = builder.disable_drag_drop_handler();
        }
        if popup {
            builder = builder
                .inner_size(380., 510.)
                .decorations(false)
                .resizable(false)
                .skip_taskbar(true);
        } else {
            let b = &m["bounds"];
            let mut width = b["width"].as_f64().unwrap_or(1080.).max(520.);
            let mut height = b["height"].as_f64().unwrap_or(820.).max(360.);
            let mut placed = false;
            for monitor in app.available_monitors()? {
                let scale = monitor.scale_factor();
                let area = monitor.work_area();
                let pos = area.position.to_logical::<f64>(scale);
                let size = area.size.to_logical::<f64>(scale);
                if let (Some(x), Some(y)) = (b["x"].as_f64(), b["y"].as_f64()) {
                    if x < pos.x + size.width
                        && x + width > pos.x
                        && y < pos.y + size.height
                        && y + height > pos.y
                    {
                        width = width.min(size.width);
                        height = height.min(size.height);
                        builder = builder.position(
                            x.min(pos.x + size.width - width).max(pos.x),
                            y.min(pos.y + size.height - height).max(pos.y),
                        );
                        placed = true;
                        break;
                    }
                }
            }
            if !placed {
                builder = builder.center();
            }
            builder = builder.inner_size(width, height).min_inner_size(520., 360.);
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(LogicalPosition::new(14., 12.));
            }
        }
        let w = builder.build()?;
        let handle = app.clone();
        let name = label.to_owned();
        w.on_window_event(move |e| match e {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                event(&handle, json!({"event":"close","label":name}));
            }
            WindowEvent::Focused(false) if popup => event(&handle, json!({"event":"blur"})),
            _ => {}
        });
        w
    };
    pin(&w, popup || m["pinned"] == true)?;
    if popup {
        position_popup(app, &w)?;
    }
    w.unminimize()?;
    w.show()?;
    w.set_focus()?;
    Ok(())
}
fn save_bounds(w: &WebviewWindow) {
    if w.label() != "viewer" {
        return;
    }
    if let (Ok(p), Ok(s), Ok(scale)) = (w.outer_position(), w.inner_size(), w.scale_factor()) {
        let pos = p.to_logical::<i32>(scale);
        let size = s.to_logical::<u32>(scale);
        event(
            w.app_handle(),
            json!({"event":"bounds","bounds":{"x":pos.x,"y":pos.y,"width":size.width,"height":size.height}}),
        );
    }
}
fn native(app: &AppHandle, m: Value) -> ResultBox<Value> {
    let label = m["label"].as_str().unwrap_or("");
    let text = |key: &str| m[key].as_str().unwrap_or("");
    match text("op") {
        "show" => show(app, label, &m)?,
        "hide" => {
            if let Some(w) = app.get_webview_window(label) {
                save_bounds(&w);
                w.hide()?;
            }
        }
        "destroy" => {
            if let Some(w) = app.get_webview_window(label) {
                if !w.is_visible()? {
                    w.destroy()?;
                }
            }
        }
        "update" => {
            if label.is_empty() {
                app.emit("snapshot", &m["data"])?;
            } else {
                app.emit_to(label, "snapshot", &m["data"])?;
            }
        }
        "pin" => {
            if let Some(w) = app.get_webview_window("viewer") {
                pin(&w, m["pinned"] == true)?;
            }
        }
        "tray" => {
            if let Some(t) = app.tray_by_id("bridge") {
                let count = m["active"].as_u64().unwrap_or_default();
                let alert = m["attention"] == true;
                t.set_icon(Some(image(alert)?))?;
                #[cfg(target_os = "macos")]
                t.set_icon_as_template(true)?;
                #[cfg(target_os = "macos")]
                t.set_title(Some(if count == 0 {
                    String::new()
                } else {
                    count.to_string()
                }))?;
                t.set_tooltip(Some(format!(
                    "AgentBridge Tauri · {count} active{}",
                    if alert { " · needs input" } else { "" }
                )))?;
            }
        }
        "shortcut" => {
            let keys = app.global_shortcut();
            let _ = keys.unregister(KEY);
            return Ok(json!(m["enable"] == true && keys.register(KEY).is_ok()));
        }
        "folder" => {
            return Ok(json!(rfd::FileDialog::new()
                .set_title("Choose a project folder")
                .pick_folder()))
        }
        "confirm" => {
            let answer = rfd::MessageDialog::new()
                .set_title(text("title"))
                .set_description(text("detail"))
                .set_buttons(rfd::MessageButtons::OkCancelCustom(
                    "Cancel".into(),
                    text("accept").into(),
                ))
                .show();
            return Ok(json!(
                matches!(answer,rfd::MessageDialogResult::Custom(t) if t==text("accept"))
            ));
        }
        #[cfg(target_os = "macos")]
        "notify" => {
            use mac_notification_sys::{Notification, NotificationResponse};
            let response = Notification::new()
                .title("AgentBridge")
                .message(text("message"))
                .wait_for_click(true)
                .send()?;
            return Ok(json!(matches!(response, NotificationResponse::Click)));
        }
        #[cfg(windows)]
        "copy" => {
            arboard::Clipboard::new()?.set_text(text("text"))?;
        }
        #[cfg(target_os = "linux")]
        "copy" => {
            let content = text("text").to_string();
            app.run_on_main_thread(move || {
                let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
                clipboard.set_text(&content);
                clipboard.store();
            })?;
        }
        #[cfg(target_os = "linux")]
        "notify" => {
            let notification = notify_rust::Notification::new()
                .summary("AgentBridge")
                .body(text("message"))
                .action("default", "View")
                .show()?;
            let mut clicked = false;
            notification.wait_for_action(|action| clicked = action == "default");
            return Ok(json!(clicked));
        }
        #[cfg(windows)]
        "notify" => {
            use tauri_winrt_notification::Toast;
            let (tx, rx) = std::sync::mpsc::channel();
            let toast = Toast::new("com.agentbridge.prototype")
                .title("AgentBridge")
                .text1(text("message"))
                .on_activated(move |_| {
                    let _ = tx.send(true);
                    Ok(())
                });
            toast.show()?;
            return Ok(json!(rx
                .recv_timeout(Duration::from_secs(120))
                .unwrap_or(false)));
        }
        "separate" => {
            Command::new(std::env::current_exe()?)
                .arg("--window")
                .env("AGENT_BRIDGE_HOME", text("stateDir"))
                .env_remove("AGENT_BRIDGE_VIEWER_PROFILE")
                .env("AGENT_BRIDGE_DESKTOP_SEPARATE", "1")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
        }
        "quit" => app.exit(0),
        _ => return Err("Unknown native operation".into()),
    }
    Ok(Value::Null)
}
fn handle(app: &AppHandle, m: Value) {
    let seq = m["seq"].clone();
    let reply = match native(app, m) {
        Ok(v) => json!({"reply":seq,"result":v}),
        Err(e) => {
            eprintln!("AgentBridge: {e}");
            json!({"reply":seq,"error":e.to_string()})
        }
    };
    if !seq.is_null() {
        event(app, reply)
    }
}
// Route repeat launches before creating a tray icon, initializing GTK or
// registering shortcuts. Only the profile owner needs a native UI.
type Messages = std::io::Lines<BufReader<std::process::ChildStdout>>;
fn connect() -> ResultBox<Option<(std::process::Child, Messages)>> {
    let exe = std::env::current_exe()?;
    let bin = exe.parent().ok_or("Missing app directory")?;
    #[cfg(target_os = "macos")]
    let resources = bin.parent().ok_or("Missing bundle")?.join("Resources");
    #[cfg(not(target_os = "macos"))]
    let resources = bin.join("resources");
    let target = std::env::args()
        .skip(1)
        .find_map(|s| {
            if s == "--window" {
                Some("window".into())
            } else {
                s.strip_prefix("--dashboard=").map(String::from)
            }
        })
        .unwrap_or_default();
    let mut command = Command::new(bin.join(if cfg!(windows) { "node.exe" } else { "node" }));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .arg(resources.join("app/desktop/sidecar.mjs"))
        .arg(target)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let first = lines.next().ok_or("Dashboard stopped before startup")??;
    match serde_json::from_str::<Value>(&first)?["op"].as_str() {
        Some("primary") => Ok(Some((child, lines))),
        Some("quit") => {
            drop(child.stdin.take());
            child.wait()?;
            Ok(None)
        }
        _ => Err("Unexpected dashboard startup message".into()),
    }
}

fn start(app: &AppHandle, mut child: std::process::Child, lines: Messages) -> ResultBox<()> {
    let menu = MenuBuilder::new(app)
        .text("window", "Open AgentBridge")
        .text("popup", "Quick view")
        .separator()
        .text("quit", "Quit viewer")
        .build()?;
    let tray = TrayIconBuilder::with_id("bridge")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .icon(image(false)?);
    #[cfg(target_os = "macos")]
    let tray = tray.icon_as_template(true);
    tray.on_menu_event(|app, e| match e.id.as_ref() {
        "quit" => app.exit(0),
        "window" | "popup" => event(app, json!({"event":e.id.as_ref()})),
        _ => {}
    })
    .on_tray_icon_event(|t, e| {
        if matches!(
            e,
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
        ) {
            event(t.app_handle(), json!({"event":"toggle"}));
        }
    })
    .build(app)?;
    app.manage(Bridge {
        input: Mutex::new(child.stdin.take().unwrap()),
        waiting: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
    });
    let app = app.clone();
    thread::spawn(move || {
        for line in lines.map_while(Result::ok) {
            let Ok(m) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id) = m["id"].as_u64() {
                if let Some(tx) = app.state::<Bridge>().waiting.lock().unwrap().remove(&id) {
                    let _ = tx.send(match m["error"].as_str() {
                        Some(e) => Err(e.to_owned()),
                        None => Ok(m["result"].clone()),
                    });
                }
            } else if matches!(m["op"].as_str(), Some("folder" | "confirm" | "notify")) {
                let handle_app = app.clone();
                thread::spawn(move || handle(&handle_app, m));
            } else {
                handle(&app, m)
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        app.exit(1);
    });
    Ok(())
}
fn main() {
    if std::env::var("AGENT_BRIDGE_DELEGATION_DEPTH").is_ok_and(|v| v != "0") {
        std::process::exit(1)
    }
    let Some((child, lines)) = connect().expect("Cannot connect to AgentBridge") else {
        return;
    };
    // Two runtime workers are enough for the IPC pump, regardless of core count.
    if std::env::var_os("TOKIO_WORKER_THREADS").is_none() {
        std::env::set_var("TOKIO_WORKER_THREADS", "2");
    }
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, e| {
                    if e.state == ShortcutState::Pressed {
                        event(app, json!({"event":"toggle","keyboard":true}))
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![viewer])
        .setup(move |app| start(app.handle(), child, lines))
        .build(tauri::generate_context!())
        .expect("Cannot start AgentBridge")
        .run(|app, e| match e {
            RunEvent::ExitRequested {
                api, code: None, ..
            } if app.webview_windows().is_empty() => api.prevent_exit(),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => event(app, json!({"event":"window"})),
            RunEvent::Exit => {
                if let Some(w) = app.get_webview_window("viewer") {
                    save_bounds(&w);
                }
            }
            _ => {}
        })
}
