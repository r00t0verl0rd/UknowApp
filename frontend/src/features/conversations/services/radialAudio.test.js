import test from "node:test";
import assert from "node:assert/strict";
import { rmsLevel, spectrumBands } from "./radialAudio.js";
test("silence is zero and amplitude is measured from the real signal", () => {
  assert.equal(rmsLevel(new Float32Array(16)),0);
  assert.equal(rmsLevel(Float32Array.of(.5,-.5,.5,-.5)),.5);
});
test("radial spectrum follows FFT bands, not playback time", () => {
  const bins = new Uint8Array(1024), output = new Float32Array(96);
  spectrumBands(bins,48000,output);
  assert.ok(output.every(v => v===0));
  bins.fill(255,10,40);
  spectrumBands(bins,48000,output);
  assert.ok(output.some(v=>v>.9));
  assert.ok(output.some(v=>v===0));
  assert.equal(output[24],output[72]);
});
