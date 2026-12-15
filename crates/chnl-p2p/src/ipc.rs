use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const TAG_CONTROL: u8 = 0x01;
pub const TAG_DATA: u8 = 0x02;
pub const TAG_PEER_DATA: u8 = 0x03;
pub const TAG_BROADCAST_DATA: u8 = 0x04;

/// Maximum opaque encrypted frame size carried across IPC and QUIC (1 MiB).
pub const MAX_FRAME_BYTES: usize = 1_048_576;
/// Maximum JSON control message size (16 KiB).
pub const MAX_CONTROL_BYTES: usize = 16_384;
/// Maximum number of peers in a room (including self).
pub const MAX_MESH_PEERS: u8 = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Initiator,
    Responder,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InboundControl {
    Init {
        role: Role,
        alpn: String,
        #[serde(default = "default_stun")]
        stun: bool,
        #[serde(default = "default_timeout_ms")]
        timeout_ms: u64,
    },
    InitMesh {
        alpn: String,
        #[serde(default = "default_stun")]
        stun: bool,
        #[serde(default = "default_timeout_ms")]
        timeout_ms: u64,
        #[serde(default = "default_max_peers")]
        max_peers: u8,
    },
    Connect {
        peer_endpoint_id: String,
        peer_addrs: Vec<String>,
        #[serde(default = "default_timeout_ms")]
        timeout_ms: u64,
    },
    AddPeer {
        peer_id: u16,
        role: Role,
        peer_endpoint_id: String,
        peer_addrs: Vec<String>,
        auth_token: String,
        #[serde(default = "default_timeout_ms")]
        timeout_ms: u64,
    },
    RemovePeer {
        peer_id: u16,
    },
    Close,
}

fn default_stun() -> bool {
    true
}

fn default_timeout_ms() -> u64 {
    4_000
}

fn default_max_peers() -> u8 {
    MAX_MESH_PEERS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OutboundControl {
    Ready {
        endpoint_id: String,
        addrs: Vec<String>,
    },
    Connected {
        #[serde(skip_serializing_if = "Option::is_none")]
        remote_addr: Option<String>,
    },
    PeerConnected {
        peer_id: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        remote_addr: Option<String>,
    },
    PeerFailed {
        peer_id: u16,
        message: String,
    },
    PeerDisconnected {
        peer_id: u16,
        reason: String,
    },
    Closed {
        reason: String,
    },
    Error {
        message: String,
    },
}

#[derive(Debug)]
pub enum IpcFrame {
    Control(InboundControl),
    Data(Vec<u8>),
    PeerData { peer_id: u16, payload: Vec<u8> },
    BroadcastData { peer_ids: Vec<u16>, payload: Vec<u8> },
}

/// Reads a single `[u32_be(len)][u8(tag)][payload]` frame.
/// Returns `Ok(None)` on clean EOF at frame boundary.
pub async fn read_ipc_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<Option<IpcFrame>, String> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(format!("ipc read length failed: {e}")),
    }

    let total_len = u32::from_be_bytes(len_buf) as usize;
    let max_total = 1 + 1 + ((MAX_MESH_PEERS as usize) * 2) + MAX_FRAME_BYTES;
    if total_len < 1 || total_len > max_total {
        return Err(format!("ipc frame length out of bounds: {total_len}"));
    }

    let mut tag_buf = [0u8; 1];
    reader
        .read_exact(&mut tag_buf)
        .await
        .map_err(|e| format!("ipc read tag failed: {e}"))?;

    let payload_len = total_len - 1;
    match tag_buf[0] {
        TAG_CONTROL => {
            if payload_len == 0 || payload_len > MAX_CONTROL_BYTES {
                return Err(format!("ipc control length out of bounds: {payload_len}"));
            }
            let mut payload = vec![0u8; payload_len];
            reader
                .read_exact(&mut payload)
                .await
                .map_err(|e| format!("ipc read control payload failed: {e}"))?;
            let ctrl: InboundControl = serde_json::from_slice(&payload)
                .map_err(|e| format!("invalid ipc control json: {e}"))?;
            Ok(Some(IpcFrame::Control(ctrl)))
        }
        TAG_DATA => {
            if payload_len == 0 || payload_len > MAX_FRAME_BYTES {
                return Err(format!("ipc data length out of bounds: {payload_len}"));
            }
            let mut payload = vec![0u8; payload_len];
            reader
                .read_exact(&mut payload)
                .await
                .map_err(|e| format!("ipc read data payload failed: {e}"))?;
            Ok(Some(IpcFrame::Data(payload)))
        }
        TAG_PEER_DATA => {
            if payload_len < 3 || payload_len - 2 > MAX_FRAME_BYTES {
                return Err(format!("ipc peer_data length out of bounds: {payload_len}"));
            }
            let mut peer_buf = [0u8; 2];
            reader
                .read_exact(&mut peer_buf)
                .await
                .map_err(|e| format!("ipc read peer_id failed: {e}"))?;
            let peer_id = u16::from_be_bytes(peer_buf);
            if peer_id == 0 {
                return Err("ipc peer_data peer_id must be >= 1".to_string());
            }
            let mut payload = vec![0u8; payload_len - 2];
            reader
                .read_exact(&mut payload)
                .await
                .map_err(|e| format!("ipc read peer_data payload failed: {e}"))?;
            Ok(Some(IpcFrame::PeerData { peer_id, payload }))
        }
        TAG_BROADCAST_DATA => {
            if payload_len < 4 {
                return Err(format!("ipc broadcast_data too short: {payload_len}"));
            }
            let mut count_buf = [0u8; 1];
            reader
                .read_exact(&mut count_buf)
                .await
                .map_err(|e| format!("ipc read broadcast count failed: {e}"))?;
            let count = count_buf[0] as usize;
            if count == 0 || count >= MAX_MESH_PEERS as usize {
                return Err(format!("ipc broadcast count out of bounds: {count}"));
            }
            let header_len = 1 + count * 2;
            if payload_len <= header_len || payload_len - header_len > MAX_FRAME_BYTES {
                return Err(format!(
                    "ipc broadcast payload length out of bounds: {payload_len}"
                ));
            }
            let mut ids_buf = vec![0u8; count * 2];
            reader
                .read_exact(&mut ids_buf)
                .await
                .map_err(|e| format!("ipc read broadcast peer_ids failed: {e}"))?;
            let mut peer_ids = Vec::with_capacity(count);
            for chunk in ids_buf.chunks_exact(2) {
                let id = u16::from_be_bytes([chunk[0], chunk[1]]);
                if id == 0 {
                    return Err("ipc broadcast peer_id must be >= 1".to_string());
                }
                peer_ids.push(id);
            }
            let mut payload = vec![0u8; payload_len - header_len];
            reader
                .read_exact(&mut payload)
                .await
                .map_err(|e| format!("ipc read broadcast payload failed: {e}"))?;
            Ok(Some(IpcFrame::BroadcastData { peer_ids, payload }))
        }
        other => Err(format!("unknown ipc tag: 0x{other:02x}")),
    }
}

pub async fn write_ipc_control<W: AsyncWrite + Unpin>(
    writer: &mut W,
    msg: &OutboundControl,
) -> Result<(), String> {
    let payload = serde_json::to_vec(msg).map_err(|e| format!("serialize control failed: {e}"))?;
    write_raw_ipc(writer, TAG_CONTROL, &payload).await
}

pub async fn write_ipc_data<W: AsyncWrite + Unpin>(
    writer: &mut W,
    data: &[u8],
) -> Result<(), String> {
    if data.is_empty() || data.len() > MAX_FRAME_BYTES {
        return Err(format!("outbound data frame size invalid: {}", data.len()));
    }
    write_raw_ipc(writer, TAG_DATA, data).await
}

pub async fn write_ipc_peer_data<W: AsyncWrite + Unpin>(
    writer: &mut W,
    peer_id: u16,
    data: &[u8],
) -> Result<(), String> {
    if peer_id == 0 {
        return Err("outbound peer_id must be >= 1".to_string());
    }
    if data.is_empty() || data.len() > MAX_FRAME_BYTES {
        return Err(format!("outbound peer_data size invalid: {}", data.len()));
    }
    let total_len = u32::try_from(1 + 2 + data.len())
        .map_err(|_| "ipc frame length overflow".to_string())?;
    let mut header = [0u8; 7];
    header[..4].copy_from_slice(&total_len.to_be_bytes());
    header[4] = TAG_PEER_DATA;
    header[5..7].copy_from_slice(&peer_id.to_be_bytes());
    writer
        .write_all(&header)
        .await
        .map_err(|e| format!("ipc write peer_data header failed: {e}"))?;
    writer
        .write_all(data)
        .await
        .map_err(|e| format!("ipc write peer_data payload failed: {e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("ipc flush failed: {e}"))?;
    Ok(())
}

async fn write_raw_ipc<W: AsyncWrite + Unpin>(
    writer: &mut W,
    tag: u8,
    payload: &[u8],
) -> Result<(), String> {
    let total_len = u32::try_from(1 + payload.len())
        .map_err(|_| "ipc frame length overflow".to_string())?;
    let mut header = [0u8; 5];
    header[..4].copy_from_slice(&total_len.to_be_bytes());
    header[4] = tag;
    writer
        .write_all(&header)
        .await
        .map_err(|e| format!("ipc write header failed: {e}"))?;
    writer
        .write_all(payload)
        .await
        .map_err(|e| format!("ipc write payload failed: {e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("ipc flush failed: {e}"))?;
    Ok(())
}
