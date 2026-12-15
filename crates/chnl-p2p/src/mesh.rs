use crate::ipc::{
    write_ipc_control, write_ipc_peer_data, InboundControl, IpcFrame, OutboundControl, Role,
    MAX_MESH_PEERS,
};
use crate::p2p::{
    bind_direct_endpoint, collect_direct_addrs, read_quic_frame, recv_ipc, wait_cancel,
    write_ctrl_or_cancel, write_quic_frame, CancelReason, LIVENESS_MAGIC, MAX_CANDIDATE_ADDRS,
    MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, PUNCH_ALPN, SHUTDOWN_IO_TIMEOUT, STUN_TIMEOUT,
};
use crate::stun::probe_reflexive_addr;
use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::{Endpoint, EndpointAddr, EndpointId, TransportAddr};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::str::FromStr;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncWrite;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;

const AUTH_TOKEN_BYTES: usize = 32;
const MESH_LIVENESS_BYTES: usize = 8 + AUTH_TOKEN_BYTES;
const MESH_INIT_PROOF_DOMAIN: &[u8] = b"chnl-p2p-mesh-init-v1\0";
const MESH_RESP_PROOF_DOMAIN: &[u8] = b"chnl-p2p-mesh-resp-v1\0";
const PER_PEER_OUTBOUND_QUEUE_CAP: usize = 256;
const STDOUT_OUTBOUND_QUEUE_CAP: usize = 512;

fn derive_mesh_liveness_proofs(
    auth_token: &[u8; AUTH_TOKEN_BYTES],
) -> ([u8; MESH_LIVENESS_BYTES], [u8; MESH_LIVENESS_BYTES]) {
    let mut init_hasher = Sha256::new();
    init_hasher.update(MESH_INIT_PROOF_DOMAIN);
    init_hasher.update(auth_token);
    let init_digest = init_hasher.finalize();

    let mut resp_hasher = Sha256::new();
    resp_hasher.update(MESH_RESP_PROOF_DOMAIN);
    resp_hasher.update(auth_token);
    let resp_digest = resp_hasher.finalize();

    let mut init_probe = [0u8; MESH_LIVENESS_BYTES];
    init_probe[..8].copy_from_slice(LIVENESS_MAGIC);
    init_probe[8..].copy_from_slice(&init_digest);

    let mut resp_probe = [0u8; MESH_LIVENESS_BYTES];
    resp_probe[..8].copy_from_slice(LIVENESS_MAGIC);
    resp_probe[8..].copy_from_slice(&resp_digest);

    (init_probe, resp_probe)
}

enum MeshStdoutMsg {
    Control(OutboundControl),
    PeerData { peer_id: u16, payload: Vec<u8> },
}

fn try_send_ctrl(
    stdout_tx: &mpsc::Sender<MeshStdoutMsg>,
    ctrl: OutboundControl,
) -> Result<(), String> {
    stdout_tx
        .try_send(MeshStdoutMsg::Control(ctrl))
        .map_err(|_| "mesh stdout control queue saturated".to_string())
}

enum InternalPeerEvent {
    Connected {
        peer_id: u16,
        conn: Connection,
        out_tx: mpsc::Sender<Arc<Vec<u8>>>,
        writer_task: JoinHandle<()>,
        reader_task: JoinHandle<()>,
    },
    Failed {
        peer_id: u16,
        message: String,
    },
    Disconnected {
        peer_id: u16,
        reason: String,
    },
}

struct PendingAcceptEntry {
    peer_id: u16,
    conn_tx: oneshot::Sender<Connection>,
}

enum PeerSlot {
    Connecting {
        task: JoinHandle<()>,
        remote_endpoint_id: EndpointId,
    },
    Connected {
        conn: Connection,
        out_tx: mpsc::Sender<Arc<Vec<u8>>>,
        writer_task: JoinHandle<()>,
        reader_task: JoinHandle<()>,
    },
}

impl PeerSlot {
    fn shutdown(self, pending_accepts: &Mutex<HashMap<EndpointId, PendingAcceptEntry>>) {
        match self {
            PeerSlot::Connecting {
                task,
                remote_endpoint_id,
            } => {
                task.abort();
                if let Ok(mut guard) = pending_accepts.lock() {
                    guard.remove(&remote_endpoint_id);
                }
            }
            PeerSlot::Connected {
                conn,
                writer_task,
                reader_task,
                ..
            } => {
                writer_task.abort();
                reader_task.abort();
                conn.close(0u32.into(), b"peer_removed");
            }
        }
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn decode_base64url_32(input: &str) -> Result<[u8; AUTH_TOKEN_BYTES], String> {
    if input.len() != 43 {
        return Err("auth_token must be 43 base64url chars (32 bytes)".to_string());
    }
    let mut vals = [0u8; 43];
    for (i, b) in input.bytes().enumerate() {
        vals[i] = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return Err("auth_token contains invalid base64url character".to_string()),
        };
    }
    // Reject non-canonical trailing padding bits in the final 6-bit group (2 bits unused for 32 bytes)
    if (vals[42] & 0x03) != 0 {
        return Err("auth_token has non-canonical trailing bits".to_string());
    }
    let mut out = [0u8; AUTH_TOKEN_BYTES];
    let mut out_idx = 0;
    for chunk in vals[..40].chunks_exact(4) {
        let n = ((chunk[0] as u32) << 18)
            | ((chunk[1] as u32) << 12)
            | ((chunk[2] as u32) << 6)
            | (chunk[3] as u32);
        out[out_idx] = ((n >> 16) & 0xff) as u8;
        out[out_idx + 1] = ((n >> 8) & 0xff) as u8;
        out[out_idx + 2] = (n & 0xff) as u8;
        out_idx += 3;
    }
    let rem = ((vals[40] as u32) << 12) | ((vals[41] as u32) << 6) | (vals[42] as u32);
    out[30] = ((rem >> 10) & 0xff) as u8;
    out[31] = ((rem >> 2) & 0xff) as u8;
    Ok(out)
}

pub(crate) async fn run_mesh_session<W>(
    alpn_str: String,
    enable_stun: bool,
    default_timeout_ms: u64,
    max_peers: u8,
    ipc_rx: &mut mpsc::UnboundedReceiver<Result<IpcFrame, String>>,
    queued_bytes: &AtomicUsize,
    cancel_rx: &mut watch::Receiver<Option<CancelReason>>,
    mut writer: W,
) -> Result<(), String>
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    if alpn_str.is_empty() || alpn_str.len() > 255 {
        return Err("invalid ALPN length".to_string());
    }
    if !(3..=MAX_MESH_PEERS).contains(&max_peers) {
        return Err(format!("max_peers must be between 3 and {MAX_MESH_PEERS}"));
    }
    let max_remote_peers = (max_peers - 1) as usize;
    let alpn = Arc::new(alpn_str.into_bytes());

    let stun_result = if enable_stun {
        tokio::select! {
            biased;
            reason = wait_cancel(cancel_rx) => {
                return match reason {
                    CancelReason::StdinEof => Ok(()),
                    CancelReason::Error(err) => Err(err),
                };
            }
            res = probe_reflexive_addr(STUN_TIMEOUT) => res,
        }
    } else {
        None
    };

    let endpoint = tokio::select! {
        biased;
        reason = wait_cancel(cancel_rx) => {
            return match reason {
                CancelReason::StdinEof => Ok(()),
                CancelReason::Error(err) => Err(err),
            };
        }
        res = bind_direct_endpoint(&alpn, stun_result) => res?,
    };
    let addrs = collect_direct_addrs(&endpoint, stun_result.map(|(_, addr)| addr));

    if addrs.is_empty() {
        let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
        return Err("no direct UDP socket addresses available".to_string());
    }

    let ready_msg = OutboundControl::Ready {
        endpoint_id: endpoint.id().to_string(),
        addrs: addrs.iter().map(SocketAddr::to_string).collect(),
    };
    match write_ctrl_or_cancel(&mut writer, cancel_rx, ready_msg).await {
        Ok(true) => {}
        Ok(false) => {
            let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
            return Ok(());
        }
        Err(err) => {
            let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
            return Err(err);
        }
    }

    let (stdout_tx, mut stdout_rx) = mpsc::channel::<MeshStdoutMsg>(STDOUT_OUTBOUND_QUEUE_CAP);
    let mut writer_cancel = cancel_rx.clone();
    let stdout_task = tokio::spawn(async move {
        while let Some(msg) = tokio::select! {
            biased;
            reason = wait_cancel(&mut writer_cancel) => {
                return match reason {
                    CancelReason::StdinEof => Ok(()),
                    CancelReason::Error(err) => Err(err),
                };
            }
            item = stdout_rx.recv() => item,
        } {
            let res = match msg {
                MeshStdoutMsg::Control(ctrl) => write_ipc_control(&mut writer, &ctrl).await,
                MeshStdoutMsg::PeerData { peer_id, payload } => {
                    write_ipc_peer_data(&mut writer, peer_id, &payload).await
                }
            };
            if let Err(err) = res {
                return Err(err);
            }
        }
        Ok::<(), String>(())
    });

    let pending_accepts: Arc<Mutex<HashMap<EndpointId, PendingAcceptEntry>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let accept_ep = endpoint.clone();
    let accept_alpn = Arc::clone(&alpn);
    let accept_pending = Arc::clone(&pending_accepts);
    let accept_task = tokio::spawn(async move {
        while let Some(incoming) = accept_ep.accept().await {
            let alpn_ref = Arc::clone(&accept_alpn);
            let pending_ref = Arc::clone(&accept_pending);
            tokio::spawn(async move {
                let conn = match tokio::time::timeout(Duration::from_secs(5), incoming).await {
                    Ok(Ok(c)) => c,
                    _ => return,
                };
                if conn.alpn() != alpn_ref.as_slice() {
                    conn.close(1u32.into(), b"alpn_mismatch");
                    return;
                }
                let remote_id = conn.remote_id();
                let waiter = pending_ref
                    .lock()
                    .ok()
                    .and_then(|mut map| map.remove(&remote_id));
                match waiter {
                    Some(entry) => {
                        let _ = entry.conn_tx.send(conn);
                    }
                    None => {
                        conn.close(1u32.into(), b"unauthorized_peer");
                    }
                }
            });
        }
    });

    let (peer_ev_tx, mut peer_ev_rx) = mpsc::unbounded_channel::<InternalPeerEvent>();
    let mut peers: HashMap<u16, PeerSlot> = HashMap::new();
    let mut stdout_task = stdout_task;
    let final_result: Result<(), String>;

    loop {
        tokio::select! {
            biased;
            reason = wait_cancel(cancel_rx) => {
                final_result = match reason {
                    CancelReason::StdinEof => Ok(()),
                    CancelReason::Error(err) => Err(err),
                };
                break;
            }
            stdout_done = &mut stdout_task => {
                final_result = match stdout_done {
                    Ok(res) => res,
                    Err(_) => Err("mesh stdout writer aborted".to_string()),
                };
                break;
            }
            Some(ev) = peer_ev_rx.recv() => {
                match ev {
                    InternalPeerEvent::Connected {
                        peer_id,
                        conn,
                        out_tx,
                        writer_task,
                        reader_task,
                    } => {
                        if let Some(PeerSlot::Connecting { .. }) = peers.get(&peer_id) {
                            peers.insert(
                                peer_id,
                                PeerSlot::Connected {
                                    conn,
                                    out_tx,
                                    writer_task,
                                    reader_task,
                                },
                            );
                            if let Err(err) = try_send_ctrl(
                                &stdout_tx,
                                OutboundControl::PeerConnected {
                                    peer_id,
                                    remote_addr: None,
                                },
                            ) {
                                final_result = Err(err);
                                break;
                            }
                        } else {
                            writer_task.abort();
                            reader_task.abort();
                            conn.close(0u32.into(), b"stale_peer");
                        }
                    }
                    InternalPeerEvent::Failed { peer_id, message } => {
                        if let Some(PeerSlot::Connecting { .. }) = peers.get(&peer_id) {
                            if let Some(slot) = peers.remove(&peer_id) {
                                slot.shutdown(&pending_accepts);
                            }
                            if let Err(err) =
                                try_send_ctrl(&stdout_tx, OutboundControl::PeerFailed { peer_id, message })
                            {
                                final_result = Err(err);
                                break;
                            }
                        }
                    }
                    InternalPeerEvent::Disconnected { peer_id, reason } => {
                        if let Some(slot) = peers.remove(&peer_id) {
                            slot.shutdown(&pending_accepts);
                            if let Err(err) = try_send_ctrl(
                                &stdout_tx,
                                OutboundControl::PeerDisconnected { peer_id, reason },
                            ) {
                                final_result = Err(err);
                                break;
                            }
                        }
                    }
                }
            }
            ipc_res = recv_ipc(ipc_rx, queued_bytes) => {
                match ipc_res {
                    None | Some(Ok(IpcFrame::Control(InboundControl::Close))) => {
                        final_result = Ok(());
                        break;
                    }
                    Some(Err(err)) => {
                        final_result = Err(err);
                        break;
                    }
                    Some(Ok(IpcFrame::Control(InboundControl::AddPeer {
                        peer_id,
                        role,
                        peer_endpoint_id,
                        peer_addrs,
                        auth_token,
                        timeout_ms,
                    }))) => {
                        if peer_id == 0 || peers.contains_key(&peer_id) || peers.len() >= max_remote_peers {
                            if let Err(err) = try_send_ctrl(
                                &stdout_tx,
                                OutboundControl::PeerFailed {
                                    peer_id,
                                    message: "invalid peer_id, duplicate peer, or mesh full".to_string(),
                                },
                            ) {
                                final_result = Err(err);
                                break;
                            }
                            continue;
                        }
                        let parsed_id = match EndpointId::from_str(&peer_endpoint_id) {
                            Ok(id) => id,
                            Err(e) => {
                                if let Err(err) = try_send_ctrl(
                                    &stdout_tx,
                                    OutboundControl::PeerFailed {
                                        peer_id,
                                        message: format!("invalid peer_endpoint_id: {e}"),
                                    },
                                ) {
                                    final_result = Err(err);
                                    break;
                                }
                                continue;
                            }
                        };
                        let token_bytes = match decode_base64url_32(&auth_token) {
                            Ok(t) => t,
                            Err(msg) => {
                                if let Err(err) = try_send_ctrl(
                                    &stdout_tx,
                                    OutboundControl::PeerFailed { peer_id, message: msg },
                                ) {
                                    final_result = Err(err);
                                    break;
                                }
                                continue;
                            }
                        };
                        let mut parsed_addrs = Vec::new();
                        for s in peer_addrs.iter().take(MAX_CANDIDATE_ADDRS) {
                            if let Ok(sa) = s.parse::<SocketAddr>() {
                                if sa.port() > 0 && !sa.ip().is_unspecified() {
                                    parsed_addrs.push(sa);
                                }
                            }
                        }
                        if parsed_addrs.is_empty() {
                            if let Err(err) = try_send_ctrl(
                                &stdout_tx,
                                OutboundControl::PeerFailed {
                                    peer_id,
                                    message: "peer_addrs contains no valid socket addresses".to_string(),
                                },
                            ) {
                                final_result = Err(err);
                                break;
                            }
                            continue;
                        }
                        let effective_ms = if timeout_ms > 0 { timeout_ms } else { default_timeout_ms }
                            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);

                        let ep_clone = endpoint.clone();
                        let alpn_clone = Arc::clone(&alpn);
                        let pending_clone = Arc::clone(&pending_accepts);
                        let ev_tx_clone = peer_ev_tx.clone();
                        let stdout_clone = stdout_tx.clone();
                        let task = tokio::spawn(async move {
                            let peer_addr = EndpointAddr::from_parts(
                                parsed_id,
                                parsed_addrs.into_iter().map(TransportAddr::Ip),
                            );
                            let res = establish_mesh_peer(
                                &ep_clone,
                                role,
                                peer_id,
                                parsed_id,
                                peer_addr,
                                &alpn_clone,
                                &token_bytes,
                                Duration::from_millis(effective_ms),
                                &pending_clone,
                            )
                            .await;
                            match res {
                                Ok((conn, mut send_stream, mut recv_stream)) => {
                                    let (out_tx, mut out_rx) =
                                        mpsc::channel::<Arc<Vec<u8>>>(PER_PEER_OUTBOUND_QUEUE_CAP);
                                    let ev_tx_w = ev_tx_clone.clone();
                                    let writer_task = tokio::spawn(async move {
                                        while let Some(payload) = out_rx.recv().await {
                                            if let Err(err) =
                                                write_quic_frame(&mut send_stream, &payload).await
                                            {
                                                let _ = ev_tx_w.send(
                                                    InternalPeerEvent::Disconnected {
                                                        peer_id,
                                                        reason: err,
                                                    },
                                                );
                                                return;
                                            }
                                        }
                                        let _ = send_stream.finish();
                                    });
                                    let ev_tx_r = ev_tx_clone.clone();
                                    let reader_task = tokio::spawn(async move {
                                        loop {
                                            match read_quic_frame(&mut recv_stream).await {
                                                Ok(Some(payload)) => {
                                                    if stdout_clone
                                                        .send(MeshStdoutMsg::PeerData {
                                                            peer_id,
                                                            payload,
                                                        })
                                                        .await
                                                        .is_err()
                                                    {
                                                        return;
                                                    }
                                                }
                                                Ok(None) => {
                                                    let _ = ev_tx_r.send(
                                                        InternalPeerEvent::Disconnected {
                                                            peer_id,
                                                            reason: "peer_closed".to_string(),
                                                        },
                                                    );
                                                    return;
                                                }
                                                Err(err) => {
                                                    let _ = ev_tx_r.send(
                                                        InternalPeerEvent::Disconnected {
                                                            peer_id,
                                                            reason: err,
                                                        },
                                                    );
                                                    return;
                                                }
                                            }
                                        }
                                    });
                                    let _ = ev_tx_clone.send(InternalPeerEvent::Connected {
                                        peer_id,
                                        conn,
                                        out_tx,
                                        writer_task,
                                        reader_task,
                                    });
                                }
                                Err(message) => {
                                    let _ = ev_tx_clone
                                        .send(InternalPeerEvent::Failed { peer_id, message });
                                }
                            }
                        });

                        peers.insert(
                            peer_id,
                            PeerSlot::Connecting {
                                task,
                                remote_endpoint_id: parsed_id,
                            },
                        );
                    }
                    Some(Ok(IpcFrame::Control(InboundControl::RemovePeer { peer_id }))) => {
                        if let Some(slot) = peers.remove(&peer_id) {
                            slot.shutdown(&pending_accepts);
                        }
                    }
                    Some(Ok(IpcFrame::PeerData { peer_id, payload })) => {
                        let shared = Arc::new(payload);
                        if let Err(err) = send_to_mesh_peer(
                            peer_id,
                            shared,
                            &mut peers,
                            &pending_accepts,
                            &stdout_tx,
                        ) {
                            final_result = Err(err);
                            break;
                        }
                    }
                    Some(Ok(IpcFrame::BroadcastData { peer_ids, payload })) => {
                        if peer_ids.len() > max_remote_peers {
                            final_result = Err(format!(
                                "broadcast target count ({}) exceeds mesh capacity ({max_remote_peers})",
                                peer_ids.len()
                            ));
                            break;
                        }
                        let mut seen = HashSet::with_capacity(peer_ids.len());
                        if !peer_ids.iter().all(|id| seen.insert(*id)) {
                            final_result =
                                Err("duplicate peer_id in broadcast targets".to_string());
                            break;
                        }
                        let shared = Arc::new(payload);
                        let mut ctrl_err: Option<String> = None;
                        for peer_id in peer_ids {
                            if let Err(err) = send_to_mesh_peer(
                                peer_id,
                                Arc::clone(&shared),
                                &mut peers,
                                &pending_accepts,
                                &stdout_tx,
                            ) {
                                ctrl_err = Some(err);
                                break;
                            }
                        }
                        if let Some(err) = ctrl_err {
                            final_result = Err(err);
                            break;
                        }
                    }
                    Some(Ok(_)) => {
                        final_result = Err("unexpected ipc frame in mesh mode".to_string());
                        break;
                    }
                }
            }
        }
    }

    accept_task.abort();
    for (_, slot) in peers.drain() {
        slot.shutdown(&pending_accepts);
    }
    stdout_task.abort();
    let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
    final_result
}

fn send_to_mesh_peer(
    peer_id: u16,
    payload: Arc<Vec<u8>>,
    peers: &mut HashMap<u16, PeerSlot>,
    pending_accepts: &Mutex<HashMap<EndpointId, PendingAcceptEntry>>,
    stdout_tx: &mpsc::Sender<MeshStdoutMsg>,
) -> Result<(), String> {
    let failed_reason = match peers.get(&peer_id) {
        Some(PeerSlot::Connected { out_tx, .. }) => match out_tx.try_send(payload) {
            Ok(()) => None,
            Err(mpsc::error::TrySendError::Full(_)) => Some("peer_outbound_queue_full"),
            Err(mpsc::error::TrySendError::Closed(_)) => Some("peer_stream_closed"),
        },
        _ => None,
    };
    if let Some(reason) = failed_reason {
        if let Some(slot) = peers.remove(&peer_id) {
            slot.shutdown(pending_accepts);
        }
        try_send_ctrl(
            stdout_tx,
            OutboundControl::PeerDisconnected {
                peer_id,
                reason: reason.to_string(),
            },
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn establish_mesh_peer(
    endpoint: &Endpoint,
    role: Role,
    peer_id: u16,
    expected_peer_id: EndpointId,
    peer_addr: EndpointAddr,
    alpn: &[u8],
    auth_token: &[u8; AUTH_TOKEN_BYTES],
    timeout: Duration,
    pending_accepts: &Arc<Mutex<HashMap<EndpointId, PendingAcceptEntry>>>,
) -> Result<(Connection, SendStream, RecvStream), String> {
    let deadline = Instant::now() + timeout;
    let (init_probe, resp_probe) = derive_mesh_liveness_proofs(auth_token);

    match role {
        Role::Initiator => {
            let conn = loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("p2p connect timed out".to_string());
                }
                match tokio::time::timeout(remaining, endpoint.connect(peer_addr.clone(), alpn))
                    .await
                {
                    Ok(Ok(conn)) => {
                        if conn.remote_id() != expected_peer_id {
                            conn.close(1u32.into(), b"endpoint_id_mismatch");
                            return Err("peer endpoint_id mismatch".to_string());
                        }
                        if conn.alpn() != alpn {
                            conn.close(1u32.into(), b"alpn_mismatch");
                            return Err("peer alpn mismatch".to_string());
                        }
                        break conn;
                    }
                    Ok(Err(err)) => {
                        let rem_after = deadline.saturating_duration_since(Instant::now());
                        if rem_after <= Duration::from_millis(120) {
                            return Err(format!("p2p connect failed: {err}"));
                        }
                        tokio::time::sleep(Duration::from_millis(120)).await;
                    }
                    Err(_) => return Err("p2p connect timed out".to_string()),
                }
            };

            let remaining = deadline.saturating_duration_since(Instant::now());
            let (mut send, mut recv) = tokio::time::timeout(remaining, conn.open_bi())
                .await
                .map_err(|_| "p2p stream open timed out".to_string())?
                .map_err(|e| format!("p2p open_bi failed: {e}"))?;

            tokio::time::timeout(
                deadline.saturating_duration_since(Instant::now()),
                async {
                    send.write_all(&init_probe)
                        .await
                        .map_err(|e| format!("liveness write failed: {e}"))?;
                    let mut ack = [0u8; MESH_LIVENESS_BYTES];
                    recv.read_exact(&mut ack)
                        .await
                        .map_err(|e| format!("liveness read failed: {e}"))?;
                    if !constant_time_eq(&ack, &resp_probe) {
                        return Err("peer auth_token mismatch".to_string());
                    }
                    Ok::<(), String>(())
                },
            )
            .await
            .map_err(|_| "p2p liveness timed out".to_string())??;

            Ok((conn, send, recv))
        }
        Role::Responder => {
            let (conn_tx, conn_rx) = oneshot::channel::<Connection>();
            {
                let mut guard = pending_accepts
                    .lock()
                    .map_err(|_| "pending_accepts lock poisoned".to_string())?;
                if guard.contains_key(&expected_peer_id) {
                    return Err("duplicate pending endpoint_id".to_string());
                }
                guard.insert(expected_peer_id, PendingAcceptEntry { peer_id, conn_tx });
            }

            let punch_ep = endpoint.clone();
            let punch_addr = peer_addr.clone();
            let punch_handle = tokio::spawn(async move {
                let _ = punch_ep.connect(punch_addr, PUNCH_ALPN).await;
            });

            let result = async {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let conn = tokio::time::timeout(remaining, conn_rx)
                    .await
                    .map_err(|_| "p2p accept timed out".to_string())?
                    .map_err(|_| "accept loop closed".to_string())?;

                let remaining = deadline.saturating_duration_since(Instant::now());
                let (mut send, mut recv) = tokio::time::timeout(remaining, conn.accept_bi())
                    .await
                    .map_err(|_| "p2p accept_bi timed out".to_string())?
                    .map_err(|e| format!("p2p accept_bi failed: {e}"))?;

                tokio::time::timeout(
                    deadline.saturating_duration_since(Instant::now()),
                    async {
                        let mut probe = [0u8; MESH_LIVENESS_BYTES];
                        recv.read_exact(&mut probe)
                            .await
                            .map_err(|e| format!("liveness read failed: {e}"))?;
                        if !constant_time_eq(&probe, &init_probe) {
                            return Err("peer auth_token mismatch".to_string());
                        }
                        send.write_all(&resp_probe)
                            .await
                            .map_err(|e| format!("liveness write failed: {e}"))?;
                        Ok::<(), String>(())
                    },
                )
                .await
                .map_err(|_| "p2p liveness timed out".to_string())??;

                Ok((conn, send, recv))
            }
            .await;

            punch_handle.abort();
            if result.is_err() {
                if let Ok(mut guard) = pending_accepts.lock() {
                    if guard.get(&expected_peer_id).map(|e| e.peer_id) == Some(peer_id) {
                        guard.remove(&expected_peer_id);
                    }
                }
            }
            result
        }
    }
}
