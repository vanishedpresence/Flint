//! Live TLS 1.2 / 1.3 splicing relay.
//!
//! Relays Roblox's genuine TLS handshake untouched to the real upstream server,
//! decrypts application data using secrets from `KeyProvider`, and exposes
//! plaintext streams to our HTTP/1 session handler. If keys cannot be found,
//! the cipher is unsupported, or decryption fails, it falls back seamlessly to
//! raw encrypted bidirectional TCP relay so Roblox never loses assets.

use super::keyscan::{KeyProvider, Secrets};
use super::{
    derive_tls12_ciphers, read_tls_record, write_encrypted_tls12, write_encrypted_tls13,
    write_raw_tls_record, ClientHelloInfo, HandshakeAccumulator, ServerHelloInfo, Tls12Cipher,
    Tls12Suite, Tls13Cipher, Tls13Suite, CONTENT_TYPE_ALERT, CONTENT_TYPE_APP_DATA,
    CONTENT_TYPE_CHANGE_CIPHER_SPEC, CONTENT_TYPE_HANDSHAKE, HANDSHAKE_CLIENT_HELLO,
    HANDSHAKE_KEY_UPDATE, HANDSHAKE_SERVER_HELLO,
};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tracing::{debug, warn};

/// Plaintext / control message sent into a spliced direction.
#[derive(Debug)]
pub enum SpliceMsg {
    /// Decrypted HTTP application data.
    AppData(Vec<u8>),
    /// Passthrough TLS handshake or alert record (e.g. `NewSessionTicket`, `close_notify`).
    Record { content_type: u8, payload: Vec<u8> },
    /// TLS 1.3 `KeyUpdate` record; writer encrypts under current key then rotates.
    KeyUpdate(Vec<u8>),
}

/// Active spliced session handed to the HTTP/1 handler.
pub struct SplicedStreams {
    /// Decrypted application bytes sent by the client (Roblox).
    pub client_in: mpsc::Receiver<Vec<u8>>,
    /// Writes bytes to the real upstream server (encrypted with client's write key).
    pub upstream_out: mpsc::Sender<SpliceMsg>,
    /// Decrypted application bytes sent by the real upstream server.
    pub upstream_in: mpsc::Receiver<Vec<u8>>,
    /// Writes bytes back to the client (Roblox) (encrypted with server's write key).
    pub client_out: mpsc::Sender<SpliceMsg>,
}

enum ActiveDirection {
    Tls13(Tls13Cipher),
    Tls12(Tls12Cipher),
}

impl ActiveDirection {
    async fn write_msg(
        &mut self,
        writer: &mut OwnedWriteHalf,
        msg: SpliceMsg,
    ) -> Result<(), String> {
        match (self, msg) {
            (ActiveDirection::Tls13(c), SpliceMsg::AppData(data)) => {
                write_encrypted_tls13(writer, c, CONTENT_TYPE_APP_DATA, &data)
                    .await
                    .map_err(|e| e.to_string())
            }
            (ActiveDirection::Tls13(c), SpliceMsg::Record { content_type, payload }) => {
                write_encrypted_tls13(writer, c, content_type, &payload)
                    .await
                    .map_err(|e| e.to_string())
            }
            (ActiveDirection::Tls13(c), SpliceMsg::KeyUpdate(payload)) => {
                write_encrypted_tls13(writer, c, CONTENT_TYPE_HANDSHAKE, &payload)
                    .await
                    .map_err(|e| e.to_string())?;
                c.update_key().map_err(|e| e.to_string())
            }
            (ActiveDirection::Tls12(c), SpliceMsg::AppData(data)) => {
                write_encrypted_tls12(writer, c, CONTENT_TYPE_APP_DATA, &data)
                    .await
                    .map_err(|e| e.to_string())
            }
            (ActiveDirection::Tls12(c), SpliceMsg::Record { content_type, payload }) => {
                write_encrypted_tls12(writer, c, content_type, &payload)
                    .await
                    .map_err(|e| e.to_string())
            }
            (ActiveDirection::Tls12(_), SpliceMsg::KeyUpdate(_)) => Ok(()),
        }
    }
}

/// Immediately relays raw TCP bytes in both directions without touching TLS.
pub async fn passthrough_bidirectional(
    mut client: TcpStream,
    mut upstream: TcpStream,
    client_prefill: &[u8],
    upstream_prefill: &[u8],
) {
    if !client_prefill.is_empty() && upstream.write_all(client_prefill).await.is_err() {
        return;
    }
    if !upstream_prefill.is_empty() && client.write_all(upstream_prefill).await.is_err() {
        return;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
}

/// Attempts to splice a connected `(client, upstream)` TLS tunnel.
///
/// If splicing succeeds, calls `on_spliced(streams)` while background tasks
/// encrypt/decrypt records. If splicing cannot proceed (non-TLS, unsupported
/// cipher, keyscan miss, or AEAD verification failure), falls back transparently
/// to raw encrypted `copy_bidirectional` and returns without error.
pub async fn run_spliced_or_passthrough<F, Fut>(
    host: String,
    mut client: TcpStream,
    mut upstream: TcpStream,
    client_local_port: u16,
    key_provider: Arc<KeyProvider>,
    on_spliced: F,
) where
    F: FnOnce(SplicedStreams) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let _ = client.set_nodelay(true);
    let _ = upstream.set_nodelay(true);

    // 1. Read and forward the initial ClientHello verbatim while parsing random.
    let mut client_hs_acc = HandshakeAccumulator::default();
    let mut client_hello_info: Option<ClientHelloInfo> = None;

    let mut client_prefill = Vec::new();
    for _ in 0..8 {
        let rec = match read_tls_record(&mut client).await {
            Ok(Some(r)) => r,
            _ => return,
        };
        let (header, payload) = rec;
        if header[0] != CONTENT_TYPE_HANDSHAKE {
            client_prefill.extend_from_slice(&header);
            client_prefill.extend_from_slice(&payload);
            passthrough_bidirectional(client, upstream, &client_prefill, &[]).await;
            return;
        }
        if write_raw_tls_record(&mut upstream, &header, &payload).await.is_err() {
            return;
        }
        client_hs_acc.push(&payload);
        while let Some(msg) = client_hs_acc.next_message() {
            if msg[0] == HANDSHAKE_CLIENT_HELLO {
                client_hello_info = ClientHelloInfo::parse(&msg);
            }
        }
        if client_hello_info.is_some() {
            break;
        }
    }

    let Some(ch) = client_hello_info else {
        passthrough_bidirectional(client, upstream, &[], &[]).await;
        return;
    };

    // 2. Read and forward ServerHello verbatim (handling HelloRetryRequest if any).
    let mut server_hs_acc = HandshakeAccumulator::default();
    let mut server_hello_info: Option<ServerHelloInfo> = None;
    let mut server_sent_ccs = false;

    for _ in 0..16 {
        let rec = match read_tls_record(&mut upstream).await {
            Ok(Some(r)) => r,
            _ => return,
        };
        let (header, payload) = rec;
        if write_raw_tls_record(&mut client, &header, &payload).await.is_err() {
            return;
        }
        match header[0] {
            CONTENT_TYPE_CHANGE_CIPHER_SPEC => {
                server_sent_ccs = true;
            }
            CONTENT_TYPE_HANDSHAKE => {
                server_hs_acc.push(&payload);
                while let Some(msg) = server_hs_acc.next_message() {
                    if msg[0] == HANDSHAKE_SERVER_HELLO {
                        if let Some(sh) = ServerHelloInfo::parse(&msg) {
                            if sh.is_hrr {
                                debug!("TLS HRR observed on {} — passing through verbatim", host);
                                passthrough_bidirectional(client, upstream, &[], &[]).await;
                                return;
                            }
                            server_hello_info = Some(sh);
                        }
                    }
                }
                if server_hello_info.is_some() {
                    break;
                }
            }
            CONTENT_TYPE_ALERT => {
                return;
            }
            _ => {
                passthrough_bidirectional(client, upstream, &[], &[]).await;
                return;
            }
        }
    }

    let Some(sh) = server_hello_info else {
        passthrough_bidirectional(client, upstream, &[], &[]).await;
        return;
    };

    if sh.is_tls13 {
        let Some(suite) = Tls13Suite::from_cipher(sh.cipher) else {
            debug!("Unsupported TLS 1.3 cipher 0x{:04x} on {} — passthrough", sh.cipher, host);
            passthrough_bidirectional(client, upstream, &[], &[]).await;
            return;
        };
        splice_tls13(
            host,
            client,
            upstream,
            client_local_port,
            ch.random,
            sh.random,
            suite,
            server_sent_ccs,
            key_provider,
            on_spliced,
        )
        .await;
    } else {
        let Some(suite) = Tls12Suite::from_cipher(sh.cipher) else {
            debug!("Unsupported TLS 1.2 cipher 0x{:04x} on {} — passthrough", sh.cipher, host);
            passthrough_bidirectional(client, upstream, &[], &[]).await;
            return;
        };
        splice_tls12(
            host,
            client,
            upstream,
            client_local_port,
            ch.random,
            sh.random,
            suite,
            key_provider,
            on_spliced,
        )
        .await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn splice_tls13<F, Fut>(
    host: String,
    mut client: TcpStream,
    mut upstream: TcpStream,
    client_local_port: u16,
    client_random: [u8; 32],
    server_random: [u8; 32],
    suite: Tls13Suite,
    _server_sent_ccs: bool,
    key_provider: Arc<KeyProvider>,
    on_spliced: F,
) where
    F: FnOnce(SplicedStreams) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    // Relay the encrypted TLS 1.3 handshake flight (server EncryptedExtensions..Finished
    // and client [CCS] + Finished) verbatim until the client emits its first application record.
    let mut pending_client_app_rec: Option<([u8; 5], Vec<u8>)> = None;
    let mut pending_server_app_recs: Vec<([u8; 5], Vec<u8>)> = Vec::new();
    let mut client_sent_ccs = false;
    let mut client_sent_hs_finished = false;
    let mut server_hs_records = 0usize;

    // Step A: wait for the client's first encrypted record (client Finished under c hs traffic)
    // while continuously relaying server handshake records to the client.
    loop {
        tokio::select! {
            rec = read_tls_record(&mut upstream) => {
                match rec {
                    Ok(Some((header, payload))) => {
                        if write_raw_tls_record(&mut client, &header, &payload).await.is_err() {
                            return;
                        }
                        if header[0] == CONTENT_TYPE_APP_DATA {
                            server_hs_records += 1;
                            if server_hs_records > 16 {
                                // Too many records before clientFinished — bail to raw relay.
                                passthrough_bidirectional(client, upstream, &[], &[]).await;
                                return;
                            }
                        } else if header[0] == CONTENT_TYPE_ALERT {
                            return;
                        }
                    }
                    _ => return,
                }
            }
            rec = read_tls_record(&mut client) => {
                match rec {
                    Ok(Some((header, payload))) => {
                        if header[0] == CONTENT_TYPE_CHANGE_CIPHER_SPEC {
                            client_sent_ccs = true;
                            if write_raw_tls_record(&mut upstream, &header, &payload).await.is_err() {
                                return;
                            }
                            continue;
                        }
                        if header[0] == CONTENT_TYPE_APP_DATA {
                            if !client_sent_hs_finished {
                                // This is client Finished (encrypted under c hs traffic).
                                // Forward it verbatim so both endpoints complete the handshake cleanly.
                                client_sent_hs_finished = true;
                                if write_raw_tls_record(&mut upstream, &header, &payload).await.is_err() {
                                    return;
                                }
                                let _ = client_sent_ccs;
                                break;
                            }
                            pending_client_app_rec = Some((header, payload));
                            break;
                        }
                        if write_raw_tls_record(&mut upstream, &header, &payload).await.is_err() {
                            return;
                        }
                        if header[0] == CONTENT_TYPE_ALERT {
                            return;
                        }
                    }
                    _ => return,
                }
            }
        }
    }

    // Step B: wait briefly for the client's first application record (seq = 0 under c ap traffic)
    // while buffering any server post-handshake app records (e.g. NewSessionTicket, ALSO seq = 0 under s ap traffic!).
    // Buffering guarantees server record seq = 0 is NOT forwarded raw without our cipher tracking it.
    if pending_client_app_rec.is_none() {
        let wait_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(wait_deadline) => {
                    // Client didn't send app data yet; flush any buffered server records and passthrough.
                    let mut up_pre = Vec::new();
                    for (h, p) in pending_server_app_recs {
                        up_pre.extend_from_slice(&h);
                        up_pre.extend_from_slice(&p);
                    }
                    passthrough_bidirectional(client, upstream, &[], &up_pre).await;
                    return;
                }
                rec = read_tls_record(&mut upstream) => {
                    match rec {
                        Ok(Some((header, payload))) => {
                            if header[0] == CONTENT_TYPE_APP_DATA {
                                pending_server_app_recs.push((header, payload));
                                if pending_server_app_recs.len() > 8 {
                                    let mut up_pre = Vec::new();
                                    for (h, p) in pending_server_app_recs {
                                        up_pre.extend_from_slice(&h);
                                        up_pre.extend_from_slice(&p);
                                    }
                                    passthrough_bidirectional(client, upstream, &[], &up_pre).await;
                                    return;
                                }
                            } else {
                                if write_raw_tls_record(&mut client, &header, &payload).await.is_err() {
                                    return;
                                }
                                if header[0] == CONTENT_TYPE_ALERT {
                                    return;
                                }
                            }
                        }
                        _ => return,
                    }
                }
                rec = read_tls_record(&mut client) => {
                    match rec {
                        Ok(Some((header, payload))) => {
                            if header[0] == CONTENT_TYPE_APP_DATA {
                                pending_client_app_rec = Some((header, payload));
                                break;
                            }
                            if write_raw_tls_record(&mut upstream, &header, &payload).await.is_err() {
                                return;
                            }
                            if header[0] == CONTENT_TYPE_ALERT {
                                return;
                            }
                        }
                        _ => return,
                    }
                }
            }
        }
    }

    let Some((first_c_hdr, first_c_payload)) = pending_client_app_rec else {
        return;
    };

    // Step C: scan Roblox process memory for TLS 1.3 application traffic secrets.
    let secrets = key_provider
        .get_secrets(client_random, Some(server_random), client_local_port)
        .await;

    let Some(Secrets::Tls13 {
        client_traffic_secret,
        server_traffic_secret,
        ..
    }) = secrets
    else {
        let mut c_pre = Vec::with_capacity(5 + first_c_payload.len());
        c_pre.extend_from_slice(&first_c_hdr);
        c_pre.extend_from_slice(&first_c_payload);
        let mut u_pre = Vec::new();
        for (h, p) in pending_server_app_recs {
            u_pre.extend_from_slice(&h);
            u_pre.extend_from_slice(&p);
        }
        passthrough_bidirectional(client, upstream, &c_pre, &u_pre).await;
        return;
    };

    // Step D: initialize all 4 cipher states and verify decrypt on the first client app record!
    let (mut c_in, c_out, mut s_in, s_out) = match (
        Tls13Cipher::new(suite, &client_traffic_secret),
        Tls13Cipher::new(suite, &client_traffic_secret),
        Tls13Cipher::new(suite, &server_traffic_secret),
        Tls13Cipher::new(suite, &server_traffic_secret),
    ) {
        (Ok(a), Ok(b), Ok(c), Ok(d)) => (a, b, c, d),
        _ => {
            let mut c_pre = Vec::with_capacity(5 + first_c_payload.len());
            c_pre.extend_from_slice(&first_c_hdr);
            c_pre.extend_from_slice(&first_c_payload);
            let mut u_pre = Vec::new();
            for (h, p) in pending_server_app_recs {
                u_pre.extend_from_slice(&h);
                u_pre.extend_from_slice(&p);
            }
            passthrough_bidirectional(client, upstream, &c_pre, &u_pre).await;
            return;
        }
    };

    let first_c_plain = match c_in.decrypt(&first_c_hdr, &first_c_payload) {
        Ok(res) => res,
        Err(err) => {
            warn!("TLS 1.3 splice verification failed on {} ({}): falling back to passthrough", host, err);
            let mut c_pre = Vec::with_capacity(5 + first_c_payload.len());
            c_pre.extend_from_slice(&first_c_hdr);
            c_pre.extend_from_slice(&first_c_payload);
            let mut u_pre = Vec::new();
            for (h, p) in pending_server_app_recs {
                u_pre.extend_from_slice(&h);
                u_pre.extend_from_slice(&p);
            }
            passthrough_bidirectional(client, upstream, &c_pre, &u_pre).await;
            return;
        }
    };

    // Also decrypt any buffered server post-handshake records (NewSessionTicket etc.)
    // so s_in and s_out sequences remain exact.
    let mut pre_server_msgs: Vec<SpliceMsg> = Vec::new();
    for (h, p) in &pending_server_app_recs {
        match s_in.decrypt(h, p) {
            Ok((ct, plain)) => {
                if ct == CONTENT_TYPE_HANDSHAKE && plain.first() == Some(&HANDSHAKE_KEY_UPDATE) {
                    let _ = s_in.update_key();
                    pre_server_msgs.push(SpliceMsg::KeyUpdate(plain));
                } else {
                    pre_server_msgs.push(SpliceMsg::Record {
                        content_type: ct,
                        payload: plain,
                    });
                }
            }
            Err(err) => {
                warn!("TLS 1.3 buffered server record decrypt failed on {} ({}): passthrough", host, err);
                let mut c_pre = Vec::with_capacity(5 + first_c_payload.len());
                c_pre.extend_from_slice(&first_c_hdr);
                c_pre.extend_from_slice(&first_c_payload);
                let mut u_pre = Vec::new();
                for (h2, p2) in pending_server_app_recs {
                    u_pre.extend_from_slice(&h2);
                    u_pre.extend_from_slice(&p2);
                }
                passthrough_bidirectional(client, upstream, &c_pre, &u_pre).await;
                return;
            }
        }
    }

    // Verified! Spawn full-duplex TLS 1.3 record pumps.
    let (client_r, client_w) = client.into_split();
    let (upstream_r, upstream_w) = upstream.into_split();

    let (client_in_tx, client_in_rx) = mpsc::channel::<Vec<u8>>(64);
    let (upstream_out_tx, upstream_out_rx) = mpsc::channel::<SpliceMsg>(64);
    let (upstream_in_tx, upstream_in_rx) = mpsc::channel::<Vec<u8>>(64);
    let (client_out_tx, client_out_rx) = mpsc::channel::<SpliceMsg>(64);

    // Queue any post-handshake server records (NewSessionTicket) ahead of HTTP responses.
    for msg in pre_server_msgs {
        if let SpliceMsg::Record {
            content_type: CONTENT_TYPE_APP_DATA,
            payload,
        } = msg
        {
            let _ = upstream_in_tx.send(payload).await;
        } else {
            let _ = client_out_tx.send(msg).await;
        }
    }

    // Queue the verified first client record.
    match first_c_plain {
        (CONTENT_TYPE_APP_DATA, data) => {
            let _ = client_in_tx.send(data).await;
        }
        (CONTENT_TYPE_HANDSHAKE, data) if data.first() == Some(&HANDSHAKE_KEY_UPDATE) => {
            let _ = c_in.update_key();
            let _ = upstream_out_tx.send(SpliceMsg::KeyUpdate(data)).await;
        }
        (ct, data) => {
            let _ = upstream_out_tx
                .send(SpliceMsg::Record {
                    content_type: ct,
                    payload: data,
                })
                .await;
        }
    }

    tokio::spawn(writer_pump(upstream_w, upstream_out_rx, ActiveDirection::Tls13(c_out)));
    tokio::spawn(writer_pump(client_w, client_out_rx, ActiveDirection::Tls13(s_out)));
    tokio::spawn(tls13_reader_pump(client_r, c_in, client_in_tx, upstream_out_tx.clone()));
    tokio::spawn(tls13_reader_pump(upstream_r, s_in, upstream_in_tx, client_out_tx.clone()));

    on_spliced(SplicedStreams {
        client_in: client_in_rx,
        upstream_out: upstream_out_tx,
        upstream_in: upstream_in_rx,
        client_out: client_out_tx,
    })
    .await;
}

#[allow(clippy::too_many_arguments)]
async fn splice_tls12<F, Fut>(
    host: String,
    mut client: TcpStream,
    mut upstream: TcpStream,
    client_local_port: u16,
    client_random: [u8; 32],
    server_random: [u8; 32],
    suite: Tls12Suite,
    key_provider: Arc<KeyProvider>,
    on_spliced: F,
) where
    F: FnOnce(SplicedStreams) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    // Relay handshake until both sides send ChangeCipherSpec + Finished (seq 0).
    let mut client_ccs = false;
    let mut server_ccs = false;
    let mut client_fin: Option<([u8; 5], Vec<u8>)> = None;
    let mut server_fin: Option<([u8; 5], Vec<u8>)> = None;

    while client_fin.is_none() || server_fin.is_none() {
        tokio::select! {
            rec = read_tls_record(&mut client) => {
                match rec {
                    Ok(Some((header, payload))) => {
                        if write_raw_tls_record(&mut upstream, &header, &payload).await.is_err() {
                            return;
                        }
                        if header[0] == CONTENT_TYPE_CHANGE_CIPHER_SPEC {
                            client_ccs = true;
                        } else if client_ccs && client_fin.is_none() && header[0] == CONTENT_TYPE_HANDSHAKE {
                            client_fin = Some((header, payload));
                        } else if header[0] == CONTENT_TYPE_ALERT {
                            return;
                        }
                    }
                    _ => return,
                }
            }
            rec = read_tls_record(&mut upstream) => {
                match rec {
                    Ok(Some((header, payload))) => {
                        if write_raw_tls_record(&mut client, &header, &payload).await.is_err() {
                            return;
                        }
                        if header[0] == CONTENT_TYPE_CHANGE_CIPHER_SPEC {
                            server_ccs = true;
                        } else if server_ccs && server_fin.is_none() && header[0] == CONTENT_TYPE_HANDSHAKE {
                            server_fin = Some((header, payload));
                        } else if header[0] == CONTENT_TYPE_ALERT {
                            return;
                        }
                    }
                    _ => return,
                }
            }
        }
    }

    let (Some((c_fin_hdr, c_fin_payload)), Some((s_fin_hdr, s_fin_payload))) =
        (client_fin, server_fin)
    else {
        return;
    };

    // Wait for first client app data record or timeout to passthrough.
    let first_c_app = match tokio::time::timeout(
        std::time::Duration::from_secs(10),
        read_tls_record(&mut client),
    )
    .await
    {
        Ok(Ok(Some((h, p)))) if h[0] == CONTENT_TYPE_APP_DATA => (h, p),
        Ok(Ok(Some((h, p)))) => {
            let mut c_pre = Vec::with_capacity(5 + p.len());
            c_pre.extend_from_slice(&h);
            c_pre.extend_from_slice(&p);
            passthrough_bidirectional(client, upstream, &c_pre, &[]).await;
            return;
        }
        _ => return,
    };

    let secrets = key_provider
        .get_secrets(client_random, Some(server_random), client_local_port)
        .await;

    let Some(Secrets::Tls12 { master_secret }) = secrets else {
        let mut c_pre = Vec::with_capacity(5 + first_c_app.1.len());
        c_pre.extend_from_slice(&first_c_app.0);
        c_pre.extend_from_slice(&first_c_app.1);
        passthrough_bidirectional(client, upstream, &c_pre, &[]).await;
        return;
    };

    let Ok((c_in_chk_init, _)) =
        derive_tls12_ciphers(suite, &master_secret, &client_random, &server_random)
    else {
        let mut c_pre = Vec::with_capacity(5 + first_c_app.1.len());
        c_pre.extend_from_slice(&first_c_app.0);
        c_pre.extend_from_slice(&first_c_app.1);
        passthrough_bidirectional(client, upstream, &c_pre, &[]).await;
        return;
    };
    let mut c_in_chk = c_in_chk_init;

    let Ok((_, mut s_in_chk)) =
        derive_tls12_ciphers(suite, &master_secret, &client_random, &server_random)
    else {
        let mut c_pre = Vec::with_capacity(5 + first_c_app.1.len());
        c_pre.extend_from_slice(&first_c_app.0);
        c_pre.extend_from_slice(&first_c_app.1);
        passthrough_bidirectional(client, upstream, &c_pre, &[]).await;
        return;
    };

    // Verify Finished (seq 0) in both directions!
    if c_in_chk.decrypt(c_fin_hdr[0], &c_fin_payload).is_err()
        || s_in_chk.decrypt(s_fin_hdr[0], &s_fin_payload).is_err()
    {
        warn!("TLS 1.2 Finished verification failed on {} — falling back to passthrough", host);
        let mut c_pre = Vec::with_capacity(5 + first_c_app.1.len());
        c_pre.extend_from_slice(&first_c_app.0);
        c_pre.extend_from_slice(&first_c_app.1);
        passthrough_bidirectional(client, upstream, &c_pre, &[]).await;
        return;
    }

    let first_c_plain = match c_in_chk.decrypt(CONTENT_TYPE_APP_DATA, &first_c_app.1) {
        Ok(p) => p,
        Err(err) => {
            warn!("TLS 1.2 first record decrypt failed on {} ({}) — passthrough", host, err);
            let mut c_pre = Vec::with_capacity(5 + first_c_app.1.len());
            c_pre.extend_from_slice(&first_c_app.0);
            c_pre.extend_from_slice(&first_c_app.1);
            passthrough_bidirectional(client, upstream, &c_pre, &[]).await;
            return;
        }
    };

    let Ok((mut c_out_f, mut s_out_f)) =
        derive_tls12_ciphers(suite, &master_secret, &client_random, &server_random)
    else {
        return;
    };
    c_out_f.set_seq(1);
    s_out_f.set_seq(1);

    let (client_r, client_w) = client.into_split();
    let (upstream_r, upstream_w) = upstream.into_split();

    let (client_in_tx, client_in_rx) = mpsc::channel::<Vec<u8>>(64);
    let (upstream_out_tx, upstream_out_rx) = mpsc::channel::<SpliceMsg>(64);
    let (upstream_in_tx, upstream_in_rx) = mpsc::channel::<Vec<u8>>(64);
    let (client_out_tx, client_out_rx) = mpsc::channel::<SpliceMsg>(64);

    let _ = client_in_tx.send(first_c_plain).await;

    tokio::spawn(writer_pump(upstream_w, upstream_out_rx, ActiveDirection::Tls12(c_out_f)));
    tokio::spawn(writer_pump(client_w, client_out_rx, ActiveDirection::Tls12(s_out_f)));
    tokio::spawn(tls12_reader_pump(client_r, c_in_chk, client_in_tx, upstream_out_tx.clone()));
    tokio::spawn(tls12_reader_pump(upstream_r, s_in_chk, upstream_in_tx, client_out_tx.clone()));

    on_spliced(SplicedStreams {
        client_in: client_in_rx,
        upstream_out: upstream_out_tx,
        upstream_in: upstream_in_rx,
        client_out: client_out_tx,
    })
    .await;
}

async fn writer_pump(
    mut writer: OwnedWriteHalf,
    mut rx: mpsc::Receiver<SpliceMsg>,
    mut cipher: ActiveDirection,
) {
    while let Some(msg) = rx.recv().await {
        if cipher.write_msg(&mut writer, msg).await.is_err() {
            break;
        }
    }
    let _ = writer.shutdown().await;
}

async fn tls13_reader_pump(
    mut reader: OwnedReadHalf,
    mut cipher: Tls13Cipher,
    app_tx: mpsc::Sender<Vec<u8>>,
    forward_tx: mpsc::Sender<SpliceMsg>,
) {
    while let Ok(Some((header, payload))) = read_tls_record(&mut reader).await {
        if header[0] == CONTENT_TYPE_CHANGE_CIPHER_SPEC {
            continue;
        }
        if header[0] != CONTENT_TYPE_APP_DATA {
            break;
        }
        let Ok((ct, plain)) = cipher.decrypt(&header, &payload) else {
            break;
        };
        match ct {
            CONTENT_TYPE_APP_DATA => {
                if app_tx.send(plain).await.is_err() {
                    break;
                }
            }
            CONTENT_TYPE_HANDSHAKE => {
                if plain.first() == Some(&HANDSHAKE_KEY_UPDATE) {
                    if cipher.update_key().is_err() {
                        break;
                    }
                    if forward_tx.send(SpliceMsg::KeyUpdate(plain)).await.is_err() {
                        break;
                    }
                } else if forward_tx
                    .send(SpliceMsg::Record {
                        content_type: ct,
                        payload: plain,
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
            CONTENT_TYPE_ALERT => {
                let _ = forward_tx
                    .send(SpliceMsg::Record {
                        content_type: ct,
                        payload: plain,
                    })
                    .await;
                break;
            }
            _ => {}
        }
    }
}

async fn tls12_reader_pump(
    mut reader: OwnedReadHalf,
    mut cipher: Tls12Cipher,
    app_tx: mpsc::Sender<Vec<u8>>,
    forward_tx: mpsc::Sender<SpliceMsg>,
) {
    while let Ok(Some((header, payload))) = read_tls_record(&mut reader).await {
        if header[0] == CONTENT_TYPE_CHANGE_CIPHER_SPEC {
            continue;
        }
        let Ok(plain) = cipher.decrypt(header[0], &payload) else {
            break;
        };
        match header[0] {
            CONTENT_TYPE_APP_DATA => {
                if app_tx.send(plain).await.is_err() {
                    break;
                }
            }
            CONTENT_TYPE_ALERT => {
                let _ = forward_tx
                    .send(SpliceMsg::Record {
                        content_type: header[0],
                        payload: plain,
                    })
                    .await;
                break;
            }
            _ => {
                if forward_tx
                    .send(SpliceMsg::Record {
                        content_type: header[0],
                        payload: plain,
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    }
}

/// Helper used by non-TLS fallback callers to flush a pre-read buffer cleanly.
#[allow(dead_code)]
pub async fn read_initial_peek(stream: &mut TcpStream, buf: &mut [u8]) -> usize {
    stream.read(buf).await.unwrap_or(0)
}
