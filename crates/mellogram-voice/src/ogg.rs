//! Ogg/Opus writer (RFC 3533 pages, RFC 7845 mapping).

use crate::ebml::OpusTrack;

/// Ogg's CRC-32: polynomial 0x04C11DB7, no reflection, zero init, no final XOR.
fn crc32(data: &[u8]) -> u32 {
    const fn table() -> [u32; 256] {
        let mut t = [0u32; 256];
        let mut i = 0;
        while i < 256 {
            let mut r = (i as u32) << 24;
            let mut j = 0;
            while j < 8 {
                r = if r & 0x8000_0000 != 0 { (r << 1) ^ 0x04C1_1DB7 } else { r << 1 };
                j += 1;
            }
            t[i] = r;
            i += 1;
        }
        t
    }
    const TABLE: [u32; 256] = table();
    data.iter().fold(0u32, |crc, &b| (crc << 8) ^ TABLE[((crc >> 24) as u8 ^ b) as usize])
}

/// Samples (at 48 kHz) in one Opus packet, from its TOC byte (RFC 6716 §3.1).
pub fn opus_packet_samples(packet: &[u8]) -> u32 {
    let Some(&toc) = packet.first() else { return 0 };
    let config = toc >> 3;
    // Frame length in 1/10 ms units.
    let tenths: u32 = match config {
        0..=11 => [100, 200, 400, 600][usize::from(config % 4)],
        12..=15 => [100, 200][usize::from(config % 2)],
        _ => [25, 50, 100, 200][usize::from(config % 4)],
    };
    let frames = match toc & 3 {
        0 => 1,
        1 | 2 => 2,
        _ => u32::from(packet.get(1).map_or(0, |b| b & 0x3F)),
    };
    tenths * 48 / 10 * frames
}

struct Pages {
    out: Vec<u8>,
    serial: u32,
    sequence: u32,
}

impl Pages {
    fn page(&mut self, packets: &[&[u8]], granule: u64, flags: u8) {
        let mut lacing = Vec::new();
        for p in packets {
            lacing.extend(std::iter::repeat_n(255u8, p.len() / 255));
            lacing.push((p.len() % 255) as u8);
        }
        let start = self.out.len();
        self.out.extend_from_slice(b"OggS");
        self.out.push(0);
        self.out.push(flags);
        self.out.extend_from_slice(&granule.to_le_bytes());
        self.out.extend_from_slice(&self.serial.to_le_bytes());
        self.out.extend_from_slice(&self.sequence.to_le_bytes());
        self.out.extend_from_slice(&[0; 4]);
        self.out.push(lacing.len() as u8);
        self.out.extend_from_slice(&lacing);
        for p in packets {
            self.out.extend_from_slice(p);
        }
        let crc = crc32(self.out.get(start..).unwrap_or(&[]));
        if let Some(slot) = self.out.get_mut(start + 22..start + 26) {
            slot.copy_from_slice(&crc.to_le_bytes());
        }
        self.sequence += 1;
    }
}

/// Lacing values a packet needs.
fn segments(p: &[u8]) -> usize {
    p.len() / 255 + 1
}

/// Writes the Ogg file; returns it and the total granule (samples incl. pre-skip).
pub fn write_opus(track: &OpusTrack<'_>) -> (Vec<u8>, u64) {
    // A serial derived from the content keeps output deterministic.
    let serial = crc32(track.packets.first().copied().unwrap_or(&[])) ^ 0x4D47_4D47;
    let mut pages = Pages { out: Vec::new(), serial, sequence: 0 };
    pages.page(&[&track.head], 0, 0x02);
    let mut tags = b"OpusTags".to_vec();
    let vendor = b"MelloGram";
    tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    tags.extend_from_slice(vendor);
    tags.extend_from_slice(&0u32.to_le_bytes());
    pages.page(&[&tags], 0, 0);

    // Audio: pages of up to ~1 s (50 × 20 ms) and 255 lacing values. Packets
    // larger than one page can hold are not produced by Opus (max 1275 B/frame).
    let mut granule = 0u64;
    let mut batch: Vec<&[u8]> = Vec::new();
    let mut lacing = 0;
    let total = track.packets.len();
    for (i, packet) in track.packets.iter().enumerate() {
        let packet = &packet[..packet.len().min(255 * 254)];
        if !batch.is_empty() && (lacing + segments(packet) > 255 || batch.len() >= 50) {
            pages.page(&batch, granule, 0);
            batch.clear();
            lacing = 0;
        }
        granule += u64::from(opus_packet_samples(packet));
        lacing += segments(packet);
        batch.push(packet);
        if i + 1 == total {
            pages.page(&batch, granule, 0x04);
        }
    }
    (pages.out, granule)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc_matches_reference() {
        // Known Ogg CRC of "OggS" with zeroed header fields is tested via a
        // round trip below; check the standard check value too.
        assert_eq!(crc32(b"123456789"), 0x89A1_897F);
    }

    #[test]
    fn packet_durations() {
        assert_eq!(opus_packet_samples(&[0xF8]), 960); // CELT FB 20 ms
        assert_eq!(opus_packet_samples(&[0x78]), 960); // hybrid FB 20 ms (config 15)
        assert_eq!(opus_packet_samples(&[0x08]), 960); // SILK NB 20 ms (config 1)
        assert_eq!(opus_packet_samples(&[0xF9]), 1920); // two frames
        assert_eq!(opus_packet_samples(&[0xFB, 0x03]), 2880); // code 3, three frames
        assert_eq!(opus_packet_samples(&[0xE0]), 120); // CELT 2.5 ms
        assert_eq!(opus_packet_samples(&[]), 0);
    }

    /// Parses our own output back: page structure, CRCs, BOS/EOS, granules.
    #[test]
    fn output_is_valid_ogg() {
        let webm = crate::ebml::tests::sample_webm(130);
        let note = crate::webm_to_ogg(&webm).unwrap();
        // 130 × 20 ms = 2.6 s minus 312 samples pre-skip ≈ 2.59 s → 3 s.
        assert_eq!(note.duration, 3);
        let ogg = note.ogg;
        let mut pos = 0;
        let mut pages = 0;
        let mut packets = 0;
        let mut last_granule = 0;
        while pos < ogg.len() {
            assert_eq!(&ogg[pos..pos + 4], b"OggS");
            let flags = ogg[pos + 5];
            let granule = u64::from_le_bytes(ogg[pos + 6..pos + 14].try_into().unwrap());
            assert_eq!(u32::from_le_bytes(ogg[pos + 18..pos + 22].try_into().unwrap()), pages);
            let nseg = ogg[pos + 26] as usize;
            let lacing = &ogg[pos + 27..pos + 27 + nseg];
            let body: usize = lacing.iter().map(|&b| b as usize).sum();
            let end = pos + 27 + nseg + body;
            let mut copy = ogg[pos..end].to_vec();
            let stored = u32::from_le_bytes(copy[22..26].try_into().unwrap());
            copy[22..26].fill(0);
            assert_eq!(crc32(&copy), stored, "page {pages} crc");
            if pages == 0 {
                assert_eq!(flags, 0x02);
                assert_eq!(&ogg[pos + 28..pos + 36], b"OpusHead");
            }
            if pages >= 2 {
                packets += lacing.iter().filter(|&&b| b < 255).count();
                assert!(granule >= last_granule);
                last_granule = granule;
            }
            pos = end;
            pages += 1;
            if pos == ogg.len() {
                assert_eq!(flags, 0x04, "last page is EOS");
            }
        }
        assert_eq!(packets, 130);
        assert_eq!(last_granule, 130 * 960);
    }
}
