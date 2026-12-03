// Voice notes in the browser: the same Rust code as the desktop and Android
// apps (crates/mellogram-voice, built to WebAssembly) moves the recorder's
// Opus packets from WebM into Ogg without re-encoding and packs Telegram's
// 5-bit waveform. No wasm-bindgen: a handful of plain exports.

/** Instantiates the module from bytes (tests) or a URL (the page). */
export async function loadVoiceCodec(source = new URL("./wasm/mellogram_voice.wasm", import.meta.url)) {
  const { instance } = source instanceof URL || typeof source === "string"
    ? await WebAssembly.instantiateStreaming(fetch(source), {})
    : await WebAssembly.instantiate(source, {});
  const x = instance.exports;
  const out = () => new Uint8Array(x.memory.buffer, x.mg_out_ptr(), x.mg_out_len()).slice();
  const withInput = (bytes, run) => {
    const ptr = x.mg_alloc(bytes.byteLength);
    try {
      new Uint8Array(x.memory.buffer, ptr, bytes.byteLength).set(bytes);
      return run(ptr, bytes.byteLength);
    } finally {
      x.mg_free(ptr, bytes.byteLength);
    }
  };
  return {
    /** WebM/Opus → { ogg: Uint8Array, duration: seconds }; throws with the reason. */
    webmToOgg(webm) {
      const duration = withInput(webm, (ptr, len) => x.mg_webm_to_ogg(ptr, len));
      const bytes = out();
      if (!duration) throw new Error(new TextDecoder().decode(bytes) || "the recording could not be converted");
      return { ogg: bytes, duration };
    },
    /** Loudness levels (any scale) → 100 values 0–31, as mtcute's `waveform` wants. */
    waveform(levels) {
      const floats = Float32Array.from(levels.length ? levels : [0]);
      withInput(new Uint8Array(floats.buffer), (ptr) => x.mg_pack_waveform(ptr, floats.length));
      return unpackWaveform(out()).slice(0, 100);
    },
  };
}

/** Telegram's packed waveform (5 bits per value, least-significant first) → values. */
export function unpackWaveform(packed) {
  const values = [];
  for (let i = 0; i < Math.floor((packed.length * 8) / 5); i++) {
    const bit = i * 5;
    const word = (packed[bit >> 3] ?? 0) | ((packed[(bit >> 3) + 1] ?? 0) << 8);
    values.push((word >> (bit & 7)) & 31);
  }
  return values;
}
