use std::fs;
use std::process::Command;
use std::sync::Mutex;
use serde::Deserialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

#[derive(Debug, Deserialize)]
pub struct DialogFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

struct LaunchArg(Mutex<Option<String>>);

/// The path most recently returned by `save_dialog`; `write_file_bytes` may use it once.
struct ExportWriteGrant(Mutex<Option<String>>);

fn consume_write_grant(grant: &mut Option<String>, path: &str) -> Result<(), String> {
    match grant.take() {
        Some(granted) if granted == path => Ok(()),
        Some(_) => Err("Write refused: path does not match the chosen save location".to_string()),
        None => Err("Write refused: no save location was chosen".to_string()),
    }
}

#[tauri::command]
fn read_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_file(path: String, content: String) -> Result<(), String> {
    if let Some(parent) = std::path::Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    fs::write(&path, content).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_file_bytes(
    state: tauri::State<ExportWriteGrant>,
    path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    {
        let mut grant = state
            .0
            .lock()
            .map_err(|_| "Write refused: export grant unavailable".to_string())?;
        consume_write_grant(&mut grant, &path)?;
    }
    fs::write(&path, bytes).map_err(|e| e.to_string())
}

// ----- Images linked from the open document -----
//
// The preview reads images that Markdown links by relative path through
// `read_document_image`. Reads are confined to the document's folder and its
// subfolders: the target is canonicalized (resolving `..`, symlinks and
// junctions) and must still sit under the canonical folder. Only image
// extensions are served, so a document can't pull in arbitrary files beside it.

const DOCUMENT_IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif",
];
const MAX_DOCUMENT_IMAGE_BYTES: u64 = 50 * 1024 * 1024;

fn resolve_document_image(
    doc_path: &std::path::Path,
    rel_path: &str,
) -> Result<std::path::PathBuf, String> {
    use std::path::Component;
    let folder = doc_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "Document has no folder".to_string())?;
    let folder = fs::canonicalize(folder).map_err(|_| "Document folder not found".to_string())?;
    let rel = std::path::Path::new(rel_path);
    if rel_path.is_empty()
        || rel
            .components()
            .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir))
    {
        return Err("Image path must be relative to the document".to_string());
    }
    let target = fs::canonicalize(folder.join(rel)).map_err(|_| "Image not found".to_string())?;
    if !target.starts_with(&folder) {
        return Err("Image is outside the document folder".to_string());
    }
    let is_image = target
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| DOCUMENT_IMAGE_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()));
    if !is_image || !target.is_file() {
        return Err("Not an image file".to_string());
    }
    Ok(target)
}

#[tauri::command]
async fn read_document_image(
    doc_path: String,
    rel_path: String,
) -> Result<tauri::ipc::Response, String> {
    let target = resolve_document_image(std::path::Path::new(&doc_path), &rel_path)?;
    let size = fs::metadata(&target).map_err(|e| e.to_string())?.len();
    if size > MAX_DOCUMENT_IMAGE_BYTES {
        return Err("Image is too large".to_string());
    }
    let bytes = fs::read(&target).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[tauri::command]
async fn open_dialog(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let file_path = app
        .dialog()
        .file()
        .add_filter("Markdown", &["md", "markdown"])
        .blocking_pick_file();
    Ok(file_path.map(|fp| fp.to_string()))
}

#[tauri::command]
async fn save_dialog(
    app: tauri::AppHandle,
    state: tauri::State<'_, ExportWriteGrant>,
    default_name: String,
    filters: Option<Vec<DialogFilter>>,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file().set_file_name(&default_name);
    let resolved_filters = filters.unwrap_or_else(|| {
        vec![DialogFilter {
            name: "Markdown".to_string(),
            extensions: vec!["md".to_string(), "markdown".to_string()],
        }]
    });
    for f in &resolved_filters {
        let exts: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
        builder = builder.add_filter(&f.name, &exts);
    }
    let file_path = builder.blocking_save_file();
    let chosen = file_path.map(|fp| fp.to_string());
    if let Ok(mut grant) = state.0.lock() {
        *grant = chosen.clone();
    }
    Ok(chosen)
}

#[tauri::command]
async fn confirm_discard(app: tauri::AppHandle) -> Result<bool, String> {
    let confirmed = app
        .dialog()
        .message("You have unsaved changes. Discard and continue?")
        .title("Unsaved Changes")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel)
        .blocking_show();
    Ok(confirmed)
}

const CLOSE_SAVE_LABEL: &str = "Save All";
const CLOSE_DISCARD_LABEL: &str = "Don't Save";
const CLOSE_CANCEL_LABEL: &str = "Cancel";

/// Body of the unsaved-changes prompt shown before closing tabs.
fn close_tabs_message(file_names: &[String]) -> String {
    let list = file_names
        .iter()
        .map(|name| format!("  \u{2022} {name}"))
        .collect::<Vec<_>>()
        .join("\n");
    let what = if file_names.len() == 1 { "this file" } else { "these files" };
    format!(
        "Save changes to {what} before closing?\n\n{list}\n\nYour changes will be lost if you don't save them."
    )
}

/// Maps the clicked button to "save", "discard" or "cancel". Anything that
/// isn't Save All or Don't Save (Esc, the title-bar X) is "cancel".
fn close_tabs_choice(result: &MessageDialogResult) -> &'static str {
    match result {
        MessageDialogResult::Custom(label) if label == CLOSE_SAVE_LABEL => "save",
        MessageDialogResult::Custom(label) if label == CLOSE_DISCARD_LABEL => "discard",
        MessageDialogResult::Yes => "save",
        MessageDialogResult::No => "discard",
        _ => "cancel",
    }
}

/// One prompt for every dirty tab a close would discard.
#[tauri::command]
async fn confirm_close_tabs(
    app: tauri::AppHandle,
    file_names: Vec<String>,
) -> Result<String, String> {
    let result = app
        .dialog()
        .message(close_tabs_message(&file_names))
        .title("Unsaved Changes")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNoCancelCustom(
            CLOSE_SAVE_LABEL.to_string(),
            CLOSE_DISCARD_LABEL.to_string(),
            CLOSE_CANCEL_LABEL.to_string(),
        ))
        .blocking_show_with_result();
    Ok(close_tabs_choice(&result).to_string())
}

#[tauri::command]
fn get_app_data_dir(app: tauri::AppHandle) -> Result<String, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn take_launch_arg(state: tauri::State<LaunchArg>) -> Option<String> {
    state.0.lock().ok().and_then(|mut g| g.take())
}

fn snapshot_dir(app: &tauri::AppHandle, slug: &str) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("snapshots").join(slug))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_snapshots(app: tauri::AppHandle, slug: String) -> Result<Vec<String>, String> {
    let dir = snapshot_dir(&app, &slug)?;
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut entries: Vec<String> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.ends_with(".md") {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    entries.sort();
    Ok(entries)
}

#[tauri::command]
fn write_snapshot(
    app: tauri::AppHandle,
    slug: String,
    filename: String,
    content: String,
    max_keep: usize,
) -> Result<(), String> {
    let dir = snapshot_dir(&app, &slug)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(&filename);
    std::fs::write(&path, &content).map_err(|e| e.to_string())?;

    let mut entries: Vec<_> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".md"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    if entries.len() > max_keep {
        for old in &entries[..entries.len() - max_keep] {
            let _ = std::fs::remove_file(old.path());
        }
    }
    Ok(())
}

#[tauri::command]
fn read_snapshot(
    app: tauri::AppHandle,
    slug: String,
    filename: String,
) -> Result<String, String> {
    let path = snapshot_dir(&app, &slug)?.join(&filename);
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

// ----- File association (Windows, per-user / HKCU) -----
//
// Writes HKCU\Software\Classes keys so double-clicking a `.md` file in
// Explorer opens this app. HKCU does not require admin elevation, which lets
// the portable .exe register itself on first run. The four keys mirror the
// classic Windows file-association layout:
//   .md          -> ProgID "GHSMarkdownEditor"
//   GHSMarkdownEditor          (default value: friendly type name)
//   GHSMarkdownEditor\DefaultIcon  -> "<exe>,0"
//   GHSMarkdownEditor\shell\open\command  -> "\"<exe>\" \"%1\""
//
// `reg.exe` lives in System32 which is always on PATH on Windows; we use it
// rather than pulling in the `winreg` crate to keep the dep graph tight.

fn run_reg_add(args: &[&str], context: &str) -> Result<(), String> {
    let output = Command::new("reg")
        .args(["add"])
        .args(args)
        .args(["/f"])
        .output()
        .map_err(|e| format!("{}: failed to spawn reg.exe: {}", context, e))?;
    if !output.status.success() {
        return Err(format!(
            "{}: reg add failed: {}",
            context,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

#[tauri::command]
fn register_file_association() -> Result<bool, String> {
    let exe_path = std::env::current_exe()
        .map_err(|e| format!("current_exe failed: {}", e))?
        .to_string_lossy()
        .to_string();

    run_reg_add(
        &[r"HKCU\Software\Classes\.md", "/ve", "/d", "GHSMarkdownEditor"],
        "associate .md",
    )?;
    run_reg_add(
        &[
            r"HKCU\Software\Classes\GHSMarkdownEditor",
            "/ve",
            "/d",
            "GHS Markdown Editor Document",
        ],
        "set ProgID display name",
    )?;
    let icon_value = format!("{},0", exe_path);
    run_reg_add(
        &[
            r"HKCU\Software\Classes\GHSMarkdownEditor\DefaultIcon",
            "/ve",
            "/d",
            &icon_value,
        ],
        "set default icon",
    )?;
    let open_cmd = format!("\"{}\" \"%1\"", exe_path);
    run_reg_add(
        &[
            r"HKCU\Software\Classes\GHSMarkdownEditor\shell\open\command",
            "/ve",
            "/d",
            &open_cmd,
        ],
        "set open command",
    )?;

    // Best-effort shell refresh. `assoc` for HKCU may emit a warning but the
    // registry write above is what actually takes effect; some shell surfaces
    // refresh on the next user logon regardless.
    let _ = Command::new("cmd")
        .args(["/c", "assoc", ".md=GHSMarkdownEditor"])
        .output();

    Ok(true)
}

#[tauri::command]
fn check_file_association() -> bool {
    let output = Command::new("reg")
        .args(["query", r"HKCU\Software\Classes\.md", "/ve"])
        .output();
    match output {
        Ok(o) => String::from_utf8_lossy(&o.stdout).contains("GHSMarkdownEditor"),
        Err(_) => false,
    }
}

// ----- Editor right-click context menu -----
//
// Built per-popup so the Word Wrap / Show Line Numbers checkmarks reflect the
// current frontend state at the moment of the right-click. Item clicks fire
// through the existing app.on_menu_event handler, which emits the "menu-event"
// payload to the frontend — the same pipe used by the top-level menu bar. The
// frontend distinguishes context-menu events by their `ctx_*` ID prefix.
//
// Predefined cut/copy/paste/select-all are routed by the WebView itself, do
// not fire through on_menu_event, and are intentionally label-overridden via
// `with_text` so they read in plain English even on non-English Windows
// builds.
#[tauri::command]
async fn show_editor_context_menu(
    app: tauri::AppHandle,
    word_wrap: bool,
    show_line_numbers: bool,
) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;

    let bold = MenuItem::with_id(&app, "ctx_bold", "Bold", true, Some("Ctrl+B"))
        .map_err(|e| e.to_string())?;
    let italic = MenuItem::with_id(&app, "ctx_italic", "Italic", true, Some("Ctrl+I"))
        .map_err(|e| e.to_string())?;
    let strike = MenuItem::with_id(&app, "ctx_strike", "Strikethrough", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let inline_code =
        MenuItem::with_id(&app, "ctx_inline_code", "Inline Code", true, None::<&str>)
            .map_err(|e| e.to_string())?;
    let code_block =
        MenuItem::with_id(&app, "ctx_code_block", "Code Block...", true, None::<&str>)
            .map_err(|e| e.to_string())?;

    let h1 = MenuItem::with_id(&app, "ctx_h1", "H1", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let h2 = MenuItem::with_id(&app, "ctx_h2", "H2", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let h3 = MenuItem::with_id(&app, "ctx_h3", "H3", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let h4 = MenuItem::with_id(&app, "ctx_h4", "H4", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let h5 = MenuItem::with_id(&app, "ctx_h5", "H5", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let h6 = MenuItem::with_id(&app, "ctx_h6", "H6", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let heading_sub =
        Submenu::with_items(&app, "Heading", true, &[&h1, &h2, &h3, &h4, &h5, &h6])
            .map_err(|e| e.to_string())?;

    let link = MenuItem::with_id(&app, "ctx_link", "Link", true, Some("Ctrl+K"))
        .map_err(|e| e.to_string())?;
    let image = MenuItem::with_id(&app, "ctx_image", "Image", true, None::<&str>)
        .map_err(|e| e.to_string())?;

    let sep1 = PredefinedMenuItem::separator(&app).map_err(|e| e.to_string())?;

    let word_wrap_item = CheckMenuItem::with_id(
        &app,
        "ctx_word_wrap",
        "Word Wrap",
        true,
        word_wrap,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let line_numbers_item = CheckMenuItem::with_id(
        &app,
        "ctx_line_numbers",
        "Show Line Numbers",
        true,
        show_line_numbers,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    let sep2 = PredefinedMenuItem::separator(&app).map_err(|e| e.to_string())?;

    let cut = PredefinedMenuItem::cut(&app, Some("Cut")).map_err(|e| e.to_string())?;
    let copy = PredefinedMenuItem::copy(&app, Some("Copy")).map_err(|e| e.to_string())?;
    let paste = PredefinedMenuItem::paste(&app, Some("Paste")).map_err(|e| e.to_string())?;
    let select_all =
        PredefinedMenuItem::select_all(&app, Some("Select All")).map_err(|e| e.to_string())?;

    let sep3 = PredefinedMenuItem::separator(&app).map_err(|e| e.to_string())?;

    let save = MenuItem::with_id(&app, "ctx_save", "Save", true, Some("Ctrl+S"))
        .map_err(|e| e.to_string())?;
    let save_as = MenuItem::with_id(&app, "ctx_save_as", "Save As...", true, Some("Ctrl+Shift+S"))
        .map_err(|e| e.to_string())?;

    let menu = Menu::with_items(
        &app,
        &[
            &bold,
            &italic,
            &strike,
            &inline_code,
            &code_block,
            &heading_sub,
            &link,
            &image,
            &sep1,
            &word_wrap_item,
            &line_numbers_item,
            &sep2,
            &cut,
            &copy,
            &paste,
            &select_all,
            &sep3,
            &save,
            &save_as,
        ],
    )
    .map_err(|e| e.to_string())?;

    window
        .popup_menu(&menu)
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ----- Tab right-click menu -----
//
// Same pipe as the editor context menu: item clicks reach the frontend as
// `menu-event` payloads with a `tab_*` ID. The frontend remembers which tab was
// right-clicked before invoking this, so the IDs don't carry it.
#[tauri::command]
async fn show_tab_context_menu(
    app: tauri::AppHandle,
    can_close_others: bool,
    can_close_right: bool,
) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;

    let close = MenuItem::with_id(&app, "tab_close", "Close", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let close_others =
        MenuItem::with_id(&app, "tab_close_others", "Close Others", can_close_others, None::<&str>)
            .map_err(|e| e.to_string())?;
    let close_right = MenuItem::with_id(
        &app,
        "tab_close_right",
        "Close Tabs to the Right",
        can_close_right,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep = PredefinedMenuItem::separator(&app).map_err(|e| e.to_string())?;
    let close_all =
        MenuItem::with_id(&app, "tab_close_all", "Close All Tabs", true, Some("Ctrl+Shift+W"))
            .map_err(|e| e.to_string())?;

    let menu = Menu::with_items(&app, &[&close, &close_others, &close_right, &sep, &close_all])
        .map_err(|e| e.to_string())?;
    window.popup_menu(&menu).map_err(|e| e.to_string())?;
    Ok(())
}

fn build_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let file_menu = Submenu::with_items(
        app,
        "&File",
        true,
        &[
            &MenuItem::with_id(app, "new", "New", true, Some("CmdOrCtrl+N"))?,
            &MenuItem::with_id(app, "open", "Open...", true, Some("CmdOrCtrl+O"))?,
            &MenuItem::with_id(app, "save", "Save", true, Some("CmdOrCtrl+S"))?,
            &MenuItem::with_id(app, "save_as", "Save As...", true, Some("CmdOrCtrl+Shift+S"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "close_all", "Close All Tabs", true, Some("CmdOrCtrl+Shift+W"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "exit", "Exit", true, None::<&str>)?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "&Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app,
        "&View",
        true,
        &[
            &MenuItem::with_id(app, "view_write", "Write", true, None::<&str>)?,
            &MenuItem::with_id(app, "view_split", "Split", true, None::<&str>)?,
            &MenuItem::with_id(app, "view_preview", "Preview", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "toggle_sidebar", "Toggle Sidebar", true, None::<&str>)?,
        ],
    )?;

    let export_menu = Submenu::with_items(
        app,
        "E&xport",
        true,
        &[
            &MenuItem::with_id(app, "export_dialog", "Export…", true, Some("CmdOrCtrl+Shift+E"))?,
            &MenuItem::with_id(app, "export_preview", "Preview & Export…", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "export_html_styled", "HTML (Styled)", true, None::<&str>)?,
            &MenuItem::with_id(app, "export_html_clean", "HTML (Clean)", true, None::<&str>)?,
            &MenuItem::with_id(app, "export_docx", "Word Document (.docx)", true, None::<&str>)?,
            &MenuItem::with_id(app, "export_text", "Plain Text", true, None::<&str>)?,
            &MenuItem::with_id(app, "export_pdf", "PDF (Print to PDF)...", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "export_copy_md", "Copy Markdown", true, None::<&str>)?,
        ],
    )?;

    let help_menu = Submenu::with_items(
        app,
        "&Help",
        true,
        &[
            &MenuItem::with_id(app, "show_help", "Help & Keyboard Shortcuts", true, Some("F1"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "show_about", "About GHS Markdown Editor", true, None::<&str>)?,
        ],
    )?;

    Menu::with_items(
        app,
        &[&file_menu, &edit_menu, &view_menu, &export_menu, &help_menu],
    )
}

// Pull a `.md` / `.markdown` path out of an argv slice, stripping any
// surrounding double quotes that Windows file association sometimes
// leaves on the arg. Used both at cold-launch (env::args) and when a
// second instance hands its argv off to the running one.
fn extract_markdown_path(args: &[String]) -> Option<String> {
    args.iter().skip(1).find_map(|a| {
        let clean = a.trim_matches('"');
        let lower = clean.to_lowercase();
        if (lower.ends_with(".md") || lower.ends_with(".markdown"))
            && std::path::Path::new(clean).exists()
        {
            Some(clean.to_string())
        } else {
            None
        }
    })
}

fn is_app_origin(url: &tauri::Url, dev_origin: Option<&tauri::Url>) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost")
                || dev_origin.is_some_and(|dev| {
                    url.scheme() == dev.scheme()
                        && url.host_str() == dev.host_str()
                        && url.port_or_known_default() == dev.port_or_known_default()
                })
        }
        _ => false,
    }
}

/// True for navigations that belong to the app itself; everything else is cancelled.
fn is_app_navigation(url: &tauri::Url, dev_origin: Option<&tauri::Url>) -> bool {
    match url.scheme() {
        "about" => matches!(url.as_str(), "about:blank" | "about:srcdoc"),
        "blob" => {
            let origin = url.origin();
            if !origin.is_tuple() {
                return false;
            }
            tauri::Url::parse(&origin.ascii_serialization())
                .is_ok_and(|inner| is_app_origin(&inner, dev_origin))
        }
        _ => is_app_origin(url, dev_origin),
    }
}

fn navigation_guard() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::<tauri::Wry>::new("navigation-guard")
        .on_navigation(|webview, url| {
            let dev_url = if tauri::is_dev() {
                webview.app_handle().config().build.dev_url.clone()
            } else {
                None
            };
            is_app_navigation(url, dev_url.as_ref())
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let initial_arg = extract_markdown_path(&args);

    tauri::Builder::default()
        // Single-instance must be the first plugin so a second launch is
        // intercepted before any window/state init in the new process.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(path) = extract_markdown_path(&args) {
                let _ = app.emit("open-file-from-arg", path);
            }
            if let Some(window) = app.get_webview_window("main") {
                // Restore the window from the minimized/hidden state Windows
                // file association may leave it in, *then* focus.
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(navigation_guard())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(LaunchArg(Mutex::new(initial_arg)))
        .manage(ExportWriteGrant(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            read_file,
            write_file,
            write_file_bytes,
            read_document_image,
            path_exists,
            open_dialog,
            save_dialog,
            confirm_discard,
            confirm_close_tabs,
            get_app_data_dir,
            take_launch_arg,
            list_snapshots,
            write_snapshot,
            read_snapshot,
            register_file_association,
            check_file_association,
            show_editor_context_menu,
            show_tab_context_menu,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let menu = build_menu(&handle)?;
            // Attach the menu only to the main window. Using app.set_menu
            // would make every later WebviewWindow (e.g. the detached
            // preview window from Fix-J) inherit the menu bar, which is
            // visually wrong for a content-only secondary window.
            // The window is built here (`create: false` in tauri.conf.json) because
            // on_new_window is only available on Rust-side builders.
            let main_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .ok_or("main window config not found")?;
            let main_window = tauri::WebviewWindowBuilder::from_config(app, main_config)?
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            main_window.set_menu(menu)?;

            app.on_menu_event(move |app_handle, event| {
                let _ = app_handle.emit("menu-event", event.id().as_ref().to_string());
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_prompt_lists_every_file() {
        let names = vec!["a.md".to_string(), "Untitled".to_string()];
        let msg = close_tabs_message(&names);
        assert!(msg.contains("these files"));
        assert!(msg.contains("\u{2022} a.md"));
        assert!(msg.contains("\u{2022} Untitled"));
        assert!(close_tabs_message(&names[..1]).contains("this file"));
    }

    #[test]
    fn close_prompt_buttons_map_to_choices() {
        let custom = |s: &str| MessageDialogResult::Custom(s.to_string());
        assert_eq!(close_tabs_choice(&custom(CLOSE_SAVE_LABEL)), "save");
        assert_eq!(close_tabs_choice(&custom(CLOSE_DISCARD_LABEL)), "discard");
        assert_eq!(close_tabs_choice(&custom(CLOSE_CANCEL_LABEL)), "cancel");
        assert_eq!(close_tabs_choice(&MessageDialogResult::Cancel), "cancel");
    }

    #[test]
    fn matching_path_is_consumed() {
        let mut g = Some("a.pdf".to_string());
        assert!(consume_write_grant(&mut g, "a.pdf").is_ok());
        assert_eq!(g, None);
    }

    #[test]
    fn different_path_is_refused() {
        let mut g = Some("a.pdf".to_string());
        assert!(consume_write_grant(&mut g, "c.pdf").is_err());
        assert_eq!(g, None);
    }

    #[test]
    fn no_grant_is_refused() {
        let mut g: Option<String> = None;
        assert!(consume_write_grant(&mut g, "x").is_err());
    }

    #[test]
    fn grant_is_single_use() {
        let mut g = Some("x".to_string());
        assert!(consume_write_grant(&mut g, "x").is_ok());
        assert!(consume_write_grant(&mut g, "x").is_err());
    }

    #[test]
    fn replaced_grant_refuses_old_path() {
        let mut g = Some("old".to_string());
        // A newer dialog replaces the grant before the old path is used.
        g.replace("new".to_string());
        assert!(consume_write_grant(&mut g, "old").is_err());
        g = Some("new".to_string());
        assert!(consume_write_grant(&mut g, "new").is_ok());
    }

    fn fixture_doc() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../test-fixtures/relative-images/docs/guide.md")
    }

    #[test]
    fn image_in_subfolder_resolves() {
        let doc = fixture_doc();
        let p = resolve_document_image(&doc, "screenshots/clerk/clerk-01a-sign-in-email.png")
            .expect("resolves");
        assert!(p.ends_with("clerk-01a-sign-in-email.png"));
        let p = resolve_document_image(&doc, "screenshots/clerk/../clerk/sign in (2).png")
            .expect("dot-dot inside the folder resolves");
        assert!(p.ends_with("sign in (2).png"));
    }

    #[test]
    fn image_outside_folder_is_rejected() {
        let doc = fixture_doc();
        // outside.png exists one level above the document folder.
        assert!(resolve_document_image(&doc, "../outside.png").is_err());
        assert!(resolve_document_image(&doc, "screenshots/../../outside.png").is_err());
        let abs = fixture_doc().parent().unwrap().parent().unwrap().join("outside.png");
        assert!(abs.exists());
        assert!(resolve_document_image(&doc, abs.to_str().unwrap()).is_err());
        assert!(resolve_document_image(&doc, "/outside.png").is_err());
        assert!(resolve_document_image(&doc, "").is_err());
    }

    #[test]
    fn missing_and_non_image_files_are_rejected() {
        let doc = fixture_doc();
        assert!(resolve_document_image(&doc, "screenshots/clerk/missing.png").is_err());
        assert!(resolve_document_image(&doc, "notes.txt").is_err());
        assert!(resolve_document_image(&doc, "guide.md").is_err());
        assert!(resolve_document_image(&doc, "screenshots").is_err());
    }

    #[test]
    fn document_without_folder_is_rejected() {
        assert!(resolve_document_image(std::path::Path::new("guide.md"), "a.png").is_err());
    }

    fn url(s: &str) -> tauri::Url {
        tauri::Url::parse(s).unwrap()
    }

    #[test]
    fn app_urls_are_allowed() {
        let dev = url("http://localhost:1420");
        for u in [
            "http://tauri.localhost/",
            "https://tauri.localhost/x?preview=true",
            "tauri://localhost/",
            "about:blank",
            "about:srcdoc",
            "blob:http://tauri.localhost/6f1c1b9e-0000-4000-8000-000000000000",
        ] {
            assert!(is_app_navigation(&url(u), None), "{u}");
        }
        assert!(is_app_navigation(&url("http://localhost:1420/?preview=true"), Some(&dev)));
    }

    #[test]
    fn foreign_urls_are_blocked() {
        let dev = url("http://localhost:1420");
        assert!(!is_app_navigation(&url("https://example.com/"), None));
        assert!(!is_app_navigation(&url("http://localhost:1421/"), Some(&dev)));
        assert!(!is_app_navigation(&url("http://localhost:1420/"), None));
        assert!(!is_app_navigation(
            &url("blob:https://example.com/6f1c1b9e-0000-4000-8000-000000000000"),
            None
        ));
        assert!(!is_app_navigation(&url("file:///C:/x"), None));
        assert!(!is_app_navigation(&url("data:text/html,x"), None));
        assert!(!is_app_navigation(&url("mailto:a@b.c"), None));
    }
}
