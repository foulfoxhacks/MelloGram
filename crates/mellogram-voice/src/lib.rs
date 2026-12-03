//! Voice notes for MelloGram.
//!
//! Browsers and webviews record Opus inside WebM (`MediaRecorder`); Telegram
//! wants voice notes as Ogg/Opus with a duration and a 5-bit waveform. This
//! crate moves the Opus packets from one container to the other without
//! decoding or re-encoding anything, and builds the waveform. It has no
//! dependencies and runs both natively (desktop, Android) and as WebAssembly
//! (the web client), so every MelloGram client sends identical voice notes.
//!
//! The waveform encoding matches what Telegram clients read
//! (`DocumentAttributeAudio.waveform`: 5-bit values packed least-significant
//! bit first); the containers follow the Matroska/WebM, RFC 3533 (Ogg) and
//! RFC 7845 (Ogg Opus) specifications.

#![deny(unsafe_code)]

mod ebml;
mod ogg;
// The only unsafe code: raw-pointer exports for the WebAssembly build.
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
mod wasm;

pub use ogg::opus_packet_samples;

/// Why a recording could not be converted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VoiceError {
    /// The input is not a WebM/Matroska file this reader understands.
    NotWebm,
    /// The file has no Opus audio track.
    NoOpusTrack,
    /// The file ended in the middle of an element.
    Truncated,
    /// The recording holds no audio packets.
    Empty,
    /// The recording is longer than Telegram accepts for a voice note.
    TooLong,
}

impl std::fmt::Display for VoiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            VoiceError::NotWebm => "the recording is not a WebM file",
            VoiceError::NoOpusTrack => "the recording has no Opus audio",
            VoiceError::Truncated => "the recording is incomplete",
            VoiceError::Empty => "the recording is empty",
            VoiceError::TooLong => "voice notes can be at most 2 hours",
        })
    }
}

impl std::error::Error for VoiceError {}

/// Longest accepted input (voice notes are small: ~2 KB/s).
pub const MAX_INPUT: usize = 64 * 1024 * 1024;
/// Longest voice note, in seconds.
pub const MAX_SECONDS: u32 = 2 * 60 * 60;

/// A converted voice note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceNote {
    /// Ogg/Opus file bytes.
    pub ogg: Vec<u8>,
    /// Length rounded to whole seconds (at least 1).
    pub duration: u32,
}

/// Remuxes a WebM/Opus recording into an Ogg/Opus voice note.
pub fn webm_to_ogg(webm: &[u8]) -> Result<VoiceNote, VoiceError> {
    if webm.len() > MAX_INPUT {
        return Err(VoiceError::TooLong);
    }
    let track = ebml::read_opus(webm)?;
    if track.packets.is_empty() {
        return Err(VoiceError::Empty);
    }
    let (ogg, samples) = ogg::write_opus(&track);
    let audible = samples.saturating_sub(u64::from(track.pre_skip));
    let duration = u32::try_from((audible + 24_000) / 48_000).unwrap_or(u32::MAX).max(1);
    if duration > MAX_SECONDS {
        return Err(VoiceError::TooLong);
    }
    Ok(VoiceNote { ogg, duration })
}

/// Telegram's voice waveform: `levels` (any length, any scale) resampled to
/// 100 bars, scaled to 0–31 against the loudest bar, packed 5 bits each,
/// least-significant bit first (63 bytes).
pub fn pack_waveform(levels: &[f32]) -> Vec<u8> {
    const BARS: usize = 100;
    let mut bars = [0f32; BARS];
    if !levels.is_empty() {
        for (i, bar) in bars.iter_mut().enumerate() {
            let start = i * levels.len() / BARS;
            let end = ((i + 1) * levels.len() / BARS).max(start + 1).min(levels.len());
            *bar = levels
                .get(start..end)
                .unwrap_or(&[])
                .iter()
                .copied()
                .filter(|v| v.is_finite())
                .fold(0.0, |m, v| m.max(v.abs()));
        }
    }
    let peak = bars.iter().copied().fold(0.0f32, f32::max);
    let mut out = vec![0u8; (BARS * 5).div_ceil(8)];
    for (i, bar) in bars.iter().enumerate() {
        let value = if peak > 0.0 { ((bar / peak) * 31.0).round().clamp(0.0, 31.0) as u16 } else { 0 };
        let bit = i * 5;
        let word = value << (bit % 8);
        if let Some(b) = out.get_mut(bit / 8) {
            *b |= (word & 0xFF) as u8;
        }
        if let Some(b) = out.get_mut(bit / 8 + 1) {
            *b |= (word >> 8) as u8;
        }
    }
    out
}

/// Reverses [`pack_waveform`]: 0–31 values, as many as the bytes hold.
pub fn unpack_waveform(packed: &[u8]) -> Vec<u8> {
    let count = packed.len() * 8 / 5;
    (0..count)
        .map(|i| {
            let bit = i * 5;
            let lo = u16::from(packed.get(bit / 8).copied().unwrap_or(0));
            let hi = u16::from(packed.get(bit / 8 + 1).copied().unwrap_or(0));
            (((hi << 8 | lo) >> (bit % 8)) & 0x1F) as u8
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waveform_round_trips_and_scales() {
        let levels: Vec<f32> = (0..1000).map(|i| (i % 100) as f32 / 100.0).collect();
        let packed = pack_waveform(&levels);
        assert_eq!(packed.len(), 63);
        let bars = unpack_waveform(&packed);
        assert_eq!(&bars[..100].iter().copied().max(), &Some(31));
        assert!(bars[..100].iter().all(|&v| v <= 31));
        assert_eq!(pack_waveform(&[]), vec![0u8; 63]);
        assert_eq!(pack_waveform(&[f32::NAN, 1.0]).len(), 63);
    }
}
