import test from "node:test";
import assert from "node:assert/strict";
import { rmsLevel, spectrumBands, visualBand, frequencyEnergy } from "./radialAudio.js";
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

test("quiet speech receives gain but silence cannot generate a waveform", () => {
  assert.equal(visualBand(1,0),0);
  assert.ok(visualBand(.4,.1)>.4);
  assert.equal(visualBand(1,1),1);
});
test("color energy follows the real low, mid and high spectrum", () => {
  const b = new Float32Array(72);
  b[0]=1;
  assert.ok(frequencyEnergy(b)[0]>0);
  assert.equal(frequencyEnergy(b)[1],0);
  b.fill(0); b[36]=1;
  assert.equal(frequencyEnergy(b)[0],0);
  assert.ok(frequencyEnergy(b)[2]>0);
});

import { formatAudioTime } from "./audioTransport.js";
test("audio clock handles metadata, minutes and hours",()=>{
  assert.equal(formatAudioTime(NaN),"--:--");
  assert.equal(formatAudioTime(0),"00:00");
  assert.equal(formatAudioTime(65.9),"01:05");
  assert.equal(formatAudioTime(3661),"1:01:01");
});
