//! The runner's only connection: an outbound WebSocket to `<gateway>/_runner/ws` (no inbound port on
//! this PC). JSON-RPC 2.0 text frames; binary frames `[streamId u32 BE][payload]` for streams (F-03+)
//! and, in both directions, for preview tunnels (F-06).
//! Heartbeat every 15 s; a silent link (45 s) or any error reconnects with jittered backoff (1 s → 60 s).
//! A 401/403 at the handshake means the token was revoked: the runner stops and asks for pairing.
//! 0.20.0: the target was deleted in the workbench (close 4410, or 410 + `x-aidev-runner: removed` at the handshake
//! when it was offline then): the runner removes itself from this PC (service::purge).
//! F-18 (0.18.2): the gateway may name an address of itself that skips the CDN (`runner.realtime {url}`, see
//! docs/aidev/CONNECTIVITY.md): the runner reconnects there once that address answered it, and after two failed connects
//! in a row goes back to its own gateway address (which names it again — tried at most every 10 minutes after a failure).

use crate::{caps, config::Config, exec::ExecHub};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Error as WsError, Message};

const HEARTBEAT: Duration = Duration::from_secs(15);
const SILENCE_LIMIT: Duration = Duration::from_secs(45);
/// DNS + TCP + TLS + the WebSocket upgrade: a handshake stalled on a lossy route (right after boot) must not wait forever
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
const REALTIME_RETRY: Duration = Duration::from_secs(600);
const REALTIME_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// The gateway's CDN-free address: the URL, failed connects in a row, the last failure.
struct Realtime {
    url: String,
    failures: u32,
    failed_at: Option<Instant>,
}
static REALTIME: Mutex<Option<Realtime>> = Mutex::new(None);
/// the URL this session connected to
static CURRENT: Mutex<String> = Mutex::new(String::new());
/// `runner.realtime` named another address: end this session and reconnect
static MOVE: AtomicBool = AtomicBool::new(false);
/// This session's outgoing queue, for what ends after its request was answered (`runner.update`)
static OUT: Mutex<Option<mpsc::Sender<Message>>> = Mutex::new(None);

/// A notification to the gateway while connected (dropped when not).
pub fn notify(method: &str, params: Value) {
    if let Some(out) = OUT.lock().unwrap().as_ref() {
        let _ = out.try_send(Message::Text(json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()));
    }
}

/// `runner.realtime {url}` (a notification): move to that address if it answers from here. The session stays up while it
/// is tried: a PC that cannot reach it (the server's own runner behind a router without hairpin NAT, 2026-12-29) used to
/// leave a working connection for over a minute every time the gateway named it.
fn realtime_named(params: &Value) {
    // https only (a local development gateway aside), as for pairing
    let Some(url) = params.get("url").and_then(Value::as_str).and_then(|u| crate::pair::check_gateway(u).ok()) else { return };
    // it failed here lately: stay on the gateway address for now
    if REALTIME.lock().unwrap().as_ref().is_some_and(|r| r.url == url && r.failures >= 2 && r.failed_at.is_some_and(|t| t.elapsed() < REALTIME_RETRY)) {
        return;
    }
    if *CURRENT.lock().unwrap() == ws_url(&url) {
        return;
    }
    tokio::task::spawn_blocking(move || {
        let answer = ureq::AgentBuilder::new().timeout(REALTIME_PROBE_TIMEOUT).build().get(&format!("{url}/_gateway/health")).call();
        if let Err(e) = answer {
            log(&format!("CDN을 거치지 않는 주소({url})에 닿지 않아 지금 연결을 그대로 씁니다: {e}"));
            *REALTIME.lock().unwrap() = Some(Realtime { url, failures: 2, failed_at: Some(Instant::now()) });
            return;
        }
        let elsewhere = *CURRENT.lock().unwrap() != ws_url(&url);
        *REALTIME.lock().unwrap() = Some(Realtime { url, failures: 0, failed_at: None });
        if elsewhere {
            MOVE.store(true, Ordering::Relaxed);
        }
    });
}

pub enum Exit {
    /// Token rejected: pairing needed again.
    Unauthorized,
    /// The target was deleted: remove the runner from this PC.
    Removed,
    /// Ctrl+C / service stop.
    Shutdown,
    /// Boot-time runner: a sign-in's runner asked to take over (config::handoff_path).
    Handoff,
    /// 정지 from the status icon (control::paused_path): disconnected until 시작.
    Paused,
}

fn ws_url(gateway: &str) -> String {
    if let Some(rest) = gateway.strip_prefix("https://") {
        format!("wss://{rest}/_runner/ws")
    } else if let Some(rest) = gateway.strip_prefix("http://") {
        format!("ws://{rest}/_runner/ws")
    } else {
        format!("{gateway}/_runner/ws")
    }
}

fn log(msg: &str) {
    eprintln!("[aidev-runner {}] {msg}", chrono_now());
}

fn chrono_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("{:02}:{:02}:{:02}Z", (secs / 3600) % 24, (secs / 60) % 60, secs % 60)
}

/// Runs until shutdown or revocation, reconnecting as needed; `yields` (a boot-time runner) also ends when a
/// sign-in's runner asks for the connection.
pub async fn run(cfg: Config, yields: bool) -> Exit {
    let hub = ExecHub::default();
    // probe the interactive PATH once, off the connection path
    tokio::task::spawn_blocking(|| {
        let path = crate::exec::user_path();
        log(&format!("명령 PATH: {}", path.as_deref().map(|p| format!("사용자 셸에서 가져옴 ({}개 경로)", p.split(':').count())).unwrap_or_else(|| "기본값".into())));
    });
    let exit = tokio::select! {
        exit = run_with(&cfg, &hub) => exit,
        _ = handoff_asked(), if yields => Exit::Handoff,
        exit = stop_asked() => exit,
    };
    crate::control::set_state(crate::control::State::Connecting);
    // nothing keeps running unattended once the runner itself stops
    if hub.running() > 0 {
        hub.kill_all();
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    exit
}

async fn run_with(cfg: &Config, hub: &ExecHub) -> Exit {
    let mut backoff = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        let outcome = tokio::select! {
            outcome = session(cfg, hub) => Some(outcome),
            _ = shutdown_signal() => None,
        };
        hub.detach();
        crate::control::set_state(crate::control::State::Connecting);
        match outcome {
            None => return Exit::Shutdown,
            Some(outcome) => match outcome {
                Ok(()) => log("연결이 끊어졌습니다"),
                Err(SessionError::Unauthorized) => return Exit::Unauthorized,
                Err(SessionError::Removed) => return Exit::Removed,
                Err(SessionError::Other(e)) => log(&format!("연결 오류: {e}")),
                Err(SessionError::Replaced) => {
                    log("같은 토큰을 쓰는 다른 러너가 접속해 이 연결을 대체했습니다 — 이 PC나 다른 PC에서 러너가 두 개 실행 중인지 확인하세요 (서비스 + 터미널 start 등). 30초 뒤 다시 시도합니다");
                    backoff = backoff.max(Duration::from_secs(30));
                }
            },
        }
        // a connection that lasted a while starts the backoff over
        if started.elapsed() > Duration::from_secs(60) {
            backoff = Duration::from_secs(1);
        }
        let jitter = rand::thread_rng().gen_range(0..=backoff.as_millis() as u64 / 2);
        let wait = backoff + Duration::from_millis(jitter);
        log(&format!("{:.1}초 뒤 다시 연결합니다", wait.as_secs_f32()));
        tokio::select! {
            _ = tokio::time::sleep(wait) => {},
            _ = shutdown_signal() => return Exit::Shutdown,
        }
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

/// 정지 or 종료 from the status icon (or another runner's icon on this PC: the paused file is shared).
async fn stop_asked() -> Exit {
    loop {
        if crate::control::quit_requested() {
            return Exit::Shutdown;
        }
        // an update stops it the same way; `serve` then waits for the new file and starts again from it
        if crate::control::is_paused() || crate::control::update_pending() {
            return Exit::Paused;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

async fn handoff_asked() {
    while !crate::config::handoff_path().exists() {
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

enum SessionError {
    Unauthorized,
    Removed,
    /// Another runner holding the same token took over (gateway close 4000).
    Replaced,
    Other(String),
}

async fn session(cfg: &Config, hub: &ExecHub) -> Result<(), SessionError> {
    let realtime = REALTIME.lock().unwrap().as_ref().filter(|r| r.failures < 2).map(|r| r.url.clone());
    let url = ws_url(realtime.as_deref().unwrap_or(&cfg.gateway));
    let mut request = url.as_str().into_client_request().map_err(|e| SessionError::Other(e.to_string()))?;
    let auth = HeaderValue::from_str(&format!("Bearer {}", cfg.token)).map_err(|e| SessionError::Other(e.to_string()))?;
    request.headers_mut().insert("authorization", auth);
    request.headers_mut().insert("x-aidev-runner", HeaderValue::from_static(env!("CARGO_PKG_VERSION")));
    let connect = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(request)).await
        .unwrap_or_else(|_| Err(WsError::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, "연결 시간 초과(30초)"))));
    let (ws, _) = match connect {
        Ok(ok) => ok,
        // the CDN-free address failing (also with 401/403 from a proxy in front of it) never unpairs: the gateway address next
        Err(e) if realtime.is_some() => {
            if let Some(r) = REALTIME.lock().unwrap().as_mut() {
                r.failures += 1;
                r.failed_at = Some(Instant::now());
            }
            return Err(SessionError::Other(format!("{url}: {e} (실패가 이어지면 기본 주소로 돌아갑니다)")));
        }
        Err(WsError::Http(resp)) if resp.status() == 401 || resp.status() == 403 => return Err(SessionError::Unauthorized),
        // only the gateway says so (the header): a 410 from anything else in between never removes the runner
        Err(WsError::Http(resp)) if resp.status() == 410 && resp.headers().get("x-aidev-runner").is_some_and(|v| v == "removed") => return Err(SessionError::Removed),
        Err(e) => return Err(SessionError::Other(e.to_string())),
    };
    if let Some(r) = REALTIME.lock().unwrap().as_mut().filter(|_| realtime.is_some()) {
        r.failures = 0;
    }
    *CURRENT.lock().unwrap() = url.clone();
    MOVE.store(false, Ordering::Relaxed);
    log(&format!("연결됨: {url} (대상 #{} {})", cfg.target_id, cfg.name));
    crate::control::set_state(crate::control::State::Connected);
    let (mut tx, mut rx) = ws.split();

    let hello = json!({ "jsonrpc": "2.0", "method": "runner.hello", "params": { "target_id": cfg.target_id, "capabilities": caps::collect(cfg).await } });
    tx.send(Message::Text(hello.to_string())).await.map_err(|e| SessionError::Other(e.to_string()))?;

    // Every outgoing frame (replies, stream output, notifications, pings) goes through one queue so
    // processes can write from their own tasks; the bounded queue pushes back on chatty commands.
    let (out, mut queue) = mpsc::channel::<Message>(256);
    let writer = tokio::spawn(async move {
        while let Some(msg) = queue.recv().await {
            if tx.send(msg).await.is_err() {
                break;
            }
        }
        let _ = tx.close().await;
    });
    hub.attach(out.clone());
    crate::tunnel::attach(out.clone());
    crate::screen::attach(out.clone());
    crate::input::attach(out.clone());
    crate::dap::attach(out.clone());
    *OUT.lock().unwrap() = Some(out.clone());
    // also when this future is dropped mid-way (정지, a hand-over): otherwise the writer task and the modules' copies
    // of `out` keep the socket open and the target stays online
    let _guard = SessionGuard { hub: hub.clone(), writer };
    let result = read_loop(cfg, hub, &out, &mut rx).await;
    drop(out);
    result
}

/// Requests that read many files, run other programs or download take as long as they take (a sync of a Unity project
/// hashed 2.7 GB for 80 s, 2026-12-25). Answered inside the read loop they kept it from answering pings, and the gateway
/// dropped the PC after 25 s. They run beside the loop instead. What must stay in order (exec, tunnel, screen) does not.
fn runs_long(method: &str) -> bool {
    method.starts_with("sync.") || method.starts_with("device.") || matches!(method, "fs.pull" | "dap.start" | "dev.scan")
}

/// `handle` for a `runs_long` request. Syncs still take turns (they share sync-state.json and the .aidev-part files), and
/// so do debug starts (they share the adapter downloads).
async fn handle_long(cfg: &Config, hub: &ExecHub, method: &str, text: &str) -> Option<Value> {
    static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    static DEBUG: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _turn = match method {
        m if m.starts_with("sync.") => Some(SYNC.lock().await),
        "dap.start" => Some(DEBUG.lock().await),
        _ => None,
    };
    handle(cfg, hub, text).await
}

/// Detaches the modules from a session and stops its writer (closing the socket) however the session ends.
struct SessionGuard {
    hub: ExecHub,
    writer: tokio::task::JoinHandle<()>,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.hub.detach();
        crate::tunnel::detach();
        crate::screen::detach();
        crate::input::detach();
        crate::dap::detach();
        *OUT.lock().unwrap() = None;
        self.writer.abort();
    }
}

async fn read_loop<S>(cfg: &Config, hub: &ExecHub, out: &mpsc::Sender<Message>, rx: &mut S) -> Result<(), SessionError>
where
    S: futures_util::Stream<Item = Result<Message, WsError>> + Unpin,
{
    let send = |m: Message| async move { out.send(m).await.map_err(|_| SessionError::Other("송신 채널 닫힘".into())) };
    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.tick().await;
    let mut last_seen = Instant::now();
    loop {
        // set beside the loop (realtime_named), seen at the next frame or heartbeat
        if MOVE.swap(false, Ordering::Relaxed) {
            log("게이트웨이가 알려 준 CDN을 거치지 않는 주소로 다시 연결합니다");
            return Ok(());
        }
        tokio::select! {
            _ = heartbeat.tick() => {
                if last_seen.elapsed() > SILENCE_LIMIT {
                    return Err(SessionError::Other("게이트웨이 응답 없음(45초)".into()));
                }
                send(Message::Ping(Vec::new())).await?;
            }
            frame = rx.next() => {
                let Some(frame) = frame else { return Ok(()) };
                let frame = frame.map_err(|e| SessionError::Other(e.to_string()))?;
                last_seen = Instant::now();
                match frame {
                    Message::Text(text) => {
                        let method = serde_json::from_str::<Value>(&text).ok().and_then(|m| m.get("method")?.as_str().map(String::from)).unwrap_or_default();
                        if runs_long(&method) {
                            let (cfg, hub, out) = (cfg.clone(), hub.clone(), out.clone());
                            tokio::spawn(async move {
                                if let Some(reply) = handle_long(&cfg, &hub, &method, &text).await {
                                    let _ = out.send(Message::Text(reply.to_string())).await;
                                }
                            });
                            continue;
                        }
                        if let Some(reply) = handle(cfg, hub, &text).await {
                            send(Message::Text(reply.to_string())).await?;
                        }
                    }
                    // tunnel bytes from the platform (F-06): [streamId u32 BE][bytes]
                    Message::Binary(b) if b.len() >= 4 => crate::tunnel::write(u32::from_be_bytes([b[0], b[1], b[2], b[3]]), &b[4..]),
                    Message::Ping(payload) => send(Message::Pong(payload)).await?,
                    Message::Close(frame) => {
                        let code = frame.as_ref().map(|f| u16::from(f.code));
                        // 4401 = token revoked (paired again; before 0.20.0 also a deleted target)
                        if code == Some(4401) { return Err(SessionError::Unauthorized); }
                        // 4410 = the target was deleted by the user
                        if code == Some(4410) { return Err(SessionError::Removed); }
                        // 4000 = another runner connected with this token and took the target over
                        if code == Some(4000) { return Err(SessionError::Replaced); }
                        log(&format!("게이트웨이가 연결을 닫았습니다 (code {}{})", code.map(|c| c.to_string()).unwrap_or_else(|| "-".into()), frame.as_ref().map(|f| format!(", {}", f.reason)).unwrap_or_default()));
                        return Ok(());
                    }
                    _ => {}
                }
            }
        }
    }
}

/// JSON-RPC requests from the gateway: liveness, capabilities, fs.resolve, fs.pull and the modules' methods.
pub async fn handle(cfg: &Config, hub: &ExecHub, text: &str) -> Option<Value> {
    let msg: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "parse error" } })),
    };
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str)?;
    // notifications (no id) are not answered; remote-control input arrives as notifications
    if id.is_none() {
        let params = msg.get("params").unwrap_or(&Value::Null);
        if method == "screen.ack" {
            crate::screen::ack(params);
        } else if method == "runner.realtime" {
            realtime_named(params);
        } else if method == "screen.relay" {
            crate::screen::relay(params);
        } else if method == "screen.control" {
            crate::screen::control(cfg, params);
        } else if method == "screen.audio" {
            crate::screen::audio(params);
        } else {
            crate::input::notify(cfg, method, params);
        }
        return None;
    }
    let id = id?;
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let routed = match hub.rpc(cfg, method, &params).await {
        Some(r) => Some(r),
        None => match crate::tunnel::rpc(method, &params).await {
            Some(r) => Some(r),
            None => match crate::screen::rpc(cfg, method, &params).await {
                Some(r) => Some(r),
                None => match crate::sync::rpc(cfg, method, &params).await {
                    Some(r) => Some(r),
                    None => match crate::devserver::rpc(cfg, method, &params).await {
                        Some(r) => Some(r),
                        None => match crate::dap::rpc(cfg, method, &params).await {
                            Some(r) => Some(r),
                            None => crate::devices::rpc(cfg, method, &params).await,
                        },
                    },
                },
            },
        },
    };
    if let Some(result) = routed {
        return Some(match result {
            Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
            Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
        });
    }
    let result = match method {
        "runner.ping" => Ok(json!({ "pong": true, "time": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) })),
        "runner.capabilities" => Ok(caps::collect(cfg).await),
        "runner.update" => crate::update::remote(cfg, msg.pointer("/params/version").and_then(Value::as_str).unwrap_or("latest"), msg.pointer("/params/gateway").and_then(Value::as_str)).map_err(|e| (-32000, e)),
        "fs.resolve" => {
            // lets the gateway check a path against allowed_roots (used by later file/sync methods)
            let path = msg.pointer("/params/path").and_then(Value::as_str).unwrap_or("");
            crate::roots::resolve(&cfg.allowed_roots, path).map(|p| json!({ "path": p.display().to_string() })).map_err(|e| (-32001, e))
        }
        "config.consent" => {
            let b = |k: &str| msg.pointer(&format!("/params/{k}")).and_then(Value::as_bool);
            crate::config::set_consent(cfg, b("screen"), b("control")).map(|(screen, control)| json!({ "screen": screen, "control": control })).map_err(|e| (-32000, e))
        }
        "fs.pull" => {
            let (cfg, params) = (cfg.clone(), params.clone());
            tokio::task::spawn_blocking(move || crate::sync::pull(&cfg, &params)).await.unwrap_or_else(|e| Err((-32603, e.to_string())))
        }
        _ => Err((-32601, format!("method not found: {method}"))),
    };
    Some(match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert_eq!(ws_url("https://dev.nado.work"), "wss://dev.nado.work/_runner/ws");
        assert_eq!(ws_url("http://127.0.0.1:18080"), "ws://127.0.0.1:18080/_runner/ws");
    }

    /// 2026-12-25: a sync kept the read loop busy, pings went unanswered and the gateway dropped the PC.
    #[tokio::test]
    async fn answers_pings_during_a_long_request() {
        let root = std::env::temp_dir().join(format!("aidev-conn-{}", std::process::id()));
        std::fs::create_dir_all(root.join("proj")).unwrap();
        let file = std::fs::File::create(root.join("proj/big.bin")).unwrap();
        file.set_len(256 * 1024 * 1024).unwrap();   // sparse, but hashed in full
        let cfg = Config { allowed_roots: vec![root.clone()], ..Default::default() };
        let (out, mut sent) = mpsc::channel::<Message>(16);
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": "sync.manifest", "params": { "root": root.join("proj").display().to_string() } });
        let frames = futures_util::stream::iter([Ok(Message::Text(request.to_string())), Ok(Message::Ping(vec![7])), Ok(Message::Text(r#"{"jsonrpc":"2.0","id":2,"method":"runner.ping"}"#.into()))]);
        let mut rx = Box::pin(frames.chain(futures_util::stream::pending()));
        let hub = ExecHub::default();
        let mut order = Vec::new();
        tokio::select! {
            _ = read_loop(&cfg, &hub, &out, &mut rx) => panic!("the session ended"),
            _ = async {
                while order.len() < 3 {
                    match tokio::time::timeout(Duration::from_secs(60), sent.recv()).await.expect("no answer").unwrap() {
                        Message::Pong(p) => { assert_eq!(p, vec![7]); order.push(0) }
                        Message::Text(t) => order.push(serde_json::from_str::<Value>(&t).unwrap()["id"].as_i64().unwrap()),
                        _ => {}
                    }
                }
            } => {}
        }
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(order, [0, 2, 1], "the pong and the short request do not wait for the sync");
    }

    /// 2026-12-29: the server's own runner cannot reach the CDN-free address and left its connection for 70 s every 12 min.
    #[tokio::test]
    async fn moves_only_to_an_address_that_answers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let session = |url: String| async move {
            let named = json!({ "jsonrpc": "2.0", "method": "runner.realtime", "params": { "url": url } });
            // the gateway pings all the while
            let pings = futures_util::stream::unfold((), |()| async {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Some((Ok(Message::Ping(vec![])), ()))
            });
            let mut rx = Box::pin(futures_util::stream::iter([Ok(Message::Text(named.to_string()))]).chain(pings));
            let (out, mut sent) = mpsc::channel::<Message>(16);
            tokio::spawn(async move { while sent.recv().await.is_some() {} });
            let (cfg, hub) = (Config::default(), ExecHub::default());
            tokio::time::timeout(Duration::from_secs(3), read_loop(&cfg, &hub, &out, &mut rx)).await
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        assert!(session(url).await.is_err(), "nothing answers there: the session goes on");
        assert!(REALTIME.lock().unwrap().as_ref().is_some_and(|r| r.failures >= 2), "the next connect uses the gateway address");

        *REALTIME.lock().unwrap() = None;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.read(&mut [0u8; 1024]).await;
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap();
        });
        assert!(matches!(session(url.clone()).await, Ok(Ok(()))), "it answers: the session ends to reconnect there");
        assert!(REALTIME.lock().unwrap().as_ref().is_some_and(|r| r.url == url && r.failures == 0));
        *REALTIME.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn rpc() {
        let cfg = Config { allowed_roots: vec![std::env::temp_dir()], ..Default::default() };
        let hub = ExecHub::default();
        let r = handle(&cfg, &hub, r#"{"jsonrpc":"2.0","id":1,"method":"runner.ping"}"#).await.unwrap();
        assert_eq!(r["result"]["pong"], true);
        let r = handle(&cfg, &hub, r#"{"jsonrpc":"2.0","id":2,"method":"nope"}"#).await.unwrap();
        assert_eq!(r["error"]["code"], -32601);
        let r = handle(&cfg, &hub, r#"{"jsonrpc":"2.0","id":3,"method":"fs.resolve","params":{"path":"/etc/passwd"}}"#).await.unwrap();
        assert_eq!(r["error"]["code"], -32001);
        assert!(handle(&cfg, &hub, r#"{"jsonrpc":"2.0","method":"runner.ping"}"#).await.is_none());
        assert_eq!(handle(&cfg, &hub, "{bad").await.unwrap()["error"]["code"], -32700);
    }
}
