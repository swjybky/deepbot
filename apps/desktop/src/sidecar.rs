//! The Node sidecar process and its stdio.
//!
//! Installed apps resolve the bundled Agent and Node relative to their executable.
//! The development fallback uses the checkout and Node from PATH.

use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;

struct Sidecar {
    child: Child,
    stdin_tx: Option<mpsc::Sender<String>>,
    writer: thread::JoinHandle<()>,
    reader: thread::JoinHandle<()>,
}

static SIDECAR: Mutex<Option<Sidecar>> = Mutex::new(None);
static LINES: OnceLock<(async_channel::Sender<String>, async_channel::Receiver<String>)> = OnceLock::new();

fn lines() -> &'static (async_channel::Sender<String>, async_channel::Receiver<String>) {
    LINES.get_or_init(async_channel::unbounded)
}

/// The Agent folder and Node of an installed app.
fn installed_runtime() -> Option<(PathBuf, PathBuf)> {
    let exe = std::env::current_exe().ok()?;
    let bin = exe.parent()?;
    let resources = if cfg!(target_os = "macos") {
        bin.parent()?.join("Resources")
    } else {
        bin.to_path_buf()
    };
    let runtime = resources.join("deepbot-runtime");
    if !runtime.is_dir() {
        return None;
    }
    let node = if cfg!(target_os = "macos") {
        bin.join("node")
    } else {
        runtime.join(if cfg!(windows) { "node.exe" } else { "node" })
    };
    Some((runtime.join("agent"), node))
}

pub fn start() -> Result<(), String> {
    let mut guard = SIDECAR.lock().map_err(|e| e.to_string())?;
    if let Some(sidecar) = guard.as_mut()
        && sidecar.child.try_wait().map_err(|e| e.to_string())?.is_none()
    {
        return Ok(());
    }
    if let Some(mut previous) = guard.take() {
        // Drop stdin sender so the writer thread exits, then drain the previous reader before publishing ready.
        drop(previous.stdin_tx.take());
        let _ = previous.writer.join();
        let _ = previous.reader.join();
        while lines().1.try_recv().is_ok() {}
    }

    let (default_script, default_node, default_cwd) = if let Some((agent, node)) = installed_runtime() {
        // Written by scripts/release/bundle-agent.mjs.
        (agent.join("dist/app/main.js"), node, agent)
    } else {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        (root.join("packages/agent/src/main.ts"), PathBuf::from("node"), root)
    };
    let setting = |key, default| std::env::var_os(key).map(PathBuf::from).unwrap_or(default);
    let script = setting("DEEPBOT_AGENT", default_script);
    let node = setting("DEEPBOT_NODE", default_node);
    let cwd = setting("DEEPBOT_AGENT_CWD", default_cwd);
    let mut command = Command::new(&node);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .arg(&script)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("could not start `{} {}`: {e}", node.display(), script.display()))?;

    let stdin = child.stdin.take().ok_or("sidecar has no stdin")?;
    let stdout = child.stdout.take().ok_or("sidecar has no stdout")?;
    let (stdin_tx, stdin_rx) = mpsc::channel::<String>();
    let writer = thread::Builder::new()
        .name("deepbot-agent-stdin".into())
        .spawn(move || {
            let mut stdin = BufWriter::with_capacity(64 * 1024, stdin);
            while let Ok(line) = stdin_rx.recv() {
                if writeln!(stdin, "{line}").is_err() {
                    break;
                }
                let mut failed = false;
                while let Ok(more) = stdin_rx.try_recv() {
                    if writeln!(stdin, "{more}").is_err() {
                        failed = true;
                        break;
                    }
                }
                if failed || stdin.flush().is_err() {
                    break;
                }
            }
        })
        .map_err(|e| e.to_string())?;
    let sender = lines().0.clone();
    let reader = thread::Builder::new()
        .name("deepbot-agent-stdout".into())
        .spawn(move || {
            let mut reader = BufReader::with_capacity(256 * 1024, stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if line.ends_with('\n') {
                            line.pop();
                            if line.ends_with('\r') {
                                line.pop();
                            }
                        }
                        if sender.send_blocking(std::mem::take(&mut line)).is_err() {
                            break;
                        }
                    }
                }
            }
            // A channel sender is retained globally, so EOF must be an explicit protocol event.
            // Without this the UI's next() hangs forever after a sidecar crash.
            let _ = sender.send_blocking(
                "{\"type\":\"fatal\",\"seq\":0,\"message\":\"后台进程已退出，请重新连接\"}".into(),
            );
        })
        .map_err(|e| e.to_string())?;

    *guard = Some(Sidecar { child, stdin_tx: Some(stdin_tx), writer, reader });
    Ok(())
}

pub fn send(line: &str) -> Result<(), String> {
    let guard = SIDECAR.lock().map_err(|e| e.to_string())?;
    let sidecar = guard.as_ref().ok_or("agent not started")?;
    let tx = sidecar.stdin_tx.as_ref().ok_or("agent stdin closed")?;
    tx.send(line.to_owned()).map_err(|e| format!("agent stdin: {e}"))
}

pub async fn next() -> Option<String> {
    lines().1.recv().await.ok()
}

pub async fn next_batch(max_lines: u32) -> Vec<String> {
    let limit = (max_lines as usize).clamp(1, 256);
    let rx = &lines().1;
    let Ok(first) = rx.recv().await else {
        return Vec::new();
    };
    let mut batch = Vec::with_capacity(limit.min(16));
    batch.push(first);
    while batch.len() < limit {
        match rx.try_recv() {
            Ok(line) => batch.push(line),
            Err(_) => break,
        }
    }
    batch
}
