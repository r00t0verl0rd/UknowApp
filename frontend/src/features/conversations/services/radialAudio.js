// A real analyser of the native audio element. One shared AudioContext;
// no additional download, microphone permission or synthetic waveform.
let context;
const RAYS = 96;
const FFT = 2048;
const angles = Array.from({ length:RAYS }, (_, i) => {
  const angle = i * Math.PI * 2 / RAYS - Math.PI / 2;
  return [Math.cos(angle), Math.sin(angle)];
});
export function rmsLevel(samples) {
  let total = 0;
  for (const sample of samples) total += sample * sample;
  return samples.length ? Math.sqrt(total / samples.length) : 0;
}
export function spectrumBands(data, sampleRate, output) {
  // Log frequency spacing favors the speech range; interpolate neighboring
  // bins instead of making every bar jump between FFT samples.
  const min = 85, max = Math.min(8000, sampleRate / 2);
  for (let i = 0; i < output.length; i++) {
    // Symmetric low-to-high spectrum around the circle.
    const u = 1 - Math.abs(2 * i / output.length - 1);
    const bin = Math.min(data.length - 1, min * (max / min) ** u * data.length * 2 / sampleRate);
    const a = Math.floor(bin), t = bin - a;
    output[i] = ((data[a] || 0) * (1-t) + (data[Math.min(a+1,data.length-1)] || 0) * t) / 255;
  }
  return output;
}
export function attachRadialAudio(media, host) {
  if (!host) return { prime() {}, dispose() {} };
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const canvas = document.createElement("canvas");
  canvas.className = "chat-radial-audio-canvas";
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  if (!ctx) return { prime() {}, dispose() {} };
  const bins = new Uint8Array(FFT / 2), samples = new Float32Array(FFT);
  const target = new Float32Array(RAYS), bands = new Float32Array(RAYS);
  let source, analyser, pending, disposed = false, running = false, frame = 0;
  let last = 0, energy = 0, w = 0, h = 0, color = "#a78bfa";
  function paint() {
    if (!w || !h) return;
    ctx.clearRect(0,0,w,h);
    const extent = Math.min(w,h) / 2;
    const r = extent * (.55 + .07 * energy);
    const maxLength = extent * .32;
    ctx.save();
    ctx.translate(w/2,h/2);
    ctx.strokeStyle = color;
    ctx.globalAlpha = .24;
    ctx.lineWidth = Math.max(.7,extent*.012);
    ctx.beginPath(); ctx.arc(0,0,r*.86,0,Math.PI*2); ctx.stroke();
    ctx.globalAlpha = .86;
    ctx.lineCap = "round";
    ctx.lineWidth = Math.max(.65,Math.min(2.4,extent*.024));
    ctx.beginPath();
    for (let i = 0; i < RAYS; i++) {
      const [x,y] = angles[i];
      const length = extent*.035 + maxLength*bands[i];
      ctx.moveTo(x*r,y*r);
      ctx.lineTo(x*(r+length),y*(r+length));
    }
    ctx.stroke();
    ctx.restore();
  }
  function size() {
    w = host.clientWidth; h = host.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1,Math.round(w*dpr)), height = Math.max(1,Math.round(h*dpr));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.setTransform(width/w,0,0,height/h,0,0);
    color = getComputedStyle(host).color;
    paint();
  }
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(size) : null;
  const theme = new MutationObserver(size);
  function mount() {
    if (canvas.isConnected) return;
    host.append(canvas);
    observer?.observe(host);
    theme.observe(document.documentElement,{ attributes:true,attributeFilter:["data-theme"] });
    size();
  }
  function halt() {
    running = false;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
    energy = 0;
    bands.fill(0);
    host.removeAttribute("data-audio-running");
    host.setAttribute("data-audio-level","0");
    paint();
  }
  function tick(now) {
    frame = 0;
    if (!running || disposed) return;
    if (!analyser || context.state !== "running" || document.hidden || motion.matches ||
        media.paused || media.ended || media.seeking) { halt(); return; }
    if (now - last >= 1000/30 - 2) {
      last = now;
      analyser.getByteFrequencyData(bins);
      analyser.getFloatTimeDomainData(samples);
      const level = Math.min(1,rmsLevel(samples)*3);
      spectrumBands(bins, context.sampleRate, target);
      // Silence really is silence. No oscillator or random motion.
      const quiet = level < .008;
      energy += ((quiet ? 0 : level)-energy)*.28;
      for (let i=0;i<RAYS;i++) {
        const value = quiet ? 0 : target[i]*Math.min(1,level*3);
        bands[i] += (value-bands[i])*(value > bands[i] ? .55 : .22);
      }
      host.setAttribute("data-audio-level", level.toFixed(3));
      paint();
    }
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    if (disposed || !analyser || !context || context.state !== "running" || motion.matches ||
        document.hidden || media.paused || media.ended || media.seeking || media.readyState < 3) { halt(); return; }
    if (running) return;
    running = true;
    host.setAttribute("data-audio-running","");
    frame = requestAnimationFrame(tick);
  }
  function prime() {
    if (disposed) return;
    if (source) {
      if (context.state !== "running") void context.resume().then(sync).catch(() => {});
      else sync();
      return;
    }
    if (pending) return;
    // MediaElementAudioSource silences cross-origin media without CORS.
    // Leave those sources on native playback instead of risking their sound.
    try {
      if (new URL(media.currentSrc || media.src, location.href).origin !== location.origin) return;
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return;
      context ??= new Audio();
      const ready = context.state === "running" ? Promise.resolve() : context.resume();
      pending = ready.then(() => {
        if (disposed || context.state !== "running" || source) return;
        analyser = context.createAnalyser();
        analyser.fftSize = FFT;
        analyser.smoothingTimeConstant = .68;
        analyser.minDecibels = -85;
        analyser.maxDecibels = -20;
        source = context.createMediaElementSource(media);
        // Keep a direct audible route, with the analyser on a parallel tap.
        source.connect(context.destination);
        source.connect(analyser);
        context.addEventListener("statechange",sync);
        mount();
        sync();
      }).catch(() => { analyser = undefined; halt(); }).finally(() => { pending = undefined; });
    } catch { halt(); }
  }
  const play = () => { prime(); sync(); };
  const pauseEvents = ["pause","ended","waiting","seeking","emptied","error"];
  media.addEventListener("play",play);
  media.addEventListener("playing",play);
  media.addEventListener("seeked",sync);
  media.addEventListener("pointerdown",prime);
  media.addEventListener("keydown",prime);
  for (const event of pauseEvents) media.addEventListener(event,halt);
  document.addEventListener("visibilitychange",sync);
  motion.addEventListener("change",sync);
  return { prime, dispose() {
    if (disposed) return;
    disposed = true;
    halt();
    media.removeEventListener("play",play);
    media.removeEventListener("playing",play);
    media.removeEventListener("seeked",sync);
    media.removeEventListener("pointerdown",prime);
    media.removeEventListener("keydown",prime);
    for (const event of pauseEvents) media.removeEventListener(event,halt);
    document.removeEventListener("visibilitychange",sync);
    motion.removeEventListener("change",sync);
    observer?.disconnect();
    theme.disconnect();
    if (source) context.removeEventListener("statechange",sync);
    source?.disconnect();
    analyser?.disconnect();
    canvas.remove();
    host.removeAttribute("data-audio-level");
  } };
}
