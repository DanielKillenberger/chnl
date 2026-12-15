use crate::ipc::{
    read_ipc_frame, write_ipc_control, write_ipc_data, InboundControl, IpcFrame, OutboundControl,
    Role, MAX_FRAME_BYTES,
};
use crate::stun::probe_reflexive_addr;
use iroh::endpoint::{presets, QuicTransportConfig, RecvStream, SendStream};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, TransportAddr};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch};

pub const MAX_QUEUED_IPC_BYTES: usize = 32 * 1024 * 1024;
const IPC_FRAME_OVERHEAD_BYTES: usize = 64;
const EOF_DRAIN_GRACE: Duration = Duration::from_millis(100);
const CLOSE_DRAIN_GRACE: Duration = Duration::from_millis(150);
pub(crate) const LIVENESS_MAGIC: &[u8; 8] = b"CHNLP2P1";
pub(crate) const PUNCH_ALPN: &[u8] = b"chnl-p2p-punch";
pub(crate) const STUN_TIMEOUT: Duration = Duration::from_millis(600);
pub(crate) const MAX_CANDIDATE_ADDRS: usize = 16;
pub(crate) const MIN_TIMEOUT_MS: u64 = 200;
pub(crate) const MAX_TIMEOUT_MS: u64 = 30_000;
pub(crate) const SHUTDOWN_IO_TIMEOUT: Duration = Duration::from_millis(150);

#[derive(Clone, Debug)]
pub(crate) enum CancelReason {
    StdinEof,
    Error(String),
}

fn frame_queue_cost(frame: &IpcFrame) -> usize {
    match frame {
        IpcFrame::Control(InboundControl::Close) => 0,
        IpcFrame::Control(_) => IPC_FRAME_OVERHEAD_BYTES,
        IpcFrame::Data(bytes) => bytes.len() + IPC_FRAME_OVERHEAD_BYTES,
        IpcFrame::PeerData { payload, .. } => payload.len() + IPC_FRAME_OVERHEAD_BYTES,
        IpcFrame::BroadcastData { payload, .. } => payload.len() + IPC_FRAME_OVERHEAD_BYTES,
    }
}

pub(crate) async fn wait_cancel(cancel_rx: &mut watch::Receiver<Option<CancelReason>>) -> CancelReason {
    if let Some(reason) = cancel_rx.borrow().clone() {
        return reason;
    }
    let _ = cancel_rx.wait_for(|v| v.is_some()).await;
    cancel_rx
        .borrow()
        .clone()
        .unwrap_or(CancelReason::StdinEof)
}

pub(crate) async fn recv_ipc(
    ipc_rx: &mut mpsc::UnboundedReceiver<Result<IpcFrame, String>>,
    queued_bytes: &AtomicUsize,
) -> Option<Result<IpcFrame, String>> {
    let item = ipc_rx.recv().await?;
    if let Ok(ref frame) = item {
        let cost = frame_queue_cost(frame);
        if cost > 0 {
            queued_bytes.fetch_sub(cost, Ordering::AcqRel);
        }
    }
    Some(item)
}

pub(crate) async fn write_ctrl_or_cancel<W: AsyncWrite + Unpin>(
    writer: &mut W,
    cancel_rx: &mut watch::Receiver<Option<CancelReason>>,
    msg: OutboundControl,
) -> Result<bool, String> {
    tokio::select! {
        biased;
        reason = wait_cancel(cancel_rx) => match reason {
            CancelReason::StdinEof => Ok(false),
            CancelReason::Error(err) => Err(err),
        },
        res = write_ipc_control(writer, &msg) => res.map(|()| true),
    }
}

/// Runs a full `chnl-p2p` helper session over generic async IPC streams.
/// Returns `Ok(())` on clean close or stdin EOF, and `Err(msg)` on fatal transport/protocol error.
pub async fn run_session<R, W>(reader: R, writer: W) -> Result<(), String>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    run_session_with_queue_limit(reader, writer, MAX_QUEUED_IPC_BYTES).await
}

/// Runs a helper session with a configurable outbound IPC queue byte budget (used in tests).
pub async fn run_session_with_queue_limit<R, W>(
    mut reader: R,
    writer: W,
    max_queued_bytes: usize,
) -> Result<(), String>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (ipc_tx, mut ipc_rx) = mpsc::unbounded_channel::<Result<IpcFrame, String>>();
    let (cancel_tx, mut cancel_rx) = watch::channel::<Option<CancelReason>>(None);
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let reader_queued = Arc::clone(&queued_bytes);

    // Continuously drain stdin without blocking on a small slot cap so write-side EOF and `Close`
    // are always observable on Linux pipes, half-closed Unix sockets, macOS, and Windows pipes,
    // while strictly bounding memory via `max_queued_bytes`.
    let reader_task = tokio::spawn(async move {
        loop {
            match read_ipc_frame(&mut reader).await {
                Ok(Some(IpcFrame::Control(InboundControl::Close))) => {
                    let _ = ipc_tx.send(Ok(IpcFrame::Control(InboundControl::Close)));
                    drop(ipc_tx);
                    tokio::time::sleep(CLOSE_DRAIN_GRACE).await;
                    let _ = cancel_tx.send(Some(CancelReason::StdinEof));
                    return;
                }
                Ok(Some(frame)) => {
                    let cost = frame_queue_cost(&frame);
                    let prev = reader_queued.fetch_add(cost, Ordering::AcqRel);
                    if prev.saturating_add(cost) > max_queued_bytes {
                        reader_queued.fetch_sub(cost, Ordering::AcqRel);
                        drop(ipc_tx);
                        let _ = cancel_tx.send(Some(CancelReason::Error(format!(
                            "outbound IPC queue overflow (limit {max_queued_bytes} bytes)"
                        ))));
                        return;
                    }
                    if ipc_tx.send(Ok(frame)).is_err() {
                        reader_queued.fetch_sub(cost, Ordering::AcqRel);
                        return;
                    }
                }
                Ok(None) => {
                    let has_pending = reader_queued.load(Ordering::Acquire) > 0;
                    drop(ipc_tx);
                    if has_pending {
                        tokio::time::sleep(EOF_DRAIN_GRACE).await;
                    }
                    let _ = cancel_tx.send(Some(CancelReason::StdinEof));
                    return;
                }
                Err(err) => {
                    let _ = ipc_tx.send(Err(err.clone()));
                    drop(ipc_tx);
                    let _ = cancel_tx.send(Some(CancelReason::Error(err)));
                    return;
                }
            }
        }
    });

    let result = run_session_inner(&mut ipc_rx, &queued_bytes, &mut cancel_rx, writer).await;
    reader_task.abort();
    result
}

async fn run_session_inner<W>(
    ipc_rx: &mut mpsc::UnboundedReceiver<Result<IpcFrame, String>>,
    queued_bytes: &AtomicUsize,
    cancel_rx: &mut watch::Receiver<Option<CancelReason>>,
    mut writer: W,
) -> Result<(), String>
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    let init = match recv_ipc(ipc_rx, queued_bytes).await {
        None => return Ok(()),
        Some(Err(err)) => return Err(err),
        Some(Ok(IpcFrame::Control(InboundControl::InitMesh {
            alpn,
            stun,
            timeout_ms,
            max_peers,
        }))) => {
            return crate::mesh::run_mesh_session(
                alpn,
                stun,
                timeout_ms,
                max_peers,
                ipc_rx,
                queued_bytes,
                cancel_rx,
                writer,
            )
            .await;
        }
        Some(Ok(IpcFrame::Control(InboundControl::Init {
            role,
            alpn,
            stun,
            timeout_ms,
        }))) => (role, alpn, stun, timeout_ms),
        Some(Ok(IpcFrame::Control(InboundControl::Close))) => return Ok(()),
        Some(Ok(_)) => return Err("expected init control frame first".to_string()),
    };

    let (role, alpn_str, enable_stun, default_timeout_ms) = init;
    if alpn_str.is_empty() || alpn_str.len() > 255 {
        return Err("invalid ALPN length".to_string());
    }
    let alpn = alpn_str.into_bytes();

    // Best-effort RFC 5389 STUN discovery, interruptible on parent EOF or fatal reader error.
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
        endpoint.close().await;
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

    // Wait for the `connect` command from Node.js (or exit immediately on EOF / close).
    let (peer_id, peer_addrs, connect_timeout_ms) = match recv_ipc(ipc_rx, queued_bytes).await {
        None | Some(Ok(IpcFrame::Control(InboundControl::Close))) => {
            endpoint.close().await;
            return Ok(());
        }
        Some(Err(err)) => {
            endpoint.close().await;
            return Err(err);
        }
        Some(Ok(IpcFrame::Control(InboundControl::Connect {
            peer_endpoint_id,
            peer_addrs,
            timeout_ms,
        }))) => {
            let parsed_id = EndpointId::from_str(&peer_endpoint_id)
                .map_err(|e| format!("invalid peer_endpoint_id: {e}"))?;
            let mut parsed_addrs = Vec::new();
            for s in peer_addrs.iter().take(MAX_CANDIDATE_ADDRS) {
                if let Ok(sa) = s.parse::<SocketAddr>() {
                    if sa.port() > 0 && !sa.ip().is_unspecified() {
                        parsed_addrs.push(sa);
                    }
                }
            }
            if parsed_addrs.is_empty() {
                endpoint.close().await;
                return Err("peer_addrs contains no valid socket addresses".to_string());
            }
            let effective_ms = if timeout_ms > 0 {
                timeout_ms
            } else {
                default_timeout_ms
            };
            (
                parsed_id,
                parsed_addrs,
                effective_ms.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
            )
        }
        Some(Ok(_)) => {
            endpoint.close().await;
            return Err("expected connect control frame".to_string());
        }
    };

    let peer_endpoint_addr = EndpointAddr::from_parts(
        peer_id,
        peer_addrs.iter().copied().map(TransportAddr::Ip),
    );
    let timeout = Duration::from_millis(connect_timeout_ms);

    // Establish authenticated direct QUIC connection + bidirectional stream liveness while
    // concurrently watching cancel-safe `ipc_rx` & `cancel_rx` so parent EOF cancels dialing immediately.
    let established = tokio::select! {
        biased;
        reason = wait_cancel(cancel_rx) => {
            let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
            return match reason {
                CancelReason::StdinEof => Ok(()),
                CancelReason::Error(err) => Err(err),
            };
        }
        eof_or_ctrl = wait_for_stdin_cancel(ipc_rx, queued_bytes) => {
            endpoint.close().await;
            return eof_or_ctrl;
        }
        res = establish_quic(&endpoint, role, peer_id, peer_endpoint_addr, &alpn, timeout) => res,
    };

    let (conn, mut send_stream, recv_stream, remote_addr) = match established {
        Ok(tuple) => tuple,
        Err(err) => {
            let _ = tokio::time::timeout(
                SHUTDOWN_IO_TIMEOUT,
                write_ctrl_or_cancel(
                    &mut writer,
                    cancel_rx,
                    OutboundControl::Error {
                        message: err.clone(),
                    },
                ),
            )
            .await;
            let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
            return Err(err);
        }
    };

    match write_ctrl_or_cancel(&mut writer, cancel_rx, OutboundControl::Connected { remote_addr }).await {
        Ok(true) => {}
        Ok(false) => {
            conn.close(0u32.into(), b"eof");
            let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
            return Ok(());
        }
        Err(err) => {
            conn.close(0u32.into(), b"ipc_write_failed");
            let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
            return Err(err);
        }
    }

    // Dumb encrypted-frame relay loop: independent bidirectional tasks (stdin->QUIC and QUIC->stdout)
    // so blocked stdout never stalls stdin->QUIC and vice versa, with immediate EOF/overflow cancellation.
    let (relay_result, maybe_writer) =
        relay_loop(ipc_rx, queued_bytes, cancel_rx, writer, &mut send_stream, recv_stream).await;

    let _ = send_stream.finish();
    if matches!(relay_result, Ok(RelayExit::CleanClose)) {
        let _ = tokio::select! {
            biased;
            _ = wait_cancel(cancel_rx) => {}
            _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, send_stream.stopped()) => {}
        };
    }
    conn.close(0u32.into(), b"done");
    if matches!(relay_result, Ok(RelayExit::StdinEof) | Err(_)) {
        let _ = tokio::time::timeout(SHUTDOWN_IO_TIMEOUT, endpoint.close()).await;
    } else {
        endpoint.close().await;
    }

    match relay_result {
        Ok(RelayExit::CleanClose | RelayExit::StdinEof) => Ok(()),
        Ok(RelayExit::QuicClosed(reason)) => {
            if let Some(mut w) = maybe_writer {
                let _ = tokio::time::timeout(
                    SHUTDOWN_IO_TIMEOUT,
                    write_ctrl_or_cancel(&mut w, cancel_rx, OutboundControl::Closed { reason }),
                )
                .await;
            }
            Ok(())
        }
        Err(err) => {
            if let Some(mut w) = maybe_writer {
                let _ = tokio::time::timeout(
                    SHUTDOWN_IO_TIMEOUT,
                    write_ipc_control(
                        &mut w,
                        &OutboundControl::Error {
                            message: err.clone(),
                        },
                    ),
                )
                .await;
            }
            Err(err)
        }
    }
}

pub(crate) async fn bind_direct_endpoint(
    alpn: &[u8],
    stun_result: Option<(u16, SocketAddr)>,
) -> Result<Endpoint, String> {
    let transport_cfg = QuicTransportConfig::builder()
        .keep_alive_interval(Duration::from_secs(5))
        .build();

    let build_with_port = |port: Option<u16>, external: Option<SocketAddr>| {
        let mut builder = Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .clear_address_lookup()
            .alpns(vec![alpn.to_vec()])
            .transport_config(transport_cfg.clone());
        if let Some(p) = port {
            builder = builder.clear_ip_transports();
            if let Ok(b) = builder.bind_addr(SocketAddr::from(([0, 0, 0, 0], p))) {
                builder = b;
            } else {
                builder = Endpoint::builder(presets::Minimal)
                    .relay_mode(RelayMode::Disabled)
                    .clear_address_lookup()
                    .alpns(vec![alpn.to_vec()])
                    .transport_config(transport_cfg.clone());
            }
        }
        if let Some(ext) = external {
            builder = builder.external_addr(ext);
        }
        builder
    };

    if let Some((local_port, ext_addr)) = stun_result {
        if let Ok(ep) = build_with_port(Some(local_port), Some(ext_addr)).bind().await {
            return Ok(ep);
        }
    }

    build_with_port(None, None)
        .bind()
        .await
        .map_err(|e| format!("failed to bind iroh endpoint: {e}"))
}

pub(crate) fn collect_direct_addrs(endpoint: &Endpoint, reflexive: Option<SocketAddr>) -> Vec<SocketAddr> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    let mut push_unique = |sa: SocketAddr| {
        if out.len() >= MAX_CANDIDATE_ADDRS {
            return;
        }
        if sa.port() == 0 || sa.ip().is_unspecified() {
            return;
        }
        if seen.insert(sa) {
            out.push(sa);
        }
    };

    if let Some(ext) = reflexive {
        push_unique(ext);
    }

    for sa in endpoint.addr().ip_addrs() {
        push_unique(*sa);
    }

    for bound in endpoint.bound_sockets() {
        let port = bound.port();
        if port == 0 {
            continue;
        }
        match bound.ip() {
            IpAddr::V4(_) => push_unique(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)),
            IpAddr::V6(_) => push_unique(SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)),
        }
    }

    out
}

async fn wait_for_stdin_cancel(
    ipc_rx: &mut mpsc::UnboundedReceiver<Result<IpcFrame, String>>,
    queued_bytes: &AtomicUsize,
) -> Result<(), String> {
    loop {
        match recv_ipc(ipc_rx, queued_bytes).await {
            None | Some(Ok(IpcFrame::Control(InboundControl::Close))) => return Ok(()),
            Some(Err(err)) => return Err(err),
            Some(Ok(_)) => return Err("unexpected ipc frame before p2p connected".to_string()),
        }
    }
}

async fn establish_quic(
    endpoint: &Endpoint,
    role: Role,
    expected_peer_id: EndpointId,
    peer_addr: EndpointAddr,
    alpn: &[u8],
    timeout: Duration,
) -> Result<(iroh::endpoint::Connection, SendStream, RecvStream, Option<String>), String> {
    let deadline = Instant::now() + timeout;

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
                    send.write_all(LIVENESS_MAGIC)
                        .await
                        .map_err(|e| format!("liveness write failed: {e}"))?;
                    let mut ack = [0u8; 8];
                    recv.read_exact(&mut ack)
                        .await
                        .map_err(|e| format!("liveness read failed: {e}"))?;
                    if &ack != LIVENESS_MAGIC {
                        return Err("invalid liveness response".to_string());
                    }
                    Ok::<(), String>(())
                },
            )
            .await
            .map_err(|_| "p2p liveness timed out".to_string())??;

            Ok((conn, send, recv, None))
        }
        Role::Responder => {
            let punch_ep = endpoint.clone();
            let punch_addr = peer_addr.clone();
            let punch_handle = tokio::spawn(async move {
                let _ = punch_ep.connect(punch_addr, PUNCH_ALPN).await;
            });

            let result = async {
                let conn = loop {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return Err("p2p accept timed out".to_string());
                    }

                    let incoming = match tokio::time::timeout(remaining, endpoint.accept()).await {
                        Ok(Some(inc)) => inc,
                        Ok(None) => return Err("endpoint closed while accepting".to_string()),
                        Err(_) => return Err("p2p accept timed out".to_string()),
                    };

                    let rem_hs = deadline.saturating_duration_since(Instant::now());
                    let conn = match tokio::time::timeout(rem_hs, incoming).await {
                        Ok(Ok(c)) => c,
                        Ok(Err(_)) => continue,
                        Err(_) => return Err("p2p accept handshake timed out".to_string()),
                    };

                    if conn.remote_id() != expected_peer_id {
                        conn.close(1u32.into(), b"endpoint_id_mismatch");
                        continue;
                    }
                    if conn.alpn() != alpn {
                        conn.close(1u32.into(), b"alpn_mismatch");
                        continue;
                    }
                    break conn;
                };

                let remaining = deadline.saturating_duration_since(Instant::now());
                let (mut send, mut recv) = tokio::time::timeout(remaining, conn.accept_bi())
                    .await
                    .map_err(|_| "p2p accept_bi timed out".to_string())?
                    .map_err(|e| format!("p2p accept_bi failed: {e}"))?;

                tokio::time::timeout(
                    deadline.saturating_duration_since(Instant::now()),
                    async {
                        let mut probe = [0u8; 8];
                        recv.read_exact(&mut probe)
                            .await
                            .map_err(|e| format!("liveness read failed: {e}"))?;
                        if &probe != LIVENESS_MAGIC {
                            return Err("invalid liveness probe".to_string());
                        }
                        send.write_all(LIVENESS_MAGIC)
                            .await
                            .map_err(|e| format!("liveness write failed: {e}"))?;
                        Ok::<(), String>(())
                    },
                )
                .await
                .map_err(|_| "p2p liveness timed out".to_string())??;

                Ok((conn, send, recv, None))
            }
            .await;

            punch_handle.abort();
            result
        }
    }
}

enum RelayExit {
    CleanClose,
    StdinEof,
    QuicClosed(String),
}

pub(crate) async fn read_quic_frame(recv: &mut RecvStream) -> Result<Option<Vec<u8>>, String> {
    let mut len_buf = [0u8; 4];
    match recv.read_exact(&mut len_buf).await {
        Ok(()) => {}
        Err(iroh::endpoint::ReadExactError::FinishedEarly(0)) => return Ok(None),
        Err(e) => return Err(format!("quic read length failed: {e}")),
    }

    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(format!("frame_too_large: {len} bytes (max {MAX_FRAME_BYTES})"));
    }

    let mut payload = vec![0u8; len];
    recv.read_exact(&mut payload)
        .await
        .map_err(|e| format!("quic read payload failed: {e}"))?;
    Ok(Some(payload))
}

pub(crate) async fn write_quic_frame(send: &mut SendStream, payload: &[u8]) -> Result<(), String> {
    if payload.is_empty() || payload.len() > MAX_FRAME_BYTES {
        return Err(format!("frame_too_large: {} bytes", payload.len()));
    }
    let len = u32::try_from(payload.len()).map_err(|_| "frame length overflow".to_string())?;
    send.write_all(&len.to_be_bytes())
        .await
        .map_err(|e| format!("quic write length failed: {e}"))?;
    send.write_all(payload)
        .await
        .map_err(|e| format!("quic write payload failed: {e}"))?;
    Ok(())
}

async fn relay_loop<W>(
    ipc_rx: &mut mpsc::UnboundedReceiver<Result<IpcFrame, String>>,
    queued_bytes: &AtomicUsize,
    cancel_rx: &mut watch::Receiver<Option<CancelReason>>,
    mut writer: W,
    send_stream: &mut SendStream,
    mut recv_stream: RecvStream,
) -> (Result<RelayExit, String>, Option<W>)
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    // Run QUIC -> stdout in its own task so blocked stdout never stalls stdin -> QUIC,
    // while still cancelling immediately on `cancel_rx`.
    let mut quic_cancel_rx = cancel_rx.clone();
    let mut quic_to_stdout = tokio::spawn(async move {
        loop {
            let frame_res = tokio::select! {
                biased;
                reason = wait_cancel(&mut quic_cancel_rx) => {
                    let res = match reason {
                        CancelReason::StdinEof => Ok(RelayExit::StdinEof),
                        CancelReason::Error(err) => Err(err),
                    };
                    return (res, writer);
                }
                r = read_quic_frame(&mut recv_stream) => r,
            };
            match frame_res {
                Ok(Some(bytes)) => {
                    let write_res = tokio::select! {
                        biased;
                        reason = wait_cancel(&mut quic_cancel_rx) => Err(reason),
                        r = write_ipc_data(&mut writer, &bytes) => Ok(r),
                    };
                    match write_res {
                        Err(CancelReason::StdinEof) => return (Ok(RelayExit::StdinEof), writer),
                        Err(CancelReason::Error(err)) => return (Err(err), writer),
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => return (Err(err), writer),
                    }
                }
                Ok(None) => return (Ok(RelayExit::QuicClosed("peer_closed".to_string())), writer),
                Err(err) => {
                    if err.starts_with("frame_too_large") {
                        return (Err(err), writer);
                    }
                    return (Ok(RelayExit::QuicClosed(err)), writer);
                }
            }
        }
    });

    // Run stdin -> QUIC concurrently while watching `quic_to_stdout` and `cancel_rx`.
    loop {
        tokio::select! {
            biased;
            reason = wait_cancel(cancel_rx) => {
                quic_to_stdout.abort();
                return match reason {
                    CancelReason::StdinEof => (Ok(RelayExit::StdinEof), None),
                    CancelReason::Error(err) => (Err(err), None),
                };
            }
            q_done = &mut quic_to_stdout => {
                return match q_done {
                    Ok((res, w)) => (res, Some(w)),
                    Err(_) => (Ok(RelayExit::QuicClosed("quic_reader_aborted".to_string())), None),
                };
            }
            ipc_res = recv_ipc(ipc_rx, queued_bytes) => {
                match ipc_res {
                    None => {
                        quic_to_stdout.abort();
                        return (Ok(RelayExit::StdinEof), None);
                    }
                    Some(Ok(IpcFrame::Control(InboundControl::Close))) => {
                        quic_to_stdout.abort();
                        return (Ok(RelayExit::CleanClose), None);
                    }
                    Some(Ok(IpcFrame::Data(bytes))) => {
                        let mut write_cancel = cancel_rx.clone();
                        let write_res = tokio::select! {
                            biased;
                            reason = wait_cancel(&mut write_cancel) => Err(reason),
                            q_done = &mut quic_to_stdout => {
                                return match q_done {
                                    Ok((res, w)) => (res, Some(w)),
                                    Err(_) => (Ok(RelayExit::QuicClosed("quic_reader_aborted".to_string())), None),
                                };
                            }
                            r = write_quic_frame(send_stream, &bytes) => Ok(r),
                        };
                        match write_res {
                            Err(CancelReason::StdinEof) => {
                                quic_to_stdout.abort();
                                return (Ok(RelayExit::StdinEof), None);
                            }
                            Err(CancelReason::Error(err)) => {
                                quic_to_stdout.abort();
                                return (Err(err), None);
                            }
                            Ok(Ok(())) => {}
                            Ok(Err(err)) => {
                                quic_to_stdout.abort();
                                return (Ok(RelayExit::QuicClosed(err)), None);
                            }
                        }
                    }
                    Some(Ok(IpcFrame::Control(_) | IpcFrame::PeerData { .. } | IpcFrame::BroadcastData { .. })) => {
                        quic_to_stdout.abort();
                        return (Err("unexpected frame during active 1:1 p2p stream".to_string()), None);
                    }
                    Some(Err(err)) => {
                        quic_to_stdout.abort();
                        return (Err(err), None);
                    }
                }
            }
        }
    }
}
