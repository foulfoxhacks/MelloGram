//! A small WebM (Matroska) reader: just enough to find the Opus track and
//! pull its packets out of `SimpleBlock`/`Block` elements, including laced
//! blocks. Unknown-size `Segment`/`Cluster` elements (what `MediaRecorder`
//! writes while streaming) are handled by descending into master elements
//! instead of trusting their sizes.

use crate::VoiceError;

const EBML_HEADER: u64 = 0x1A45_DFA3;
const SEGMENT: u64 = 0x1853_8067;
const CLUSTER: u64 = 0x1F43_B675;
const TRACKS: u64 = 0x1654_AE6B;
const TRACK_ENTRY: u64 = 0xAE;
const AUDIO: u64 = 0xE1;
const BLOCK_GROUP: u64 = 0xA0;
const TRACK_NUMBER: u64 = 0xD7;
const CODEC_ID: u64 = 0x86;
const CODEC_PRIVATE: u64 = 0x63A2;
const CODEC_DELAY: u64 = 0x56AA;
const CHANNELS: u64 = 0x9F;
const SIMPLE_BLOCK: u64 = 0xA3;
const BLOCK: u64 = 0xA1;

/// Masters we step into rather than over.
const MASTERS: [u64; 6] = [SEGMENT, CLUSTER, TRACKS, TRACK_ENTRY, AUDIO, BLOCK_GROUP];

/// The Opus stream found in a recording.
pub struct OpusTrack<'a> {
    /// The `OpusHead` identification header (RFC 7845 §5.1).
    pub head: Vec<u8>,
    pub pre_skip: u16,
    pub packets: Vec<&'a [u8]>,
}

/// Reads an EBML variable-length integer at `pos`. With `id`, the length
/// marker is kept (element IDs); otherwise it is stripped (sizes, track
/// numbers). Returns the value, its byte length and whether every value bit
/// is set (the "unknown size" marker).
fn vint(data: &[u8], pos: usize, id: bool) -> Option<(u64, usize, bool)> {
    let first = *data.get(pos)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    let bytes = data.get(pos..pos + len)?;
    let mut value = 0u64;
    for &b in bytes {
        value = value << 8 | u64::from(b);
    }
    let value_bits = 7 * len;
    let mask = (1u64 << value_bits) - 1;
    let all_ones = value & mask == mask;
    Some((if id { value } else { value & mask }, len, all_ones))
}

fn uint(bytes: &[u8]) -> u64 {
    bytes.iter().take(8).fold(0, |v, &b| v << 8 | u64::from(b))
}

#[derive(Default)]
struct Track {
    number: u64,
    codec: Vec<u8>,
    private: Vec<u8>,
    delay_ns: u64,
    channels: u8,
}

/// Splits a Block/SimpleBlock body into (track number, frames).
fn block_frames(body: &[u8]) -> Option<(u64, Vec<&[u8]>)> {
    let (track, n, _) = vint(body, 0, false)?;
    let flags = *body.get(n + 2)?;
    let rest = body.get(n + 3..)?;
    let frames = match (flags >> 1) & 3 {
        0 => vec![rest],
        lacing => {
            let count = usize::from(*rest.first()?) + 1;
            let mut pos = 1;
            let mut sizes = Vec::with_capacity(count);
            match lacing {
                1 => {
                    // Xiph lacing: runs of 255 then a byte < 255.
                    for _ in 0..count - 1 {
                        let mut size = 0usize;
                        loop {
                            let b = *rest.get(pos)?;
                            pos += 1;
                            size += usize::from(b);
                            if b != 255 {
                                break;
                            }
                        }
                        sizes.push(size);
                    }
                }
                2 => {
                    // Fixed lacing: equal sizes.
                    let each = rest.len().checked_sub(1)? / count;
                    sizes.extend(std::iter::repeat_n(each, count - 1));
                }
                _ => {
                    // EBML lacing: first size, then signed differences.
                    let (first, len, _) = vint(rest, pos, false)?;
                    pos += len;
                    let mut size = i64::try_from(first).ok()?;
                    sizes.push(usize::try_from(size).ok()?);
                    for _ in 1..count - 1 {
                        let (raw, len, _) = vint(rest, pos, false)?;
                        pos += len;
                        let bias = (1i64 << (7 * len - 1)) - 1;
                        size += i64::try_from(raw).ok()? - bias;
                        sizes.push(usize::try_from(size).ok()?);
                    }
                }
            }
            let mut frames = Vec::with_capacity(count);
            for size in sizes {
                frames.push(rest.get(pos..pos + size)?);
                pos += size;
            }
            frames.push(rest.get(pos..)?);
            frames
        }
    };
    Some((track, frames))
}

pub fn read_opus(data: &[u8]) -> Result<OpusTrack<'_>, VoiceError> {
    match vint(data, 0, true) {
        Some((EBML_HEADER, _, _)) => {}
        _ => return Err(VoiceError::NotWebm),
    }
    let mut tracks: Vec<Track> = Vec::new();
    let mut blocks: Vec<(u64, &[u8])> = Vec::new();
    let mut pos = 0;
    while pos < data.len() {
        let Some((id, id_len, _)) = vint(data, pos, true) else { break };
        let Some((size, size_len, unknown)) = vint(data, pos + id_len, false) else { break };
        let body_at = pos + id_len + size_len;
        if MASTERS.contains(&id) {
            if id == TRACK_ENTRY {
                tracks.push(Track { channels: 1, ..Track::default() });
            }
            pos = body_at;
            continue;
        }
        if unknown {
            return Err(VoiceError::NotWebm);
        }
        let end = usize::try_from(size).ok().and_then(|s| body_at.checked_add(s));
        let Some(body) = end.and_then(|end| data.get(body_at..end)) else {
            // A recording cut off mid-element: keep what came before it.
            if blocks.is_empty() {
                return Err(VoiceError::Truncated);
            }
            break;
        };
        match id {
            TRACK_NUMBER => {
                if let Some(t) = tracks.last_mut() {
                    t.number = uint(body);
                }
            }
            CODEC_ID => {
                if let Some(t) = tracks.last_mut() {
                    t.codec = body.to_vec();
                }
            }
            CODEC_PRIVATE => {
                if let Some(t) = tracks.last_mut() {
                    t.private = body.to_vec();
                }
            }
            CODEC_DELAY => {
                if let Some(t) = tracks.last_mut() {
                    t.delay_ns = uint(body);
                }
            }
            CHANNELS => {
                if let Some(t) = tracks.last_mut() {
                    t.channels = u8::try_from(uint(body)).unwrap_or(1).clamp(1, 2);
                }
            }
            SIMPLE_BLOCK | BLOCK => {
                if let Some((track, frames)) = block_frames(body) {
                    blocks.extend(frames.into_iter().filter(|f| !f.is_empty()).map(|f| (track, f)));
                }
            }
            _ => {}
        }
        pos = body_at + body.len();
    }
    let track = tracks.iter().find(|t| t.codec == b"A_OPUS").ok_or(VoiceError::NoOpusTrack)?;
    let head = if track.private.len() >= 19 && track.private.starts_with(b"OpusHead") {
        track.private.clone()
    } else {
        let pre_skip = u16::try_from(track.delay_ns.saturating_mul(48_000) / 1_000_000_000).unwrap_or(0);
        let mut head = b"OpusHead".to_vec();
        head.extend_from_slice(&[1, track.channels]);
        head.extend_from_slice(&pre_skip.to_le_bytes());
        head.extend_from_slice(&48_000u32.to_le_bytes());
        head.extend_from_slice(&[0, 0, 0]);
        head
    };
    let pre_skip = u16::from_le_bytes([head.get(10).copied().unwrap_or(0), head.get(11).copied().unwrap_or(0)]);
    let packets = blocks.into_iter().filter(|(t, _)| *t == track.number).map(|(_, f)| f).collect();
    Ok(OpusTrack { head, pre_skip, packets })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn size(n: usize) -> Vec<u8> {
        // 8-byte size vint, enough for any test element.
        let mut v = vec![0x01];
        v.extend_from_slice(&(n as u64).to_be_bytes()[1..]);
        v
    }

    pub fn element(id: &[u8], body: &[u8]) -> Vec<u8> {
        let mut v = id.to_vec();
        v.extend(size(body.len()));
        v.extend_from_slice(body);
        v
    }

    /// A WebM like Chrome's MediaRecorder writes: unknown-size Segment and
    /// Cluster, one Opus track with an OpusHead, SimpleBlocks of 20 ms packets.
    pub fn sample_webm(packets: usize) -> Vec<u8> {
        let mut head = b"OpusHead".to_vec();
        head.extend_from_slice(&[1, 1, 0x38, 0x01, 0x80, 0xBB, 0, 0, 0, 0, 0]);
        let entry = [
            element(&[0xD7], &[1]),
            element(&[0x86], b"A_OPUS"),
            element(&[0x63, 0xA2], &head),
            element(&[0xE1], &element(&[0x9F], &[1])),
        ]
        .concat();
        let mut file = element(&[0x1A, 0x45, 0xDF, 0xA3], &element(&[0x42, 0x82], b"webm"));
        file.extend([0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        file.extend(element(&[0x16, 0x54, 0xAE, 0x6B], &element(&[0xAE], &entry)));
        file.extend([0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        file.extend(element(&[0xE7], &[0]));
        for i in 0..packets {
            // track 1, timecode, keyframe flag, then a 20 ms CELT packet (config 31 → 0xF8).
            let body = [&[0x81, 0, (i % 200) as u8, 0x80][..], &[0xF8, i as u8, 0xAA, 0xBB]].concat();
            file.extend(element(&[0xA3], &body));
        }
        file
    }

    #[test]
    fn reads_media_recorder_style_files() {
        let file = sample_webm(50);
        let t = read_opus(&file).unwrap();
        assert_eq!(t.packets.len(), 50);
        assert_eq!(t.pre_skip, 312);
        assert!(t.head.starts_with(b"OpusHead"));
        assert_eq!(t.packets[3], &[0xF8, 3, 0xAA, 0xBB]);
    }

    #[test]
    fn laced_blocks() {
        // Xiph: 3 frames of sizes 2, 3, rest(1).
        let body = [0x81, 0, 0, 0x82, 2, 2, 3, 1, 1, 2, 2, 2, 9];
        let (track, frames) = block_frames(&body).unwrap();
        assert_eq!(track, 1);
        assert_eq!(frames, vec![&[1u8, 1][..], &[2, 2, 2], &[9]]);
        // Fixed: 2 frames of 2.
        let (_, frames) = block_frames(&[0x81, 0, 0, 0x84, 1, 5, 6, 7, 8]).unwrap();
        assert_eq!(frames, vec![&[5u8, 6][..], &[7, 8]]);
        // EBML: sizes 2 then +1 (3), rest.
        let (_, frames) = block_frames(&[0x81, 0, 0, 0x86, 2, 0x82, 0xC0, 1, 1, 2, 2, 2, 3]).unwrap();
        assert_eq!(frames, vec![&[1u8, 1][..], &[2, 2, 2], &[3]]);
    }

    #[test]
    fn rejects_other_files_and_never_panics() {
        assert!(matches!(read_opus(b"OggS...."), Err(VoiceError::NotWebm)));
        assert!(read_opus(&[]).is_err());
        let full = sample_webm(10);
        for cut in 0..full.len() {
            let _ = read_opus(&full[..cut]);
        }
        let mut seed = 0x1234_5678u32;
        for _ in 0..2000 {
            let mut f = full.clone();
            for _ in 0..4 {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                let i = seed as usize % f.len();
                f[i] = (seed >> 8) as u8;
            }
            let _ = crate::webm_to_ogg(&f);
        }
    }
}
