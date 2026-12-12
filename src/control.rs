//! `herdr-app do <command> [--arg value ... | json]`, `herdr-app ls`, `herdr-app commands`
//! and `herdr-app status`: drive a running window from a shell (agents, tests)
//! over `$HERDR_APP_HOME/herdr-app.sock`, one JSON line each way.

use crate::mods::{self, Request};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(windows)]
use uds_windows::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::Duration;

fn reply_timeout(cmd: &Value) -> Duration {
    if cmd.get("shot").is_some() {
        return Duration::from_secs(30);
    }
    if let Some(name) = cmd.get("do").and_then(Value::as_str) {
        let name = crate::keys::current(name);
        let action = name.split_once(':').map_or(name.as_str(), |(action, _)| action);
        if matches!(action, "space.new" | "tab.new" | "pane.split" | "terminal.open") {
            // Two folders, each with a possible shell fallback, at up to 10s per call.
            return Duration::from_secs(45);
        }
    }
    Duration::from_secs(5)
}

fn socket() -> PathBuf {
    mods::app_dir().join("herdr-app.sock")
}

/// Serves the socket for this window. A live socket means another window owns this home.
pub fn listen(tx: async_channel::Sender<Request>) {
    let path = socket();
    if UnixStream::connect(&path).is_ok() {
        tracing::warn!("another Herdr is serving {}; `herdr-app do` goes there", path.display());
        return;
    }
    let _ = std::fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => return tracing::warn!("cannot serve {}: {e}", path.display()),
    };
    let _ = std::thread::Builder::new().name("herdr-app-control".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let tx = tx.clone();
            std::thread::spawn(move || serve(stream, tx));
        }
    });
}

fn serve(stream: UnixStream, tx: async_channel::Sender<Request>) {
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() {
        return;
    }
    let reply = match serde_json::from_str::<Value>(&line) {
        Ok(cmd) => {
            let timeout = reply_timeout(&cmd);
            let (reply_tx, reply_rx) = std::sync::mpsc::channel();
            let _ = tx.send_blocking(Request::Control { cmd, reply: reply_tx });
            reply_rx.recv_timeout(timeout).unwrap_or_else(|_| json!({ "error": "the window did not answer" }))
        }
        Err(e) => json!({ "error": format!("bad request: {e}") }),
    };
    let _ = (&stream).write_all(format!("{reply}\n").as_bytes());
}

/// One Herdr per home: a second launch brings the running window to the
/// front and quits. True when one is running (even one too busy to answer:
/// a second window would ring every alert twice).
pub fn raise_running() -> bool {
    raise_running_at(&socket())
}

fn raise_running_at(path: &std::path::Path) -> bool {
    let Ok(mut stream) = UnixStream::connect(path) else { return false };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    if stream.write_all(format!("{}\n", json!({ "raise": true })).as_bytes()).is_ok() {
        let _ = BufReader::new(&stream).read_line(&mut String::new());
    }
    true
}

/// The client side; returns the process exit code.
pub fn client(args: &[String]) -> i32 {
    if args == ["commands"] {
        println!("{}", serde_json::to_string_pretty(&crate::commands::listing()).unwrap());
        return 0;
    }
    // A shot resolves late: without an explicit path (and with --pane) the
    // default name comes from the pane itself, which needs the window.
    enum Cmd {
        Shot { path: Option<PathBuf>, pane: Option<String> },
        Json(Value),
    }
    let cmd = match args {
        [verb, rest @ ..] if verb == "shot" && rest.len() <= 3 => {
            // shot [file.png] [--pane <pane-id | terminal address>], either order
            let mut path = None;
            let mut pane: Option<String> = None;
            let mut rest = rest.iter();
            while let Some(arg) = rest.next() {
                if arg == "--pane" {
                    match rest.next() {
                        Some(p) if !p.starts_with("--") => pane = Some(p.clone()),
                        _ => return fail("shot --pane needs a pane id or terminal address"),
                    }
                } else if !arg.starts_with("--") && path.is_none() {
                    path = Some(PathBuf::from(arg.as_str()));
                } else {
                    return fail("usage: herdr-app shot [file.png] [--pane <pane-id | terminal>]");
                }
            }
            Cmd::Shot { path, pane }
        },
        [verb] if verb == "status" => Cmd::Json(json!({ "status": true })),
        [verb] if verb == "ls" => Cmd::Json(json!({ "ls": true })),
        [verb, message] if verb == "feedback" => Cmd::Json(json!({ "do": "app.feedback", "args": { "message": message, "from": "agent" } })),
        [verb, command, rest @ ..] if verb == "do" => match parse_args(rest) {
            Ok(a) => Cmd::Json(json!({ "do": command, "args": a })),
            Err(e) => return fail(&e),
        },
        _ => return fail("usage: herdr-app ls | herdr-app commands | herdr-app status | herdr-app shot [file.png] [--pane <pane-id | terminal>] | herdr-app do <command> [--arg value ... | json]"),
    };
    let mut stream = match UnixStream::connect(socket()) {
        Ok(s) => s,
        Err(_) if args.first().is_some_and(|v| v == "feedback") => {
            let body = crate::feedback::draft(&args[1], "", 0, "agent", "other");
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
            eprintln!("Herdr must be open to review and send this feedback. Nothing was sent; core version and layout will reflect the open window.");
            return 1;
        }
        Err(e) => return fail(&format!("no Herdr window at {}: {e}", socket().display())),
    };
    let cmd = match cmd {
        Cmd::Shot { path, pane } => {
            // Default names: herdr-shot.png, or <pane name>-<local time>.png
            // for --pane (the menu capture's convention, so files line up).
            let path = match path {
                Some(path) => path,
                None => {
                    let base = match &pane {
                        Some(p) => pane_name(p).unwrap_or_else(|| "pane".into()),
                        None => "herdr-shot".to_owned(),
                    };
                    PathBuf::from(format!("{}-{}.png", slug(&base), local_stamp()))
                }
            };
            let path = match std::path::absolute(path) {
                Ok(path) => path,
                Err(e) => return fail(&format!("cannot resolve screenshot path: {e}")),
            };
            if path.extension().is_none_or(|ext| !ext.eq_ignore_ascii_case("png")) {
                return fail("screenshot path must end in .png");
            }
            match pane {
                Some(pane) => json!({ "shot": path, "pane": pane }),
                None => json!({ "shot": path }),
            }
        }
        Cmd::Json(cmd) => cmd,
    };
    let _ = stream.set_read_timeout(Some(reply_timeout(&cmd) + Duration::from_secs(5)));
    let mut line = String::new();
    if stream.write_all(format!("{cmd}\n").as_bytes()).is_err() || BufReader::new(&stream).read_line(&mut line).is_err() {
        return fail("the window hung up");
    }
    let reply: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
    if args.first().is_some_and(|v| v == "shot") {
        if let Some(error) = reply.get("error") {
            return fail(error.as_str().unwrap_or("screenshot failed"));
        }
        let Some(path) = reply.get("path").and_then(Value::as_str) else {
            return fail("the window returned no screenshot path");
        };
        println!("{path}");
    } else {
        println!("{}", serde_json::to_string_pretty(&reply).unwrap_or_default());
    }
    if reply.get("error").is_some() { 1 } else { 0 }
}

/// `--name api --argv '["pi"]'` (values that parse as JSON are JSON), or one JSON object.
fn parse_args(rest: &[String]) -> Result<Value, String> {
    match rest {
        [] => Ok(Value::Null),
        [raw] if raw.trim_start().starts_with('{') => serde_json::from_str(raw).map_err(|e| format!("args are not JSON: {e}")),
        _ => {
            let mut out = serde_json::Map::new();
            let mut it = rest.iter();
            while let Some(flag) = it.next() {
                let key = flag.strip_prefix("--").ok_or_else(|| format!("expected --<arg>, got {flag:?}"))?;
                let value = it.next().ok_or_else(|| format!("--{key} needs a value"))?;
                let v = serde_json::from_str::<Value>(value).ok().filter(|v| !v.is_string()).unwrap_or_else(|| Value::String(value.clone()));
                out.insert(key.to_owned(), v);
            }
            Ok(Value::Object(out))
        }
    }
}

/// Encode before opening the destination: GPU errors must not truncate a good shot.
/// `crop` is a rectangle in image pixels (x, y, width, height); None keeps the
/// whole window frame.
pub fn save_shot<C: gpui::AppContext>(
    window: gpui::AnyWindowHandle,
    cx: &mut C,
    path: &std::path::Path,
    crop: Option<(u32, u32, u32, u32)>,
) -> anyhow::Result<()> {
    let image = window.render_current_to_image(cx)?;
    let (width, height, raw): (u32, u32, std::borrow::Cow<'_, [u8]>) = match crop {
        None => (image.width(), image.height(), std::borrow::Cow::Borrowed(image.as_raw())),
        Some((x, y, w, h)) => {
            anyhow::ensure!(w > 0 && h > 0, "empty pane crop");
            let (iw, ih) = (image.width(), image.height());
            anyhow::ensure!(
                x + w <= iw && y + h <= ih,
                "pane crop {w}x{h} at {x},{y} outside the {iw}x{ih} frame"
            );
            let mut out = Vec::with_capacity((w * h * 4) as usize);
            for row in y..y + h {
                let start = (row * iw + x) as usize * 4;
                out.extend_from_slice(&image.as_raw()[start..start + w as usize * 4]);
            }
            (w, h, std::borrow::Cow::Owned(out))
        }
    };
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_source_srgb(png::SrgbRenderingIntent::Perceptual);
        encoder.write_header()?.write_image_data(raw.as_ref())?;
    }
    // A sibling temporary file keeps publication on the same filesystem.
    let temporary = path.with_file_name(format!(".herdr-shot-{}.png", std::process::id()));
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
    let result = (|| -> anyhow::Result<()> {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn fail(message: &str) -> i32 {
    eprintln!("herdr-app: {message}");
    2
}

/// File-name-safe version of a pane name: ASCII letters, digits, `-` and `_`
/// stay; anything else collapses into one dash.
fn slug(name: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    out.trim_matches('-').to_owned()
}

/// yyyyMMdd-HHmmss in the machine's local time, for default shot names.
fn local_stamp() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        let mut t = unsafe { std::mem::zeroed::<windows_sys::Win32::Foundation::SYSTEMTIME>() };
        unsafe { GetLocalTime(&mut t) };
        format!("{:04}{:02}{:02}-{:02}{:02}{:02}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
    }
    #[cfg(not(windows))]
    {
        unsafe {
            let mut now: libc::time_t = 0;
            libc::time(&mut now);
            let mut tm: libc::tm = std::mem::zeroed();
            libc::localtime_r(&now, &mut tm);
            format!("{:04}{:02}{:02}-{:02}{:02}{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec)
        }
    }
}

/// The pane's own name (`pane.rename`), else the id itself — one `ls` on its
/// own connection (the socket speaks one JSON line per connection), before
/// the shot request goes out.
fn pane_name(wanted: &str) -> Option<String> {
    let mut stream = UnixStream::connect(socket()).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(8)));
    stream.write_all(b"{\"ls\":true}\n").ok()?;
    let mut line = String::new();
    BufReader::new(&mut stream).read_line(&mut line).ok()?;
    let v: Value = serde_json::from_str(&line).ok()?;
    let spaces = v.get("spaces")?.as_array()?;
    let terms: Vec<&Value> = spaces.iter()
        .filter_map(|s| s.get("tabs").and_then(Value::as_array))
        .flat_map(|tabs| tabs.iter().filter_map(|t| t.get("terminals").and_then(Value::as_array)).flatten())
        .collect();
    let hit = terms.into_iter()
        .find(|t| t.get("terminal").and_then(Value::as_str) == Some(wanted) || t.get("pane").and_then(Value::as_str) == Some(wanted))
        .cloned();
    match hit {
        Some(t) => Some(t.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(wanted).to_owned()),
        None => Some(wanted.to_owned()),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn flag_values_that_parse_as_json_are_json() {
        let args: Vec<String> = ["--name", "eng-123", "--focus", "false", "--argv", r#"["claude"]"#].map(String::from).into();
        assert_eq!(parse_args(&args).unwrap(), json!({ "name": "eng-123", "focus": false, "argv": ["claude"] }));
    }

    #[test]
    fn a_second_launch_raises_the_running_window() {
        let dir = std::env::temp_dir().join(format!("herdr-app-raise-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("herdr-app.sock");
        // Nothing running: this launch opens its own window.
        assert!(!raise_running_at(&path));
        // One running: it gets asked to come to the front.
        let listener = UnixListener::bind(&path).unwrap();
        let asked = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            (&stream).write_all(b"{\"ok\":true}\n").unwrap();
            serde_json::from_str::<Value>(&line).unwrap()
        });
        assert!(raise_running_at(&path));
        assert_eq!(asked.join().unwrap(), json!({ "raise": true }));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
