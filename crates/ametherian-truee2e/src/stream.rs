//! Chunked at-rest sealing for large files (the media cache), readable at any
//! offset without decrypting the whole file. The idea follows Telegram
//! Desktop's encrypted `lib_storage` cache; the format is MelloGram's own.
//!
//! Layout: `header || chunk_0 || chunk_1 || …`
//!
//! * header (28 bytes) = `b"MGS1" || nonce_prefix(16) || plaintext_len(u64 LE)`
//! * chunk *i* = XChaCha20-Poly1305 of up to [`STREAM_CHUNK`] plaintext bytes
//!   plus a 16-byte tag, nonce = `nonce_prefix || i (u64 LE)`.
//!
//! The key is the device key's HKDF subkey for `"stream/" || context`, and the
//! associated data binds the header, the chunk index and the context. So a
//! chunk cannot be moved to another index or file, the length cannot be
//! changed, and a truncated file fails to open its last chunk.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use zeroize::Zeroizing;

use crate::at_rest::DeviceKey;
use crate::crypto::fill_random;
use crate::error::{Error, Result};

/// Plaintext bytes per sealed chunk.
pub const STREAM_CHUNK: usize = 64 * 1024;
/// Bytes of the stream header.
pub const STREAM_HEADER_LEN: usize = 28;
const TAG_LEN: usize = 16;
const MAGIC: &[u8; 4] = b"MGS1";
const AD_LABEL: &[u8] = b"mellogram/at-rest/stream/v1";

/// Keys and geometry of one sealed stream.
pub struct SealedStream {
    cipher: XChaCha20Poly1305,
    header: [u8; STREAM_HEADER_LEN],
    prefix: [u8; 16],
    len: u64,
    context: Vec<u8>,
}

impl SealedStream {
    fn with(key: &DeviceKey, context: &[u8], header: [u8; STREAM_HEADER_LEN]) -> Result<Self> {
        let (magic, rest) = header.split_at(4);
        if magic != MAGIC {
            return Err(Error::UnsupportedVersion(header.first().copied().unwrap_or(0)));
        }
        let (prefix_bytes, len_bytes) = rest.split_at(16);
        let mut prefix = [0u8; 16];
        prefix.copy_from_slice(prefix_bytes);
        let mut len = [0u8; 8];
        len.copy_from_slice(len_bytes);
        let mut slot = Vec::with_capacity(7 + context.len());
        slot.extend_from_slice(b"stream/");
        slot.extend_from_slice(context);
        let subkey = key.derive(&slot)?;
        Ok(Self { cipher: XChaCha20Poly1305::new(&Key::from(*subkey)), header, prefix, len: u64::from_le_bytes(len), context: context.to_vec() })
    }

    /// A new stream for `plaintext_len` bytes, with a fresh random nonce prefix.
    pub fn create(key: &DeviceKey, context: &[u8], plaintext_len: u64) -> Result<Self> {
        let mut header = [0u8; STREAM_HEADER_LEN];
        let (magic, rest) = header.split_at_mut(4);
        magic.copy_from_slice(MAGIC);
        let (prefix, len) = rest.split_at_mut(16);
        fill_random(prefix)?;
        len.copy_from_slice(&plaintext_len.to_le_bytes());
        Self::with(key, context, header)
    }

    /// Re-opens a stream from its stored header.
    pub fn from_header(key: &DeviceKey, context: &[u8], header: &[u8]) -> Result<Self> {
        let header: [u8; STREAM_HEADER_LEN] = header.get(..STREAM_HEADER_LEN).ok_or(Error::Truncated)?.try_into().map_err(|_| Error::Truncated)?;
        Self::with(key, context, header)
    }

    /// The header to write before the chunks.
    pub fn header(&self) -> &[u8; STREAM_HEADER_LEN] {
        &self.header
    }

    /// Length of the plaintext.
    pub fn plaintext_len(&self) -> u64 {
        self.len
    }

    /// Number of chunks (an empty stream still has one, empty, chunk).
    pub fn chunk_count(&self) -> u64 {
        self.len.div_ceil(STREAM_CHUNK as u64).max(1)
    }

    /// Plaintext bytes in chunk `index`.
    pub fn plain_chunk_len(&self, index: u64) -> Result<usize> {
        if index >= self.chunk_count() {
            return Err(Error::Truncated);
        }
        let start = index * STREAM_CHUNK as u64;
        Ok((self.len - start.min(self.len)).min(STREAM_CHUNK as u64) as usize)
    }

    /// File offset of sealed chunk `index`.
    pub fn sealed_offset(index: u64) -> u64 {
        STREAM_HEADER_LEN as u64 + index * (STREAM_CHUNK + TAG_LEN) as u64
    }

    /// Bytes of sealed chunk `index` on disk.
    pub fn sealed_chunk_len(&self, index: u64) -> Result<usize> {
        Ok(self.plain_chunk_len(index)? + TAG_LEN)
    }

    /// Total size of the sealed file.
    pub fn sealed_len(&self) -> u64 {
        Self::sealed_offset(self.chunk_count() - 1) + (self.plain_chunk_len(self.chunk_count() - 1).unwrap_or(0) + TAG_LEN) as u64
    }

    fn nonce(&self, index: u64) -> XNonce {
        let mut nonce = [0u8; 24];
        let (prefix, counter) = nonce.split_at_mut(16);
        prefix.copy_from_slice(&self.prefix);
        counter.copy_from_slice(&index.to_le_bytes());
        XNonce::from(nonce)
    }

    fn ad(&self, index: u64) -> Vec<u8> {
        let mut ad = Vec::with_capacity(AD_LABEL.len() + STREAM_HEADER_LEN + 8 + self.context.len());
        ad.extend_from_slice(AD_LABEL);
        ad.extend_from_slice(&self.header);
        ad.extend_from_slice(&index.to_le_bytes());
        ad.extend_from_slice(&self.context);
        ad
    }

    /// Seals chunk `index`; `plaintext` must be exactly that chunk's length.
    pub fn seal_chunk(&self, index: u64, plaintext: &[u8]) -> Result<Vec<u8>> {
        if plaintext.len() != self.plain_chunk_len(index)? {
            return Err(Error::Truncated);
        }
        self.cipher.encrypt(&self.nonce(index), Payload { msg: plaintext, aad: &self.ad(index) }).map_err(|_| Error::Internal)
    }

    /// Opens chunk `index`. Fails on any change to the chunk, header or context.
    pub fn open_chunk(&self, index: u64, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        if sealed.len() != self.sealed_chunk_len(index)? {
            return Err(Error::Truncated);
        }
        self.cipher
            .decrypt(&self.nonce(index), Payload { msg: sealed, aad: &self.ad(index) })
            .map(Zeroizing::new)
            .map_err(|_| Error::DecryptionFailed)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;

    fn seal_all(key: &DeviceKey, ctx: &[u8], data: &[u8]) -> Vec<u8> {
        let s = SealedStream::create(key, ctx, data.len() as u64).unwrap();
        let mut out = s.header().to_vec();
        for i in 0..s.chunk_count() {
            let start = i as usize * STREAM_CHUNK;
            let end = start + s.plain_chunk_len(i).unwrap();
            out.extend(s.seal_chunk(i, &data[start..end]).unwrap());
        }
        assert_eq!(out.len() as u64, s.sealed_len());
        out
    }

    fn open_all(key: &DeviceKey, ctx: &[u8], file: &[u8]) -> Result<Vec<u8>> {
        let s = SealedStream::from_header(key, ctx, file)?;
        let mut out = Vec::new();
        for i in 0..s.chunk_count() {
            let at = SealedStream::sealed_offset(i) as usize;
            let chunk = file.get(at..at + s.sealed_chunk_len(i)?).ok_or(Error::Truncated)?;
            out.extend_from_slice(&s.open_chunk(i, chunk)?);
        }
        Ok(out)
    }

    #[test]
    fn round_trips_at_every_size_boundary() {
        let key = DeviceKey::generate().unwrap();
        for len in [0, 1, STREAM_CHUNK - 1, STREAM_CHUNK, STREAM_CHUNK + 1, 3 * STREAM_CHUNK + 17] {
            let data: Vec<u8> = (0..len).map(|i| (i * 31 % 251) as u8).collect();
            let file = seal_all(&key, b"media/1_2_full", &data);
            assert_eq!(open_all(&key, b"media/1_2_full", &file).unwrap(), data, "len {len}");
        }
    }

    #[test]
    fn rejects_tampering_swaps_and_truncation() {
        let key = DeviceKey::generate().unwrap();
        let data = vec![7u8; 2 * STREAM_CHUNK + 5];
        let file = seal_all(&key, b"a", &data);
        // Another file's context.
        assert!(open_all(&key, b"b", &file).is_err());
        // Another device key.
        assert!(open_all(&DeviceKey::generate().unwrap(), b"a", &file).is_err());
        // A flipped bit in a chunk or the header.
        for at in [3, 10, 25, STREAM_HEADER_LEN + 5, file.len() - 1] {
            let mut bad = file.clone();
            bad[at] ^= 1;
            assert!(open_all(&key, b"a", &bad).is_err(), "bit at {at}");
        }
        // Truncated.
        assert!(open_all(&key, b"a", &file[..file.len() - 1]).is_err());
        // Chunks swapped.
        let s = SealedStream::from_header(&key, b"a", &file).unwrap();
        let c0 = SealedStream::sealed_offset(0) as usize;
        let c1 = SealedStream::sealed_offset(1) as usize;
        let mut swapped = file.clone();
        swapped[c0..c1].copy_from_slice(&file[c1..c1 + (c1 - c0)]);
        assert!(s.open_chunk(0, &swapped[c0..c1]).is_err());
    }
}
