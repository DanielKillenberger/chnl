use chnl_p2p::{
    run_session, run_session_with_queue_limit, OutboundControl, MAX_FRAME_BYTES,
    TAG_BROADCAST_DATA, TAG_CONTROL, TAG_DATA, TAG_PEER_DATA,
};
use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, TransportAddr};
use serde_json::json;
use std::net::SocketAddr;
use std::process::Stdio;
use std::str::FromStr;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::Command;

async fn send_ctrl<W: AsyncWrite + Unpin>(w: &mut W, value: serde_json::Value) {
    let bytes = serde_json::to_vec(&value).unwrap();
    let total_len = (1 + bytes.len()) as u32;
    w.write_all(&total_len.to_be_bytes()).await.unwrap();
    w.write_all(&[TAG_CONTROL]).await.unwrap();
    w.write_all(&bytes).await.unwrap();
    w.flush().await.unwrap();
}

async fn send_data<W: AsyncWrite + Unpin>(w: &mut W, data: &[u8]) {
    try_send_data(w, data).await.unwrap();
}

async fn try_send_data<W: AsyncWrite + Unpin>(
    w: &mut W,
    data: &[u8],
) -> Result<(), std::io::Error> {
    let total_len = (1 + data.len()) as u32;
    w.write_all(&total_len.to_be_bytes()).await?;
    w.write_all(&[TAG_DATA]).await?;
    w.write_all(data).await?;
    w.flush().await?;
    Ok(())
}

async fn recv_raw<R: AsyncRead + Unpin>(r: &mut R) -> (u8, Vec<u8>) {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await.unwrap();
    let total_len = u32::from_be_bytes(len_buf) as usize;
    let mut tag = [0u8; 1];
    r.read_exact(&mut tag).await.unwrap();
    let mut payload = vec![0u8; total_len - 1];
    r.read_exact(&mut payload).await.unwrap();
    (tag[0], payload)
}

async fn recv_ctrl<R: AsyncRead + Unpin>(r: &mut R) -> OutboundControl {
    let (tag, payload) = recv_raw(r).await;
    assert_eq!(tag, TAG_CONTROL);
    serde_json::from_slice(&payload).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_endpoints_exchange_frames_directly_with_relay_disabled() {
    let alpn = "chnl-p2p-v1/test-session-alpn-0123456789abcdef";

    let (init_in_r, mut init_in_w) = tokio::io::duplex(2 * 1024 * 1024);
    let (mut init_out_r, init_out_w) = tokio::io::duplex(2 * 1024 * 1024);

    let (resp_in_r, mut resp_in_w) = tokio::io::duplex(2 * 1024 * 1024);
    let (mut resp_out_r, resp_out_w) = tokio::io::duplex(2 * 1024 * 1024);

    let init_task = tokio::spawn(run_session(init_in_r, init_out_w));
    let resp_task = tokio::spawn(run_session(resp_in_r, resp_out_w));

    send_ctrl(
        &mut init_in_w,
        json!({ "type": "init", "role": "initiator", "alpn": alpn, "stun": false, "timeout_ms": 4000 }),
    )
    .await;
    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "init", "role": "responder", "alpn": alpn, "stun": false, "timeout_ms": 4000 }),
    )
    .await;

    let (init_id, init_addrs) = match recv_ctrl(&mut init_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("expected Ready from initiator, got {other:?}"),
    };
    let (resp_id, resp_addrs) = match recv_ctrl(&mut resp_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("expected Ready from responder, got {other:?}"),
    };

    assert!(!init_addrs.is_empty());
    assert!(!resp_addrs.is_empty());

    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "connect", "peer_endpoint_id": init_id, "peer_addrs": init_addrs, "timeout_ms": 4000 }),
    )
    .await;
    send_ctrl(
        &mut init_in_w,
        json!({ "type": "connect", "peer_endpoint_id": resp_id, "peer_addrs": resp_addrs, "timeout_ms": 4000 }),
    )
    .await;

    assert!(matches!(
        recv_ctrl(&mut init_out_r).await,
        OutboundControl::Connected { .. }
    ));
    assert!(matches!(
        recv_ctrl(&mut resp_out_r).await,
        OutboundControl::Connected { .. }
    ));

    // Bidirectional small & large (~800 KiB) opaque encrypted-frame exchange
    let msg1 = b"\x10\x00\x00\x00\x00\x00\x00\x00\x01opaque-ciphertext-1";
    let msg2 = vec![0xABu8; 800 * 1024];

    send_data(&mut init_in_w, msg1).await;
    let (tag, got1) = recv_raw(&mut resp_out_r).await;
    assert_eq!(tag, TAG_DATA);
    assert_eq!(got1, msg1);

    send_data(&mut resp_in_w, &msg2).await;
    let (tag, got2) = recv_raw(&mut init_out_r).await;
    assert_eq!(tag, TAG_DATA);
    assert_eq!(got2, msg2);

    // Clean shutdown
    send_ctrl(&mut init_in_w, json!({ "type": "close" })).await;
    drop(init_in_w);
    drop(resp_in_w);

    assert!(init_task.await.unwrap().is_ok());
    assert!(resp_task.await.unwrap().is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rejects_alpn_mismatch() {
    let (init_in_r, mut init_in_w) = tokio::io::duplex(64 * 1024);
    let (mut init_out_r, init_out_w) = tokio::io::duplex(64 * 1024);
    let (resp_in_r, mut resp_in_w) = tokio::io::duplex(64 * 1024);
    let (mut resp_out_r, resp_out_w) = tokio::io::duplex(64 * 1024);

    let init_task = tokio::spawn(run_session(init_in_r, init_out_w));
    let resp_task = tokio::spawn(run_session(resp_in_r, resp_out_w));

    send_ctrl(
        &mut init_in_w,
        json!({ "type": "init", "role": "initiator", "alpn": "chnl-p2p-v1/alpn-A", "stun": false, "timeout_ms": 800 }),
    )
    .await;
    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "init", "role": "responder", "alpn": "chnl-p2p-v1/alpn-B", "stun": false, "timeout_ms": 800 }),
    )
    .await;

    let (init_id, init_addrs) = match recv_ctrl(&mut init_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected: {other:?}"),
    };
    let (resp_id, resp_addrs) = match recv_ctrl(&mut resp_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected: {other:?}"),
    };

    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "connect", "peer_endpoint_id": init_id, "peer_addrs": init_addrs, "timeout_ms": 800 }),
    )
    .await;
    send_ctrl(
        &mut init_in_w,
        json!({ "type": "connect", "peer_endpoint_id": resp_id, "peer_addrs": resp_addrs, "timeout_ms": 800 }),
    )
    .await;

    assert!(matches!(
        recv_ctrl(&mut init_out_r).await,
        OutboundControl::Error { .. }
    ));
    assert!(matches!(
        recv_ctrl(&mut resp_out_r).await,
        OutboundControl::Error { .. }
    ));
    assert!(init_task.await.unwrap().is_err());
    assert!(resp_task.await.unwrap().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rejects_endpoint_id_mismatch() {
    let alpn = "chnl-p2p-v1/shared-alpn-id-mismatch";

    let (init_in_r, mut init_in_w) = tokio::io::duplex(64 * 1024);
    let (mut init_out_r, init_out_w) = tokio::io::duplex(64 * 1024);
    let (resp_in_r, mut resp_in_w) = tokio::io::duplex(64 * 1024);
    let (mut resp_out_r, resp_out_w) = tokio::io::duplex(64 * 1024);

    let init_task = tokio::spawn(run_session(init_in_r, init_out_w));
    let resp_task = tokio::spawn(run_session(resp_in_r, resp_out_w));

    send_ctrl(
        &mut init_in_w,
        json!({ "type": "init", "role": "initiator", "alpn": alpn, "stun": false, "timeout_ms": 800 }),
    )
    .await;
    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "init", "role": "responder", "alpn": alpn, "stun": false, "timeout_ms": 800 }),
    )
    .await;

    let (_init_id, init_addrs) = match recv_ctrl(&mut init_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected: {other:?}"),
    };
    let (resp_id, resp_addrs) = match recv_ctrl(&mut resp_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected: {other:?}"),
    };

    // Responder expects a DIFFERENT EndpointId (a fresh deterministic key) than the actual initiator!
    let wrong_id = iroh::SecretKey::from_bytes(&[42u8; 32]).public().to_string();
    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "connect", "peer_endpoint_id": wrong_id, "peer_addrs": init_addrs, "timeout_ms": 800 }),
    )
    .await;
    send_ctrl(
        &mut init_in_w,
        json!({ "type": "connect", "peer_endpoint_id": resp_id, "peer_addrs": resp_addrs, "timeout_ms": 800 }),
    )
    .await;

    assert!(matches!(
        recv_ctrl(&mut resp_out_r).await,
        OutboundControl::Error { .. }
    ));
    assert!(resp_task.await.unwrap().is_err());
    drop(init_in_w);
    let _ = init_task.await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rejects_oversized_quic_frame_above_1_mib() {
    let alpn = "chnl-p2p-v1/oversized-frame-test";

    let (resp_in_r, mut resp_in_w) = tokio::io::duplex(64 * 1024);
    let (mut resp_out_r, resp_out_w) = tokio::io::duplex(64 * 1024);
    let resp_task = tokio::spawn(run_session(resp_in_r, resp_out_w));

    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "init", "role": "responder", "alpn": alpn, "stun": false, "timeout_ms": 4000 }),
    )
    .await;

    let (resp_id, resp_addrs) = match recv_ctrl(&mut resp_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected: {other:?}"),
    };

    // Build a raw rogue iroh initiator endpoint that completes liveness, then sends a >1 MiB length header
    let rogue = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .clear_address_lookup()
        .bind()
        .await
        .unwrap();

    let rogue_addrs: Vec<String> = rogue
        .bound_sockets()
        .into_iter()
        .map(|s| format!("127.0.0.1:{}", s.port()))
        .collect();

    send_ctrl(
        &mut resp_in_w,
        json!({
            "type": "connect",
            "peer_endpoint_id": rogue.id().to_string(),
            "peer_addrs": rogue_addrs,
            "timeout_ms": 4000
        }),
    )
    .await;

    let target_addrs: Vec<TransportAddr> = resp_addrs
        .iter()
        .filter_map(|s| s.parse::<SocketAddr>().ok().map(TransportAddr::Ip))
        .collect();
    let target = EndpointAddr::from_parts(EndpointId::from_str(&resp_id).unwrap(), target_addrs);
    let conn = rogue.connect(target, alpn.as_bytes()).await.unwrap();
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"CHNLP2P1").await.unwrap();
    let mut ack = [0u8; 8];
    recv.read_exact(&mut ack).await.unwrap();
    assert_eq!(&ack, b"CHNLP2P1");

    assert!(matches!(
        recv_ctrl(&mut resp_out_r).await,
        OutboundControl::Connected { .. }
    ));

    // Send oversized length prefix (MAX_FRAME_BYTES + 1) -> responder MUST reject before allocating!
    let bad_len = (MAX_FRAME_BYTES + 1) as u32;
    send.write_all(&bad_len.to_be_bytes()).await.unwrap();

    match recv_ctrl(&mut resp_out_r).await {
        OutboundControl::Error { message } => {
            assert!(
                message.contains("frame_too_large"),
                "expected frame_too_large error, got: {message}"
            );
        }
        other => panic!("expected Error frame, got {other:?}"),
    }

    assert!(resp_task.await.unwrap().is_err());
    rogue.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn subprocess_exits_cleanly_on_stdin_eof() {
    let bin = env!("CARGO_BIN_EXE_chnl-p2p");
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn chnl-p2p binary");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();

    send_ctrl(
        &mut stdin,
        json!({ "type": "init", "role": "responder", "alpn": "chnl-p2p-v1/eof-test", "stun": false, "timeout_ms": 4000 }),
    )
    .await;

    assert!(matches!(
        recv_ctrl(&mut stdout).await,
        OutboundControl::Ready { .. }
    ));

    // Drop stdin (EOF) -> process MUST exit cleanly within 2 seconds with code 0 (zero zombies).
    drop(stdin);

    let status = tokio::time::timeout(Duration::from_secs(2), child.wait())
        .await
        .expect("chnl-p2p did not exit promptly on stdin EOF")
        .expect("wait failed");
    assert!(status.success(), "expected exit code 0, got {status}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn subprocess_exits_promptly_on_stdin_eof_even_under_stdout_and_quic_backpressure() {
    let bin = env!("CARGO_BIN_EXE_chnl-p2p");
    let alpn = "chnl-p2p-v1/backpressure-eof-test";

    let mut init_child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn initiator");

    // On Unix, connect responder stdin through a UnixStream pair so we can send write-side-only
    // EOF (`shutdown(Shutdown::Write)`) while keeping the socket open — matching Node.js
    // `child.stdin.end()` where `POLLHUP` does not fire until full close.
    #[cfg(unix)]
    let (mut resp_child, mut resp_in, _keep_socket_open) = {
        use std::os::fd::OwnedFd;
        use std::os::unix::net::UnixStream as StdUnixStream;
        let (parent_std, child_std) = StdUnixStream::pair().expect("unix socketpair");
        parent_std.set_nonblocking(true).expect("set_nonblocking");
        let child = Command::new(bin)
            .stdin(Stdio::from(OwnedFd::from(child_std)))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn responder");
        let async_sock = tokio::net::UnixStream::from_std(parent_std).expect("tokio UnixStream");
        let (read_half, write_half) = async_sock.into_split();
        (child, write_half, read_half)
    };
    #[cfg(not(unix))]
    let (mut resp_child, mut resp_in, _keep_socket_open) = {
        let mut child = Command::new(bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn responder");
        let stdin = child.stdin.take().unwrap();
        (child, stdin, ())
    };

    let mut init_in = init_child.stdin.take().unwrap();
    let mut init_out = init_child.stdout.take().unwrap();
    let mut resp_out = resp_child.stdout.take().unwrap();

    send_ctrl(
        &mut init_in,
        json!({ "type": "init", "role": "initiator", "alpn": alpn, "stun": false, "timeout_ms": 4000 }),
    )
    .await;
    send_ctrl(
        &mut resp_in,
        json!({ "type": "init", "role": "responder", "alpn": alpn, "stun": false, "timeout_ms": 4000 }),
    )
    .await;

    let (init_id, init_addrs) = match recv_ctrl(&mut init_out).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected init: {other:?}"),
    };
    let (resp_id, resp_addrs) = match recv_ctrl(&mut resp_out).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected resp: {other:?}"),
    };

    send_ctrl(
        &mut resp_in,
        json!({ "type": "connect", "peer_endpoint_id": init_id, "peer_addrs": init_addrs, "timeout_ms": 4000 }),
    )
    .await;
    send_ctrl(
        &mut init_in,
        json!({ "type": "connect", "peer_endpoint_id": resp_id, "peer_addrs": resp_addrs, "timeout_ms": 4000 }),
    )
    .await;

    assert!(matches!(
        recv_ctrl(&mut init_out).await,
        OutboundControl::Connected { .. }
    ));
    assert!(matches!(
        recv_ctrl(&mut resp_out).await,
        OutboundControl::Connected { .. }
    ));

    // Deliberately stop reading BOTH `resp_out` and `init_out` so stdout AND QUIC flow control
    // fill up in both directions, then pump large frames + 200 small frames into `resp_in`.
    let big = vec![0xCDu8; 800_000];
    for _ in 0..8 {
        if tokio::time::timeout(Duration::from_millis(100), send_data(&mut init_in, &big))
            .await
            .is_err()
        {
            break;
        }
    }
    for _ in 0..4 {
        if tokio::time::timeout(Duration::from_millis(100), send_data(&mut resp_in, &big))
            .await
            .is_err()
        {
            break;
        }
    }
    let small = b"small-frame-queued-while-quic-and-stdout-blocked";
    for _ in 0..200 {
        if tokio::time::timeout(Duration::from_millis(100), send_data(&mut resp_in, small))
            .await
            .is_err()
        {
            break;
        }
    }

    // Send write-side-only stdin EOF on responder while initiator stays connected and `_keep_socket_open`
    // stays alive -> responder MUST still observe EOF and exit 0 promptly!
    let _ = resp_in.shutdown().await;
    drop(resp_in);

    let resp_status = tokio::time::timeout(Duration::from_secs(2), resp_child.wait())
        .await
        .expect("backpressured responder did not exit promptly on write-side stdin EOF")
        .expect("wait resp failed");
    assert!(resp_status.success(), "expected responder exit 0, got {resp_status}");

    // Now drop initiator stdin as well -> clean exit
    drop(init_in);
    let init_status = tokio::time::timeout(Duration::from_secs(2), init_child.wait())
        .await
        .expect("backpressured initiator did not exit promptly on stdin EOF")
        .expect("wait init failed");
    assert!(init_status.success(), "expected initiator exit 0, got {init_status}");
    drop(init_out);
    drop(resp_out);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saturated_outbound_queue_exceeding_cap_exits_promptly_while_peer_stays_connected() {
    let alpn = "chnl-p2p-v1/queue-cap-overflow";
    let (mut init_in_w, init_in_r) = tokio::io::duplex(256 * 1024);
    let (init_out_w, mut init_out_r) = tokio::io::duplex(4 * 1024);
    let (mut resp_in_w, resp_in_r) = tokio::io::duplex(256 * 1024);
    let (resp_out_w, mut resp_out_r) = tokio::io::duplex(4 * 1024);

    // Give responder a tight 512 KiB outbound IPC queue cap so we deterministically exceed it
    // once initiator's unread stdout (4 KiB) stalls QUIC stream flow control.
    let init_task = tokio::spawn(run_session(init_in_r, init_out_w));
    let resp_task = tokio::spawn(run_session_with_queue_limit(resp_in_r, resp_out_w, 512 * 1024));

    send_ctrl(
        &mut init_in_w,
        json!({ "type": "init", "role": "initiator", "alpn": alpn, "stun": false, "timeout_ms": 4000 }),
    )
    .await;
    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "init", "role": "responder", "alpn": alpn, "stun": false, "timeout_ms": 4000 }),
    )
    .await;

    let (init_id, init_addrs) = match recv_ctrl(&mut init_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected init: {other:?}"),
    };
    let (resp_id, resp_addrs) = match recv_ctrl(&mut resp_out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("unexpected resp: {other:?}"),
    };

    send_ctrl(
        &mut resp_in_w,
        json!({ "type": "connect", "peer_endpoint_id": init_id, "peer_addrs": init_addrs, "timeout_ms": 4000 }),
    )
    .await;
    send_ctrl(
        &mut init_in_w,
        json!({ "type": "connect", "peer_endpoint_id": resp_id, "peer_addrs": resp_addrs, "timeout_ms": 4000 }),
    )
    .await;

    assert!(matches!(
        recv_ctrl(&mut init_out_r).await,
        OutboundControl::Connected { .. }
    ));
    assert!(matches!(
        recv_ctrl(&mut resp_out_r).await,
        OutboundControl::Connected { .. }
    ));

    // Stop reading `init_out_r` so QUIC receive window on initiator fills up, then pump frames
    // from responder exceeding both QUIC flow control and its 512 KiB outbound IPC queue cap.
    let chunk = vec![0x5Au8; 256 * 1024];
    for _ in 0..64 {
        match tokio::time::timeout(Duration::from_millis(50), try_send_data(&mut resp_in_w, &chunk))
            .await
        {
            Ok(Ok(())) => {}
            Ok(Err(_)) | Err(_) => break,
        }
    }
    let _ = resp_in_w.shutdown().await;
    drop(resp_in_w);

    // Responder MUST fail fast with outbound IPC queue overflow while initiator stays connected.
    let resp_res = tokio::time::timeout(Duration::from_secs(2), resp_task)
        .await
        .expect("responder hung when outbound queue exceeded cap")
        .expect("responder panicked");
    assert!(
        resp_res
            .as_ref()
            .is_err_and(|e| e.contains("outbound IPC queue overflow")),
        "expected outbound IPC queue overflow error, got: {resp_res:?}"
    );

    drop(init_in_w);
    let _ = tokio::time::timeout(Duration::from_secs(2), init_task)
        .await
        .expect("initiator hung after responder exited");
    drop(init_out_r);
    drop(resp_out_r);
}

async fn send_peer_data<W: tokio::io::AsyncWrite + Unpin>(writer: &mut W, peer_id: u16, payload: &[u8]) {
    let total = (1 + 2 + payload.len()) as u32;
    writer.write_all(&total.to_be_bytes()).await.unwrap();
    writer.write_all(&[TAG_PEER_DATA]).await.unwrap();
    writer.write_all(&peer_id.to_be_bytes()).await.unwrap();
    writer.write_all(payload).await.unwrap();
    writer.flush().await.unwrap();
}

async fn send_broadcast_data<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    peer_ids: &[u16],
    payload: &[u8],
) {
    let total = (1 + 1 + peer_ids.len() * 2 + payload.len()) as u32;
    writer.write_all(&total.to_be_bytes()).await.unwrap();
    writer.write_all(&[TAG_BROADCAST_DATA, peer_ids.len() as u8]).await.unwrap();
    for id in peer_ids {
        writer.write_all(&id.to_be_bytes()).await.unwrap();
    }
    writer.write_all(payload).await.unwrap();
    writer.flush().await.unwrap();
}

async fn recv_peer_data<R: tokio::io::AsyncRead + Unpin>(reader: &mut R) -> (u16, Vec<u8>) {
    let mut len_buf = [0u8; 4];
    reader.read_exact(&mut len_buf).await.unwrap();
    let total = u32::from_be_bytes(len_buf) as usize;
    let mut tag = [0u8; 1];
    reader.read_exact(&mut tag).await.unwrap();
    assert_eq!(tag[0], TAG_PEER_DATA);
    let mut id_buf = [0u8; 2];
    reader.read_exact(&mut id_buf).await.unwrap();
    let peer_id = u16::from_be_bytes(id_buf);
    let mut payload = vec![0u8; total - 3];
    reader.read_exact(&mut payload).await.unwrap();
    (peer_id, payload)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mesh_three_peers_single_endpoint_broadcast_unicast_and_isolated_auth_failure() {
    let alpn = "chnl-p2p-v1/mesh-room-test-alpn";
    let tok_12 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    let tok_13 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA";
    let tok_23 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCA";
    let tok_bad = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDA";

    let mut handles = Vec::new();
    let mut ins = Vec::new();
    let mut outs = Vec::new();
    let mut ids = Vec::new();
    let mut addrs = Vec::new();

    for _ in 0..3 {
        let (in_w, in_r) = tokio::io::duplex(256 * 1024);
        let (out_w, out_r) = tokio::io::duplex(256 * 1024);
        let task = tokio::spawn(run_session(in_r, out_w));
        handles.push(task);
        ins.push(in_w);
        outs.push(out_r);
    }

    for i in 0..3 {
        send_ctrl(
            &mut ins[i],
            json!({ "type": "init_mesh", "alpn": alpn, "stun": false, "timeout_ms": 4000, "max_peers": 8 }),
        )
        .await;
        match recv_ctrl(&mut outs[i]).await {
            OutboundControl::Ready { endpoint_id, addrs: a } => {
                ids.push(endpoint_id);
                addrs.push(a);
            }
            other => panic!("expected Ready for peer {i}, got {other:?}"),
        }
    }

    send_ctrl(
        &mut ins[1],
        json!({ "type": "add_peer", "peer_id": 1, "role": "responder", "peer_endpoint_id": ids[0], "peer_addrs": addrs[0], "auth_token": tok_12, "timeout_ms": 4000 }),
    ).await;
    send_ctrl(
        &mut ins[2],
        json!({ "type": "add_peer", "peer_id": 1, "role": "responder", "peer_endpoint_id": ids[0], "peer_addrs": addrs[0], "auth_token": tok_13, "timeout_ms": 4000 }),
    ).await;
    send_ctrl(
        &mut ins[2],
        json!({ "type": "add_peer", "peer_id": 2, "role": "responder", "peer_endpoint_id": ids[1], "peer_addrs": addrs[1], "auth_token": tok_23, "timeout_ms": 4000 }),
    ).await;
    send_ctrl(
        &mut ins[0],
        json!({ "type": "add_peer", "peer_id": 2, "role": "initiator", "peer_endpoint_id": ids[1], "peer_addrs": addrs[1], "auth_token": tok_12, "timeout_ms": 4000 }),
    ).await;
    send_ctrl(
        &mut ins[0],
        json!({ "type": "add_peer", "peer_id": 3, "role": "initiator", "peer_endpoint_id": ids[2], "peer_addrs": addrs[2], "auth_token": tok_13, "timeout_ms": 4000 }),
    ).await;
    send_ctrl(
        &mut ins[1],
        json!({ "type": "add_peer", "peer_id": 3, "role": "initiator", "peer_endpoint_id": ids[2], "peer_addrs": addrs[2], "auth_token": tok_23, "timeout_ms": 4000 }),
    ).await;

    for i in 0..3 {
        let mut connected = Vec::new();
        for _ in 0..2 {
            match tokio::time::timeout(Duration::from_secs(5), recv_ctrl(&mut outs[i]))
                .await
                .expect("mesh peer connect timed out")
            {
                OutboundControl::PeerConnected { peer_id, .. } => connected.push(peer_id),
                other => panic!("peer {i} expected PeerConnected, got {other:?}"),
            }
        }
        connected.sort();
        let expected: Vec<u16> = match i {
            0 => vec![2, 3],
            1 => vec![1, 3],
            _ => vec![1, 2],
        };
        assert_eq!(connected, expected);
    }

    let bc = b"opaque-sender-key-broadcast-frame";
    send_broadcast_data(&mut ins[0], &[2, 3], bc).await;
    assert_eq!(recv_peer_data(&mut outs[1]).await, (1, bc.to_vec()));
    assert_eq!(recv_peer_data(&mut outs[2]).await, (1, bc.to_vec()));

    let dm = b"opaque-pairwise-dm-frame";
    send_peer_data(&mut ins[1], 3, dm).await;
    assert_eq!(recv_peer_data(&mut outs[2]).await, (2, dm.to_vec()));

    send_ctrl(
        &mut ins[0],
        json!({ "type": "add_peer", "peer_id": 4, "role": "initiator", "peer_endpoint_id": ids[2], "peer_addrs": ["127.0.0.1:1"], "auth_token": tok_bad, "timeout_ms": 300 }),
    ).await;
    match tokio::time::timeout(Duration::from_secs(3), recv_ctrl(&mut outs[0]))
        .await
        .expect("expected PeerFailed")
    {
        OutboundControl::PeerFailed { peer_id, .. } => assert_eq!(peer_id, 4),
        other => panic!("expected PeerFailed for peer 4, got {other:?}"),
    }

    let after_fail = b"still-alive-after-peer4-fail";
    send_peer_data(&mut ins[0], 2, after_fail).await;
    assert_eq!(recv_peer_data(&mut outs[1]).await, (1, after_fail.to_vec()));

    for i in 0..3 {
        send_ctrl(&mut ins[i], json!({ "type": "close" })).await;
    }
    drop(ins);
    for task in handles {
        let res = tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .expect("mesh task hung on close")
            .expect("mesh task panicked");
        assert!(res.is_ok(), "mesh task failed: {res:?}");
    }
    drop(outs);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mesh_initiator_rejects_reflected_liveness_probe() {
    use iroh::{endpoint::presets, Endpoint, RelayMode};

    let alpn = "ac-mesh-reflect-test";
    let (mut init_in, init_in_r) = tokio::io::duplex(256 * 1024);
    let (init_out_w, mut init_out) = tokio::io::duplex(256 * 1024);
    let init_handle = tokio::spawn(run_session(init_in_r, init_out_w));

    send_ctrl(
        &mut init_in,
        json!({ "type": "init_mesh", "alpn": alpn, "stun": false, "timeout_ms": 4000, "max_peers": 8 }),
    )
    .await;
    match recv_ctrl(&mut init_out).await {
        OutboundControl::Ready { .. } => {}
        other => panic!("expected Ready, got {other:?}"),
    }

    // Bind a raw echoing responder endpoint that blindly reflects the initiator's liveness bytes.
    let echo_ep = Endpoint::builder(presets::Minimal)
        .alpns(vec![alpn.as_bytes().to_vec()])
        .relay_mode(RelayMode::Disabled)
        .clear_address_lookup()
        .bind()
        .await
        .expect("bind echo endpoint");
    let echo_id = echo_ep.id().to_string();
    let echo_addrs: Vec<String> = echo_ep
        .addr()
        .ip_addrs()
        .map(|a| a.to_string())
        .collect();

    let echo_task = tokio::spawn(async move {
        if let Some(incoming) = echo_ep.accept().await {
            if let Ok(conn) = incoming.await {
                if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                    let mut buf = [0u8; 40];
                    if recv.read_exact(&mut buf).await.is_ok() {
                        let _ = send.write_all(&buf).await;
                        let _ = send.finish();
                    }
                    // Keep connection open briefly so initiator reads the reflected bytes
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        }
        echo_ep.close().await;
    });

    let tok = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCA";
    send_ctrl(
        &mut init_in,
        json!({
            "type": "add_peer",
            "peer_id": 2,
            "role": "initiator",
            "peer_endpoint_id": echo_id,
            "peer_addrs": echo_addrs,
            "auth_token": tok,
            "timeout_ms": 3000
        }),
    )
    .await;

    match tokio::time::timeout(Duration::from_secs(4), recv_ctrl(&mut init_out))
        .await
        .expect("expected PeerFailed on reflected probe")
    {
        OutboundControl::PeerFailed { peer_id, message } => {
            assert_eq!(peer_id, 2);
            assert!(
                message.contains("auth_token mismatch"),
                "expected auth_token mismatch, got {message}"
            );
        }
        other => panic!("expected PeerFailed, got {other:?}"),
    }

    send_ctrl(&mut init_in, json!({ "type": "close" })).await;
    drop(init_in);
    let res = tokio::time::timeout(Duration::from_secs(3), init_handle)
        .await
        .expect("init task hung")
        .expect("init task panicked");
    assert!(res.is_ok(), "init task failed: {res:?}");
    let _ = echo_task.await;
    drop(init_out);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mesh_enforces_max_peers_capacity_and_broadcast_limits() {
    // 1. Reject max_peers: 2 on InitMesh (mesh is strictly for 3..=16 group rooms)
    {
        let (mut in_w, in_r) = tokio::io::duplex(64 * 1024);
        let (out_w, _out_r) = tokio::io::duplex(64 * 1024);
        let handle = tokio::spawn(run_session(in_r, out_w));
        send_ctrl(
            &mut in_w,
            json!({ "type": "init_mesh", "alpn": "ac-mesh-cap-2", "stun": false, "timeout_ms": 2000, "max_peers": 2 }),
        )
        .await;
        drop(in_w);
        let res = tokio::time::timeout(Duration::from_secs(3), handle)
            .await
            .expect("task hung")
            .expect("task panicked");
        let err = res.expect_err("expected Err for max_peers=2");
        assert!(
            err.contains("max_peers must be between 3"),
            "unexpected error: {err}"
        );
    }

    // 2. max_peers: 3 allows 2 remote peers and rejects a 3rd AddPeer + oversized BroadcastData
    let (mut in_w, in_r) = tokio::io::duplex(64 * 1024);
    let (out_w, mut out_r) = tokio::io::duplex(64 * 1024);
    let handle = tokio::spawn(run_session(in_r, out_w));

    send_ctrl(
        &mut in_w,
        json!({ "type": "init_mesh", "alpn": "ac-mesh-cap-3", "stun": false, "timeout_ms": 4000, "max_peers": 3 }),
    )
    .await;
    let (my_id, my_addrs) = match recv_ctrl(&mut out_r).await {
        OutboundControl::Ready { endpoint_id, addrs } => (endpoint_id, addrs),
        other => panic!("expected Ready, got {other:?}"),
    };

    let tok = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDA";
    // Add 2 pending responder peers (fills max_remote_peers = 2)
    send_ctrl(
        &mut in_w,
        json!({ "type": "add_peer", "peer_id": 2, "role": "responder", "peer_endpoint_id": my_id, "peer_addrs": my_addrs, "auth_token": tok, "timeout_ms": 4000 }),
    )
    .await;
    send_ctrl(
        &mut in_w,
        json!({ "type": "add_peer", "peer_id": 3, "role": "initiator", "peer_endpoint_id": my_id, "peer_addrs": ["127.0.0.1:1"], "auth_token": tok, "timeout_ms": 4000 }),
    )
    .await;
    // 3rd remote peer MUST be rejected immediately as mesh full
    send_ctrl(
        &mut in_w,
        json!({ "type": "add_peer", "peer_id": 4, "role": "initiator", "peer_endpoint_id": my_id, "peer_addrs": ["127.0.0.1:1"], "auth_token": tok, "timeout_ms": 4000 }),
    )
    .await;
    match tokio::time::timeout(Duration::from_secs(3), recv_ctrl(&mut out_r))
        .await
        .expect("expected PeerFailed for 3rd peer")
    {
        OutboundControl::PeerFailed { peer_id, message } => {
            assert_eq!(peer_id, 4);
            assert!(message.contains("mesh full"), "unexpected message: {message}");
        }
        other => panic!("expected PeerFailed for peer 4, got {other:?}"),
    }

    // BroadcastData with 3 targets (> max_remote_peers = 2) MUST terminate session with error
    send_broadcast_data(&mut in_w, &[2, 3, 4], b"too-many-targets").await;
    drop(in_w);
    let res = tokio::time::timeout(Duration::from_secs(3), handle)
        .await
        .expect("mesh task hung")
        .expect("mesh task panicked");
    assert!(res.is_err(), "expected error on oversized broadcast targets");
}
