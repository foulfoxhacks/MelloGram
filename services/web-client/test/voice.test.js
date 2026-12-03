// The browser voice-note path uses the same Rust remuxer as the apps; check
// the committed WebAssembly build converts a real Opus WebM into valid Ogg.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { loadVoiceCodec, unpackWaveform } from "../public/voice-codec.js";

const codec = await loadVoiceCodec(await readFile(new URL("../public/wasm/mellogram_voice.wasm", import.meta.url)));

test("WebM/Opus becomes an Ogg/Opus voice note", async () => {
  const webm = await readFile(new URL("./fixtures/voice.webm", import.meta.url));
  const { ogg, duration } = codec.webmToOgg(new Uint8Array(webm));
  assert.equal(duration, 3); // 2.5 s rounds to the nearest second
  assert.equal(new TextDecoder().decode(ogg.subarray(0, 4)), "OggS");
  assert.equal(new TextDecoder().decode(ogg.subarray(28, 36)), "OpusHead");
  assert.equal(ogg[5], 0x02, "first page is beginning-of-stream");
  // The last page carries the end-of-stream flag.
  const last = Buffer.from(ogg).lastIndexOf("OggS");
  assert.equal(ogg[last + 5], 0x04);
});

test("bad input is refused with a reason", () => {
  assert.throws(() => codec.webmToOgg(new Uint8Array([1, 2, 3, 4])), /not a WebM file|incomplete/);
});

test("waveform is 100 values from 0 to 31 scaled to the peak", () => {
  const levels = Array.from({ length: 400 }, (_, i) => Math.abs(Math.sin(i / 20)));
  const wave = codec.waveform(levels);
  assert.equal(wave.length, 100);
  assert.equal(Math.max(...wave), 31);
  assert.ok(wave.every((v) => Number.isInteger(v) && v >= 0 && v <= 31));
  assert.deepEqual(codec.waveform([]), Array(100).fill(0));
  assert.deepEqual(unpackWaveform(new Uint8Array([0b00011111])).slice(0, 1), [31]);
});
