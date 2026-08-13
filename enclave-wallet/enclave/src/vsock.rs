/// Length-prefixed JSON wire protocol over vsock/TCP.
///
/// Wire format: 4-byte big-endian length + JSON payload.
///
/// Security:
/// - Max 1MB message size enforced on read
/// - Connection-level rate limiting is in main.rs
/// - All responses are wrapped in SignedEnvelope (audit round 2 finding #1)
use std::io::{self, Read, Write};

use serde::{de::DeserializeOwned, Serialize};

use crate::protocol::Request;

/// Maximum message payload size (1 MB).
const MAX_MESSAGE_SIZE: usize = 1_048_576;

/// Read a length-prefixed JSON message from a stream.
/// Wire format: 4-byte big-endian length + JSON payload.
pub fn read_message<R: Read>(reader: &mut R) -> io::Result<Request> {
    let mut len_buf = [0u8; 4];
    reader.read_exact(&mut len_buf)?;
    let len = u32::from_be_bytes(len_buf) as usize;

    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "empty message (0 bytes)",
        ));
    }

    if len > MAX_MESSAGE_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("message too large: {len} bytes (max {MAX_MESSAGE_SIZE})"),
        ));
    }

    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;

    serde_json::from_slice(&buf).map_err(|e| {
        io::Error::new(io::ErrorKind::InvalidData, format!("invalid JSON: {e}"))
    })
}

/// Write a length-prefixed JSON message to a stream.
/// Generic over any Serialize type so it works for both Response and SignedEnvelope.
pub fn write_message<W: Write, T: Serialize>(writer: &mut W, message: &T) -> io::Result<()> {
    let payload = serde_json::to_vec(message).map_err(|e| {
        io::Error::new(io::ErrorKind::InvalidData, format!("serialize error: {e}"))
    })?;

    let len = payload.len() as u32;
    writer.write_all(&len.to_be_bytes())?;
    writer.write_all(&payload)?;
    writer.flush()
}

/// Read a length-prefixed JSON message and deserialize to any type.
/// Used for KMS relay responses (agent → enclave during ImportSeed).
pub fn read_typed_message<R: Read, T: DeserializeOwned>(reader: &mut R) -> io::Result<T> {
    let mut len_buf = [0u8; 4];
    reader.read_exact(&mut len_buf)?;
    let len = u32::from_be_bytes(len_buf) as usize;

    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "empty message (0 bytes)",
        ));
    }

    if len > MAX_MESSAGE_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("message too large: {len} bytes (max {MAX_MESSAGE_SIZE})"),
        ));
    }

    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;

    serde_json::from_slice(&buf).map_err(|e| {
        io::Error::new(io::ErrorKind::InvalidData, format!("invalid JSON: {e}"))
    })
}
