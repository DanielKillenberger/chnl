use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const TAG_CONTROL: u8 = 0x01;
pub const TAG_DATA: u8 = 0x02;

/// Maximum opaque encrypted frame size carried across IPC and QUIC (1 MiB).
pub const MAX_FRAME_BYTES: usize = 1_048_576;
/// Maximum JSON control message size (16 KiB).
pub const MAX_CONTROL_BYTES: usize = 16_384;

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
    Connect {
        peer_endpoint_id: String,
        peer_addrs: Vec<String>,
        #[serde(default = "default_timeout_ms")]
        timeout_ms: u64,
    },
    Close,
}

fn default_stun() -> bool {
    true
}

fn default_timeout_ms() -> u64 {
    4_000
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
    if total_len < 1 || total_len > 1 + MAX_FRAME_BYTES {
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
