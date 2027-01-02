//! CA-less Windows HTTP `CONNECT` Env Proxy (`127.0.0.1:58443`) with live TLS
//! splicing and automatic `RobloxPlayerBeta.exe` proxy relaunching.
//!
//! Mirrors Fleasion's modern Windows architecture:
//! - No Windows `hosts` file edits.
//! - No TCP port `443` binding and no Administrator prompt.
//! - No self-signed CA installed or appended to Roblox's `ssl/cacert.pem`.
//! - Non-intercepted hosts and unmodded assets pass through bit-for-bit untouched.

use crate::proxy::{self, AssetKind, ProxyState, PROXY_UPSTREAM_HOSTS};
use crate::tls_splice::keyscan::KeyProvider;
use crate::tls_splice::relay::{run_spliced_or_passthrough, SpliceMsg, SplicedStreams};
use bytes::Bytes;
use flate2::write::GzEncoder;
use flate2::Compression;
use http_body_util::Full;
use hyper::{Method, Response};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex};
use tracing::{debug, info, warn};

pub const DEFAULT_ENV_PROXY_PORT: u16 = 58443;
const MAX_CONNECT_HEADER_BYTES: usize = 16 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_REWRITE_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct EnvProxyBindInfo {
    pub port: u16,
    pub bind_ip: String,
    #[allow(dead_code)]
    pub proxied_pids: Arc<Mutex<HashSet<u32>>>,
}

/// Exact environment variables used to route `RobloxPlayerBeta.exe` through Flint's Env Proxy.
pub fn proxy_env_vars(port: u16) -> [(&'static str, String); 9] {
    let url = format!("http://127.0.0.1:{}", port);
    let no_proxy = "localhost,127.0.0.1,::1".to_string();
    [
        ("HTTP_PROXY", url.clone()),
        ("HTTPS_PROXY", url.clone()),
        ("ALL_PROXY", url.clone()),
        ("http_proxy", url.clone()),
        ("https_proxy", url.clone()),
        ("all_proxy", url),
        ("NO_PROXY", no_proxy.clone()),
        ("no_proxy", no_proxy),
        ("FLINT_PROXY_RELAUNCHED", "1".to_string()),
    ]
}

/// Starts the explicit HTTP `CONNECT` Env Proxy on `127.0.0.1:58443` (fallback ephemeral loopback).
pub async fn bind_and_run_env_proxy(
    state: Arc<ProxyState>,
    shutdown_flag: Arc<AtomicBool>,
) -> Result<EnvProxyBindInfo, String> {
    let listener = match TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], DEFAULT_ENV_PROXY_PORT))).await {
        Ok(l) => l,
        Err(first_err) => {
            warn!(
                "Port {} unavailable ({}), falling back to ephemeral loopback port",
                DEFAULT_ENV_PROXY_PORT, first_err
            );
            TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
                .await
                .map_err(|e| format!("Failed to bind local Env Proxy: {}", e))?
        }
    };

    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("Failed to read Env Proxy address: {}", e))?;
    let port = local_addr.port();
    let bind_ip = local_addr.ip().to_string();

    // Warm up upstream DNS cache in background (no hosts redirect means OS DNS works cleanly).
    let dns_state = state.clone();
    tokio::spawn(async move {
        let _ = dns_state.pre_resolve_upstreams().await;
    });

    let key_provider = Arc::new(KeyProvider::new());
    let proxied_pids = Arc::new(Mutex::new(HashSet::new()));

    let accept_state = state.clone();
    let accept_shutdown = shutdown_flag.clone();
    tokio::spawn(async move {
        loop {
            if accept_shutdown.load(Ordering::Relaxed) {
                break;
            }
            let (stream, peer) = match listener.accept().await {
                Ok(res) => res,
                Err(err) => {
                    warn!("Env Proxy accept error: {}", err);
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    continue;
                }
            };
            let st = accept_state.clone();
            let kp = key_provider.clone();
            tokio::spawn(async move {
                handle_proxy_client(stream, peer.port(), st, kp).await;
            });
        }
    });

    // Spawn Windows RobloxPlayerBeta.exe proxy launcher/watcher so launched games inherit Env Proxy vars.
    #[cfg(windows)]
    {
        spawn_player_env_watcher(port, state, proxied_pids.clone(), shutdown_flag);
    }

    info!("Flint CA-less Env Proxy listening on http://{}:{}", bind_ip, port);
    Ok(EnvProxyBindInfo {
        port,
        bind_ip,
        proxied_pids,
    })
}

async fn handle_proxy_client(
    mut client: TcpStream,
    client_local_port: u16,
    state: Arc<ProxyState>,
    key_provider: Arc<KeyProvider>,
) {
    let _ = client.set_nodelay(true);

    let Some((req_line, initial_tail)) = read_connect_header(&mut client).await else {
        return;
    };

    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    if !method.eq_ignore_ascii_case("CONNECT") || target.is_empty() {
        let _ = client
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return;
    }

    let (host, port) = parse_connect_target(target);
    if host.is_empty() || port == 0 {
        let _ = client
            .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return;
    }

    let upstream = connect_upstream(&state, &host, port).await;
    let Ok(mut upstream) = upstream else {
        let _ = client
            .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };
    let _ = upstream.set_nodelay(true);

    if client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .is_err()
    {
        return;
    }

    let host_lower = host.to_ascii_lowercase();
    let ff_enabled = state.custom_fflags.read().await.enabled;
    let is_asset_host = PROXY_UPSTREAM_HOSTS.contains(&host_lower.as_str());
    let is_settings_host = ff_enabled
        && (host_lower == "clientsettingscdn.roblox.com"
            || host_lower == "clientsettings.roblox.com");
    let has_id_rules = !state.id_map.read().await.is_empty();
    let should_splice = port == 443 && ((is_asset_host && has_id_rules) || is_settings_host);

    if (is_asset_host || is_settings_host)
        && !state.logged_connect.swap(true, Ordering::AcqRel)
    {
        info!(
            "Env Proxy received first Roblox CONNECT tunnel to {}:{} (splice_candidate={})",
            host_lower, port, should_splice
        );
    }

    if !should_splice || !initial_tail.is_empty() {
        if !initial_tail.is_empty() {
            debug!(
                "Env Proxy forwarding {} pipelined byte(s) directly to {}:{}",
                initial_tail.len(),
                host_lower,
                port
            );
            if upstream.write_all(&initial_tail).await.is_err() {
                return;
            }
        }
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
        return;
    }

    debug!("Env Proxy splicing TLS tunnel to {}:{}", host_lower, port);
    run_spliced_or_passthrough(
        host_lower.clone(),
        client,
        upstream,
        client_local_port,
        key_provider,
        move |streams| handle_spliced_http1(host_lower, state, streams),
    )
    .await;
}

async fn connect_upstream(
    state: &ProxyState,
    host: &str,
    port: u16,
) -> std::io::Result<TcpStream> {
    let bare = host.to_ascii_lowercase();
    if port == 443 && PROXY_UPSTREAM_HOSTS.contains(&bare.as_str()) {
        if let Some(addrs) = state.pinned_hosts.read().await.get(&bare).cloned() {
            for addr in addrs {
                if let Ok(Ok(stream)) = tokio::time::timeout(
                    std::time::Duration::from_secs(6),
                    TcpStream::connect(addr),
                )
                .await
                {
                    return Ok(stream);
                }
            }
        }
    }
    match tokio::time::timeout(
        std::time::Duration::from_secs(8),
        TcpStream::connect((host, port)),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "Upstream TCP connect timed out",
        )),
    }
}

async fn read_connect_header(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(512);
    let mut tmp = [0u8; 1024];
    loop {
        if let Some(pos) = find_header_end(&buf) {
            let head = &buf[..pos];
            let tail = buf[pos + 4..].to_vec();
            let head_str = std::str::from_utf8(head).ok()?;
            let first_line = head_str.lines().next()?.trim().to_string();
            return Some((first_line, tail));
        }
        if buf.len() >= MAX_CONNECT_HEADER_BYTES {
            return None;
        }
        let n = match tokio::time::timeout(
            std::time::Duration::from_secs(10),
            stream.read(&mut tmp),
        )
        .await
        {
            Ok(Ok(n)) if n > 0 => n,
            _ => return None,
        };
        buf.extend_from_slice(&tmp[..n]);
    }
}

fn parse_connect_target(target: &str) -> (String, u16) {
    let t = target.trim();
    if let Some(rest) = t.strip_prefix('[') {
        if let Some((host, after)) = rest.split_once(']') {
            let port = after
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(443);
            return (host.to_string(), port);
        }
    }
    if let Some((host, port_str)) = t.rsplit_once(':') {
        let port = port_str.parse::<u16>().unwrap_or(443);
        return (host.trim_end_matches('.').to_string(), port);
    }
    (t.trim_end_matches('.').to_string(), 443)
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

struct ParsedHeader {
    start_line: String,
    headers: Vec<(String, String)>,
    raw_head: Vec<u8>,
}

impl ParsedHeader {
    fn get(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn content_length(&self) -> Option<usize> {
        self.get("content-length")
            .and_then(|v| v.trim().parse::<usize>().ok())
    }

    fn is_chunked(&self) -> bool {
        self.get("transfer-encoding")
            .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
    }

    fn connection_close(&self) -> bool {
        self.get("connection")
            .is_some_and(|v| v.to_ascii_lowercase().contains("close"))
    }
}

fn parse_http_head(raw_with_delim: &[u8]) -> Option<ParsedHeader> {
    let text = std::str::from_utf8(raw_with_delim).ok()?;
    let mut lines = text.split("\r\n");
    let start_line = lines.next()?.to_string();
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    Some(ParsedHeader {
        start_line,
        headers,
        raw_head: raw_with_delim.to_vec(),
    })
}

async fn read_next_head(
    buf: &mut Vec<u8>,
    rx: &mut mpsc::Receiver<Vec<u8>>,
) -> Option<ParsedHeader> {
    loop {
        if let Some(pos) = find_header_end(buf) {
            let head_bytes: Vec<u8> = buf.drain(..pos + 4).collect();
            return parse_http_head(&head_bytes);
        }
        if buf.len() > MAX_HTTP_HEADER_BYTES {
            return None;
        }
        let chunk = rx.recv().await?;
        if chunk.is_empty() {
            continue;
        }
        buf.extend_from_slice(&chunk);
    }
}

async fn read_exact_body(
    buf: &mut Vec<u8>,
    rx: &mut mpsc::Receiver<Vec<u8>>,
    len: usize,
    limit: usize,
) -> Option<Vec<u8>> {
    if len > limit {
        return None;
    }
    while buf.len() < len {
        let chunk = rx.recv().await?;
        buf.extend_from_slice(&chunk);
    }
    Some(buf.drain(..len).collect())
}

/// Decodes a complete HTTP/1.1 chunked body from `(buf, rx)` returning `(raw_encoded, decoded)`.
async fn read_chunked_body_buffered(
    buf: &mut Vec<u8>,
    rx: &mut mpsc::Receiver<Vec<u8>>,
    limit: usize,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut raw = Vec::new();
    let mut decoded = Vec::new();

    loop {
        let line_end = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            if buf.len() > 8192 {
                return None;
            }
            let chunk = rx.recv().await?;
            buf.extend_from_slice(&chunk);
        };
        let line_bytes: Vec<u8> = buf.drain(..line_end + 2).collect();
        raw.extend_from_slice(&line_bytes);
        let line_str = std::str::from_utf8(&line_bytes[..line_end]).ok()?;
        let size_hex = line_str.split(';').next()?.trim();
        let size = usize::from_str_radix(size_hex, 16).ok()?;

        if size == 0 {
            // Drain trailer lines up to empty CRLF.
            loop {
                let end = loop {
                    if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                        break pos;
                    }
                    if buf.len() > 8192 {
                        return None;
                    }
                    let chunk = rx.recv().await?;
                    buf.extend_from_slice(&chunk);
                };
                let tr: Vec<u8> = buf.drain(..end + 2).collect();
                raw.extend_from_slice(&tr);
                if end == 0 {
                    return Some((raw, decoded));
                }
            }
        }

        if decoded.len().saturating_add(size) > limit {
            return None;
        }
        while buf.len() < size + 2 {
            let chunk = rx.recv().await?;
            buf.extend_from_slice(&chunk);
        }
        let chunk_data: Vec<u8> = buf.drain(..size).collect();
        let crlf: Vec<u8> = buf.drain(..2).collect();
        decoded.extend_from_slice(&chunk_data);
        raw.extend_from_slice(&chunk_data);
        raw.extend_from_slice(&crlf);
    }
}

/// Streams an HTTP/1.1 body verbatim without buffering (preserves SSE / large audio / animations).
async fn stream_body_verbatim(
    head: &ParsedHeader,
    is_head_req: bool,
    status_code: Option<u16>,
    buf: &mut Vec<u8>,
    rx: &mut mpsc::Receiver<Vec<u8>>,
    out: &mpsc::Sender<SpliceMsg>,
) -> bool {
    if is_head_req {
        return true;
    }
    if let Some(code) = status_code {
        if (100..200).contains(&code) || code == 204 || code == 304 {
            return true;
        }
    }
    if let Some(len) = head.content_length() {
        let mut remaining = len;
        if remaining > 0 && !buf.is_empty() {
            let take = remaining.min(buf.len());
            let data: Vec<u8> = buf.drain(..take).collect();
            remaining -= take;
            if out.send(SpliceMsg::AppData(data)).await.is_err() {
                return false;
            }
        }
        while remaining > 0 {
            let Some(chunk) = rx.recv().await else {
                return false;
            };
            let take = remaining.min(chunk.len());
            if out
                .send(SpliceMsg::AppData(chunk[..take].to_vec()))
                .await
                .is_err()
            {
                return false;
            }
            if take < chunk.len() {
                buf.extend_from_slice(&chunk[take..]);
            }
            remaining -= take;
        }
        return true;
    }
    if head.is_chunked() {
        loop {
            let line_end = loop {
                if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                    break pos;
                }
                let Some(chunk) = rx.recv().await else {
                    return false;
                };
                buf.extend_from_slice(&chunk);
            };
            let line: Vec<u8> = buf.drain(..line_end + 2).collect();
            let line_str = match std::str::from_utf8(&line[..line_end]) {
                Ok(s) => s,
                Err(_) => return false,
            };
            let size = match usize::from_str_radix(line_str.split(';').next().unwrap_or("").trim(), 16) {
                Ok(s) => s,
                Err(_) => return false,
            };
            if out.send(SpliceMsg::AppData(line)).await.is_err() {
                return false;
            }
            if size == 0 {
                loop {
                    let end = loop {
                        if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                            break pos;
                        }
                        let Some(chunk) = rx.recv().await else {
                            return false;
                        };
                        buf.extend_from_slice(&chunk);
                    };
                    let tr: Vec<u8> = buf.drain(..end + 2).collect();
                    if out.send(SpliceMsg::AppData(tr)).await.is_err() {
                        return false;
                    }
                    if end == 0 {
                        return true;
                    }
                }
            }
            let mut remaining = size + 2;
            while remaining > 0 {
                if buf.is_empty() {
                    let Some(chunk) = rx.recv().await else {
                        return false;
                    };
                    buf.extend_from_slice(&chunk);
                }
                let take = remaining.min(buf.len());
                let data: Vec<u8> = buf.drain(..take).collect();
                remaining -= take;
                if out.send(SpliceMsg::AppData(data)).await.is_err() {
                    return false;
                }
            }
        }
    }
    // Response without Content-Length or chunked encoding (only valid on close-delimited responses).
    if status_code.is_some() {
        if !buf.is_empty() {
            let data = std::mem::take(buf);
            if out.send(SpliceMsg::AppData(data)).await.is_err() {
                return false;
            }
        }
        while let Some(chunk) = rx.recv().await {
            if out.send(SpliceMsg::AppData(chunk)).await.is_err() {
                return false;
            }
        }
        return false; // EOF closes tunnel
    }
    true
}

fn serialize_full_response(resp: Response<Full<Bytes>>) -> Vec<u8> {
    let status = resp.status();
    let reason = status.canonical_reason().unwrap_or("OK");
    let headers = resp.headers().clone();
    let body_bytes = full_body_to_bytes(resp.into_body());
    let mut out = Vec::with_capacity(256 + body_bytes.len());
    out.extend_from_slice(format!("HTTP/1.1 {} {}\r\n", status.as_u16(), reason).as_bytes());
    let mut has_cl = false;
    for (name, val) in &headers {
        if let Ok(v) = val.to_str() {
            if name.as_str().eq_ignore_ascii_case("content-length") {
                has_cl = true;
            }
            out.extend_from_slice(format!("{}: {}\r\n", name.as_str(), v).as_bytes());
        }
    }
    if !has_cl {
        out.extend_from_slice(format!("Content-Length: {}\r\n", body_bytes.len()).as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(&body_bytes);
    out
}

fn stable_noop_waker() -> std::task::Waker {
    use std::task::{RawWaker, RawWakerVTable, Waker};
    fn clone(_: *const ()) -> RawWaker {
        RawWaker::new(std::ptr::null(), &VTABLE)
    }
    fn noop(_: *const ()) {}
    static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
    unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) }
}

fn full_body_to_bytes(body: Full<Bytes>) -> Bytes {
    // Full<Bytes> resolves synchronously without awaiting I/O.
    let waker = stable_noop_waker();
    let mut cx = std::task::Context::from_waker(&waker);
    let mut pinned = std::pin::pin!(http_body_util::BodyExt::collect(body));
    match std::future::Future::poll(pinned.as_mut(), &mut cx) {
        std::task::Poll::Ready(Ok(collected)) => collected.to_bytes(),
        _ => Bytes::new(),
    }
}

fn rebuild_response_head(
    status_line: &str,
    headers: &[(String, String)],
    new_body: &[u8],
    new_encoding: Option<&str>,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(256 + new_body.len());
    out.extend_from_slice(status_line.as_bytes());
    out.extend_from_slice(b"\r\n");
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "content-length"
                | "transfer-encoding"
                | "content-encoding"
                | "content-md5"
                | "x-signature-ed25519"
                | "etag"
        ) {
            continue;
        }
        out.extend_from_slice(k.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(v.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    if let Some(enc) = new_encoding {
        out.extend_from_slice(b"Content-Encoding: ");
        out.extend_from_slice(enc.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(format!("Content-Length: {}\r\n\r\n", new_body.len()).as_bytes());
    out.extend_from_slice(new_body);
    out
}

fn force_accept_encoding_gzip(head: &ParsedHeader) -> Vec<u8> {
    let mut out = Vec::with_capacity(head.raw_head.len() + 32);
    out.extend_from_slice(head.start_line.as_bytes());
    out.extend_from_slice(b"\r\n");
    for (k, v) in &head.headers {
        if k.eq_ignore_ascii_case("accept-encoding") {
            continue;
        }
        out.extend_from_slice(k.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(v.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"Accept-Encoding: gzip\r\n\r\n");
    out
}

fn parse_status_code(status_line: &str) -> Option<u16> {
    status_line.split_whitespace().nth(1)?.parse::<u16>().ok()
}

fn parse_req_line(line: &str) -> Option<(Method, String)> {
    let mut parts = line.split_whitespace();
    let method = parts.next()?.parse::<Method>().ok()?;
    let target = parts.next()?.to_string();
    Some((method, target))
}

async fn handle_spliced_http1(
    host: String,
    state: Arc<ProxyState>,
    mut streams: SplicedStreams,
) {
    let mut c_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut u_buf: Vec<u8> = Vec::with_capacity(4096);

    // Peek first client plaintext chunk to detect HTTP/2 preface immediately.
    let Some(first_chunk) = streams.client_in.recv().await else {
        return;
    };
    if first_chunk.starts_with(b"PRI * HTTP/2.0") {
        info!("Spliced HTTP/2 session on {} — relaying plaintext verbatim", host);
        if streams
            .upstream_out
            .send(SpliceMsg::AppData(first_chunk))
            .await
            .is_err()
        {
            return;
        }
        let c_out = streams.client_out.clone();
        let mut u_in = streams.upstream_in;
        let t1 = tokio::spawn(async move {
            while let Some(d) = u_in.recv().await {
                if c_out.send(SpliceMsg::AppData(d)).await.is_err() {
                    break;
                }
            }
        });
        while let Some(d) = streams.client_in.recv().await {
            if streams.upstream_out.send(SpliceMsg::AppData(d)).await.is_err() {
                break;
            }
        }
        let _ = t1.await;
        return;
    }
    c_buf.extend_from_slice(&first_chunk);

    loop {
        let Some(req_head) = read_next_head(&mut c_buf, &mut streams.client_in).await else {
            break;
        };
        let Some((method, target)) = parse_req_line(&req_head.start_line) else {
            break;
        };
        if !state.splice_verified.swap(true, Ordering::AcqRel) {
            info!(
                "Env Proxy verified live TLS splice HTTP/1.1 decryption on {} ({} {})",
                host, method, target
            );
        }
        let is_head = method == Method::HEAD;
        let req_host = req_head.get("host").unwrap_or(&host).to_string();
        let accept_hdr = req_head.get("accept").map(|s| s.to_string());
        let range_hdr = req_head.get("range").map(|s| s.to_string());
        let accepts_gzip = req_head
            .get("accept-encoding")
            .is_some_and(|v| v.to_ascii_lowercase().contains("gzip"));
        let req_close = req_head.connection_close();

        // 1. Direct local override serving (synthetic CDN URL or direct asset endpoint)
        // Only intercepts IDs present in `id_map`; all other assets flow verbatim untouched.
        if (method == Method::GET || is_head) && !proxy::is_asset_batch_path(&target) {
            let is_syn = proxy::is_synthetic_cdn_request(&req_host, &target);
            let is_direct = proxy::is_direct_asset_path(&target)
                || proxy::legacy_override_asset_id(&target).is_some();
            if is_syn || is_direct {
                if let Some(asset_id) = proxy::extract_asset_id(&target) {
                    let payload_opt = state.id_map.read().await.get(&asset_id).cloned();
                    if let Some(payload) = payload_opt {
                        let prefer_ktx2 = proxy::wants_ktx2(&target);
                        let resp = if !is_syn
                            && proxy::is_json_asset_locator_request(&target, accept_hdr.as_deref())
                        {
                            let gen = state.current_route_generation();
                            proxy::serve_json_locator(&asset_id, &payload, gen, prefer_ktx2, is_head)
                        } else {
                            proxy::serve_override_payload(
                                &asset_id,
                                payload,
                                prefer_ktx2,
                                is_head,
                                range_hdr.as_deref(),
                            )
                        };
                        let raw_resp = serialize_full_response(resp);
                        if streams
                            .client_out
                            .send(SpliceMsg::AppData(raw_resp))
                            .await
                            .is_err()
                        {
                            break;
                        }
                        if req_close {
                            break;
                        }
                        continue;
                    }
                }
            }
        }

        // 2. Check whether this request needs batch JSON or FFlag JSON rewriting.
        let is_batch = method == Method::POST && proxy::is_asset_batch_path(&target);
        let is_v3 = proxy::is_v3_batch_path(&target);
        let ff_state = state.custom_fflags.read().await.clone();
        let patch_fflags =
            ff_state.enabled && proxy::is_client_settings_request(&req_host, &target);

        let mut batch_matches: HashMap<String, (String, bool, AssetKind)> = HashMap::new();
        let mut batch_by_idx: HashMap<usize, (String, bool, AssetKind)> = HashMap::new();
        let mut buffered_req_body: Option<Vec<u8>> = None;

        if is_batch {
            let decoded_req = if let Some(len) = req_head.content_length() {
                let raw = read_exact_body(&mut c_buf, &mut streams.client_in, len, MAX_REWRITE_BODY_BYTES).await;
                if let Some(r) = raw {
                    let dec = proxy::decompress_body(&r, req_head.get("content-encoding"));
                    buffered_req_body = Some(r);
                    Some(dec)
                } else {
                    None
                }
            } else if req_head.is_chunked() {
                if let Some((raw, dec)) =
                    read_chunked_body_buffered(&mut c_buf, &mut streams.client_in, MAX_REWRITE_BODY_BYTES).await
                {
                    let plain = proxy::decompress_body(&dec, req_head.get("content-encoding"));
                    buffered_req_body = Some(raw);
                    Some(plain)
                } else {
                    None
                }
            } else {
                None
            };

            if let Some(ref dec_bytes) = decoded_req {
                if let Ok(req_json) = serde_json::from_slice::<Value>(dec_bytes) {
                    let id_map = state.id_map.read().await;
                    if let Some((m, by_i, _)) =
                        proxy::inspect_batch_requests(&req_json, &id_map, is_v3)
                    {
                        batch_matches = m;
                        batch_by_idx = by_i;
                    }
                }
            }
        }

        let need_rewrite = patch_fflags || !batch_matches.is_empty() || !batch_by_idx.is_empty();

        // Forward request to upstream (verbatim unless rewriting JSON response).
        let req_head_out = if need_rewrite {
            force_accept_encoding_gzip(&req_head)
        } else {
            req_head.raw_head.clone()
        };
        if streams
            .upstream_out
            .send(SpliceMsg::AppData(req_head_out))
            .await
            .is_err()
        {
            break;
        }
        if let Some(body) = buffered_req_body {
            if !body.is_empty()
                && streams
                    .upstream_out
                    .send(SpliceMsg::AppData(body))
                    .await
                    .is_err()
            {
                break;
            }
        } else if !stream_body_verbatim(
            &req_head,
            false,
            None,
            &mut c_buf,
            &mut streams.client_in,
            &streams.upstream_out,
        )
        .await
        {
            break;
        }

        // Read upstream HTTP/1.1 response (skipping any 1xx interim responses verbatim).
        let resp_head = loop {
            let Some(h) = read_next_head(&mut u_buf, &mut streams.upstream_in).await else {
                return;
            };
            let code = parse_status_code(&h.start_line);
            if let Some(c) = code {
                if (100..200).contains(&c) && c != 101 {
                    if streams
                        .client_out
                        .send(SpliceMsg::AppData(h.raw_head.clone()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }
            }
            break h;
        };

        let status_code = parse_status_code(&resp_head.start_line);
        let resp_close = resp_head.connection_close();
        let is_2xx = status_code.is_some_and(|c| (200..300).contains(&c));

        if !need_rewrite || !is_2xx || is_head {
            if streams
                .client_out
                .send(SpliceMsg::AppData(resp_head.raw_head.clone()))
                .await
                .is_err()
            {
                break;
            }
            if !stream_body_verbatim(
                &resp_head,
                is_head,
                status_code,
                &mut u_buf,
                &mut streams.upstream_in,
                &streams.client_out,
            )
            .await
            {
                break;
            }
            if req_close || resp_close {
                break;
            }
            continue;
        }

        // Buffer only the matching 2xx batch / FFlag response so we can rewrite JSON safely.
        let enc_hdr = resp_head.get("content-encoding").map(|s| s.to_string());
        let (raw_body, decoded_raw) = if let Some(len) = resp_head.content_length() {
            match read_exact_body(&mut u_buf, &mut streams.upstream_in, len, MAX_REWRITE_BODY_BYTES).await {
                Some(r) => {
                    let dec = proxy::decompress_body(&r, enc_hdr.as_deref());
                    (r, dec)
                }
                None => {
                    // Too large / failed — cannot safely buffer further.
                    break;
                }
            }
        } else if resp_head.is_chunked() {
            match read_chunked_body_buffered(&mut u_buf, &mut streams.upstream_in, MAX_REWRITE_BODY_BYTES).await {
                Some((r, dec_chunked)) => {
                    let dec = proxy::decompress_body(&dec_chunked, enc_hdr.as_deref());
                    (r, dec)
                }
                None => break,
            }
        } else {
            // Unknown framing — pass through untouched.
            if streams
                .client_out
                .send(SpliceMsg::AppData(resp_head.raw_head.clone()))
                .await
                .is_err()
            {
                break;
            }
            let _ = stream_body_verbatim(
                &resp_head,
                false,
                status_code,
                &mut u_buf,
                &mut streams.upstream_in,
                &streams.client_out,
            )
            .await;
            break;
        };

        let mut modified = false;
        let mut rewritten_json: Option<Vec<u8>> = None;

        if let Ok(mut json) = serde_json::from_slice::<Value>(&decoded_raw) {
            if patch_fflags {
                if proxy::inject_custom_fflags(&mut json, &ff_state.flags, true) {
                    modified = true;
                }
            } else if is_batch {
                let id_map = state.id_map.read().await;
                let gen = state.current_route_generation();
                if let Some(arr) = json.get_mut("assets").and_then(|v| v.as_array_mut()) {
                    for (idx, item) in arr.iter_mut().enumerate() {
                        let matched = proxy::batch_request_key_from_value(item)
                            .and_then(|k| batch_matches.get(&k))
                            .or_else(|| batch_by_idx.get(&idx));
                        if let Some((aid, is_ktx2, _)) = matched {
                            if let Some(payload) = id_map.get(aid) {
                                if proxy::rewrite_batch_entry(item, aid, *is_ktx2, payload, gen, true)
                                {
                                    modified = true;
                                }
                            }
                        }
                    }
                } else if let Some(arr) = json.as_array_mut() {
                    for (idx, item) in arr.iter_mut().enumerate() {
                        let matched = proxy::batch_request_key_from_value(item)
                            .and_then(|k| batch_matches.get(&k))
                            .or_else(|| batch_by_idx.get(&idx));
                        if let Some((aid, is_ktx2, _)) = matched {
                            if let Some(payload) = id_map.get(aid) {
                                if proxy::rewrite_batch_entry(item, aid, *is_ktx2, payload, gen, false)
                                {
                                    modified = true;
                                }
                            }
                        }
                    }
                }
            }
            if modified {
                rewritten_json = serde_json::to_vec(&json).ok();
            }
        }

        let out_bytes = if let Some(plain_out) = rewritten_json {
            let was_gzip = enc_hdr
                .as_deref()
                .is_some_and(|e| e.to_ascii_lowercase().contains("gzip"));
            if was_gzip && accepts_gzip {
                let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
                if enc.write_all(&plain_out).is_ok() {
                    if let Ok(gz) = enc.finish() {
                        rebuild_response_head(&resp_head.start_line, &resp_head.headers, &gz, Some("gzip"))
                    } else {
                        rebuild_response_head(&resp_head.start_line, &resp_head.headers, &plain_out, None)
                    }
                } else {
                    rebuild_response_head(&resp_head.start_line, &resp_head.headers, &plain_out, None)
                }
            } else {
                rebuild_response_head(&resp_head.start_line, &resp_head.headers, &plain_out, None)
            }
        } else {
            // Untouched! Forward original upstream header + body bytes verbatim.
            let mut v = Vec::with_capacity(resp_head.raw_head.len() + raw_body.len());
            v.extend_from_slice(&resp_head.raw_head);
            v.extend_from_slice(&raw_body);
            v
        };

        if streams
            .client_out
            .send(SpliceMsg::AppData(out_bytes))
            .await
            .is_err()
        {
            break;
        }
        if req_close || resp_close {
            break;
        }
    }
}

/// Splits a Windows command line into argv tokens handling quoted segments & escaped quotes.
#[cfg(windows)]
fn split_windows_cmdline(cmdline: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut chars = cmdline.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
            continue;
        }
        let mut arg = String::new();
        let mut in_quotes = false;
        while let Some(ch) = chars.next() {
            match ch {
                '\\' => {
                    let mut slashes = 1usize;
                    while chars.peek() == Some(&'\\') {
                        chars.next();
                        slashes += 1;
                    }
                    if chars.peek() == Some(&'"') {
                        for _ in 0..(slashes / 2) {
                            arg.push('\\');
                        }
                        if slashes % 2 == 1 {
                            arg.push('"');
                            chars.next();
                        } else {
                            in_quotes = !in_quotes;
                            chars.next();
                        }
                    } else {
                        for _ in 0..slashes {
                            arg.push('\\');
                        }
                    }
                }
                '"' => {
                    in_quotes = !in_quotes;
                }
                w if w.is_whitespace() && !in_quotes => {
                    break;
                }
                other => {
                    arg.push(other);
                }
            }
        }
        if !arg.is_empty() {
            args.push(arg);
        }
    }
    args
}

#[cfg(windows)]
fn get_windows_process_cmdline(pid: u32) -> Option<String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script = format!(
        "(Get-CimInstance Win32_Process -Filter \"ProcessId = {}\" -ErrorAction SilentlyContinue).CommandLine",
        pid
    );
    let out = Command::new("powershell")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[cfg(windows)]
fn terminate_pid_clean(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return false;
        }
        let ok = TerminateProcess(h, 0) != 0;
        CloseHandle(h);
        ok
    }
}

#[cfg(windows)]
fn spawn_player_env_watcher(
    port: u16,
    state: Arc<ProxyState>,
    proxied_pids: Arc<Mutex<HashSet<u32>>>,
    shutdown_flag: Arc<AtomicBool>,
) {
    use std::process::Command;

    tokio::spawn(async move {
        let mut ignored_pids: HashSet<u32> = HashSet::new();
        loop {
            if shutdown_flag.load(Ordering::Relaxed) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
            if shutdown_flag.load(Ordering::Relaxed) {
                break;
            }

            let has_active_mods = !state.id_map.read().await.is_empty()
                || state.custom_fflags.read().await.enabled;
            if !has_active_mods {
                continue;
            }

            let pids = tokio::task::spawn_blocking(crate::tls_splice::keyscan::find_player_pids)
                .await
                .unwrap_or_default();

            // Prune exited PIDs.
            {
                let mut tracked = proxied_pids.lock().await;
                tracked.retain(|pid| pids.contains(pid));
                ignored_pids.retain(|pid| pids.contains(pid));
            }

            for pid in pids {
                {
                    let tracked = proxied_pids.lock().await;
                    if tracked.contains(&pid) || ignored_pids.contains(&pid) {
                        continue;
                    }
                }
                let img = tokio::task::spawn_blocking(move || {
                    crate::tls_splice::keyscan::query_process_image_path(pid)
                })
                .await
                .ok()
                .flatten();
                let Some(exe_path) = img else {
                    ignored_pids.insert(pid);
                    continue;
                };
                if !exe_path.to_ascii_lowercase().ends_with("robloxplayerbeta.exe") {
                    ignored_pids.insert(pid);
                    continue;
                }

                // Read original args before relaunching so server-join URIs / tokens stay intact.
                // Never kill Roblox if we could not read its launch arguments.
                let Some(cl) = tokio::task::spawn_blocking(move || get_windows_process_cmdline(pid))
                    .await
                    .ok()
                    .flatten()
                else {
                    warn!(
                        "Could not read command line for RobloxPlayerBeta.exe (PID {}); leaving running untouched",
                        pid
                    );
                    ignored_pids.insert(pid);
                    continue;
                };
                let tokens = split_windows_cmdline(&cl);
                let args: Vec<String> = if tokens.len() > 1 {
                    tokens[1..].to_vec()
                } else {
                    Vec::new()
                };

                info!(
                    "Relaunching RobloxPlayerBeta.exe (PID {}) through CA-less Env Proxy 127.0.0.1:{}",
                    pid, port
                );
                let _ = tokio::task::spawn_blocking(move || terminate_pid_clean(pid)).await;
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;

                let mut cmd = Command::new(&exe_path);
                cmd.args(&args);
                for (k, v) in proxy_env_vars(port) {
                    cmd.env(k, v);
                }
                match cmd.spawn() {
                    Ok(child) => {
                        let new_pid = child.id();
                        proxied_pids.lock().await.insert(new_pid);
                        info!(
                            "Launched RobloxPlayerBeta.exe (PID {}) with Env Proxy 127.0.0.1:{}",
                            new_pid, port
                        );
                    }
                    Err(err) => {
                        warn!("Failed to relaunch RobloxPlayerBeta.exe with Env Proxy: {}", err);
                        ignored_pids.insert(pid);
                    }
                }
            }
        }
    });
}
