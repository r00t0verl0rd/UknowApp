// A real analyser of the native audio element. One shared AudioContext;
// no additional download, microphone permission or synthetic waveform.
let context;
const RAYS = 80;
const PALETTES = {
  // Original Uknow red #f73031, violet #42288d, lilac #c499ff.
  // Lift deep violet on dark surfaces for legibility.
  dark:[[146,100,230],[196,153,255],[247,48,49]],
  light:[[66,40,141],[157,99,214],[221,39,48]],
};
const rgb = c => "rgb(" + c.map(Math.round).join(",") + ")";
const mix = (a,b,t) => a.map((v,i)=>v+(b[i]-v)*t);
const typeFor = u => u < .38 ? 0 : u < .76 ? 1 : 2;
const idleShape = Array.from({length:RAYS},(_,i)=>{
  const angle = i*Math.PI*2/RAYS;
  return .25+.48*Math.pow(Math.sin(angle*5),2)+.18*Math.pow(Math.cos(angle*9),2);
});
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
// Gain compression makes quiet speech visible while retaining exact silence.
export function visualBand(value, level) {
  return level < .008 ? 0 : Math.min(1, Math.pow(Math.max(0,value),.55)*Math.min(1,Math.sqrt(level)*3.2));
}
export function frequencyEnergy(bands) {
  const sums = [0,0,0], counts = [0,0,0];
  for (let i=0;i<bands.length;i++) {
    const type = typeFor(1-Math.abs(2*i/bands.length-1));
    sums[type] += bands[i]*bands[i];
    counts[type]++;
  }
  return sums.map((v,i)=>Math.sqrt(v/Math.max(1,counts[i])));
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
  let last = 0, energy = 0, w = 0, h = 0, palette = PALETTES.dark;
  let previousEnergy = 0, lastPulse = -Infinity, pulseIndex = 0, phase = 0, heat = 0;
  let waveColor = [196,153,255];
  const pulses = Array.from({length:3},()=>({age:2, strength:0,color:[196,153,255]}));
  function paint() {
    if (!w || !h) return;
    ctx.clearRect(0,0,w,h);
    const extent = Math.min(w,h) / 2;
    const idle = !running;
    const e = idle ? .22 : energy;
    const r = extent * (.40 + .035*e);
    const core = extent * .38;
    const accent = idle ? palette[1] : waveColor;
    const dark = palette === PALETTES.dark;
    const orange = dark ? [255,129,46] : [207,83,15];
    const gold = dark ? [255,209,132] : [191,117,24];
    const warmth = idle ? .42 : heat;
    ctx.save();
    ctx.translate(w/2,h/2);
    // One spatial gradient per frame. Spectral balance steers the hue,
    // while actual RMS energy controls the warm orange/gold highlights.
    const g = ctx.createLinearGradient(-extent*.8,extent*.72,extent*.8,-extent*.72);
    const stops = [palette[0],palette[1],mix(palette[1],palette[2],.54),palette[2],
      mix(palette[2],orange,.65+warmth*.35),mix(orange,gold,.4+warmth*.6)];
    for (let i=0;i<stops.length;i++) {
      const c = idle ? stops[i] : mix(stops[i],accent,.16*(1-warmth));
      g.addColorStop(i/(stops.length-1),rgb(c));
    }
    ctx.strokeStyle = g;
    // Dashed cybernetic orbits. Their phase advances only on audible input.
    for (let j=0;j<3;j++) {
      ctx.globalAlpha = [.38,.64,.24][j];
      ctx.lineWidth = Math.max(.65,extent*(j===1?.017:.009));
      ctx.setLineDash((j===1?[.29,.10,.07,.10]:[.018,.055]).map(v=>Math.max(1,v*extent)));
      ctx.lineDashOffset = phase*extent*(j%2?.13:-.09);
      ctx.beginPath();ctx.arc(0,0,extent*(.82+j*.062),0,Math.PI*2);ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const pulse of pulses) {
      if (pulse.age >= 1) continue;
      ctx.globalAlpha = (1-pulse.age)*(.25+.55*pulse.strength);
      ctx.strokeStyle = rgb(mix(pulse.color,orange,pulse.strength*.55));
      ctx.lineWidth = Math.max(.8,extent*.015);
      ctx.beginPath();ctx.arc(0,0,extent*(.63+.34*pulse.age),0,Math.PI*2);ctx.stroke();
    }
    // Long digital rays drawn as one batched dashed path, not DOM elements.
    ctx.strokeStyle = g;
    ctx.globalAlpha = idle ? .87 : .98;
    ctx.lineCap = "butt";
    ctx.lineWidth = Math.max(.8,Math.min(3,extent*.024));
    ctx.setLineDash([Math.max(2,extent*.057),Math.max(1,extent*.024)]);
    ctx.beginPath();
    for (let i=0;i<RAYS;i++) {
      const [x,y] = angles[i];
      const value = idle ? idleShape[i] : bands[i];
      const length = extent*(.12+.32*value+.065*e);
      ctx.moveTo(x*r,y*r);
      ctx.lineTo(x*(r+length),y*(r+length));
    }
    ctx.stroke();
    ctx.setLineDash([]);
    // Petal-shaped Uknow core around the real central Play/Pause button.
    ctx.globalAlpha = .16+.18*e;
    const glow = ctx.createRadialGradient(0,0,0,0,0,core);
    glow.addColorStop(0,rgb(accent));glow.addColorStop(1,"rgba(0,0,0,0)");
    ctx.fillStyle = glow;
    ctx.beginPath();ctx.arc(0,0,core,0,Math.PI*2);ctx.fill();
    for (let layer=0;layer<3;layer++) {
      ctx.globalAlpha = .7+.09*layer;
      ctx.strokeStyle = g;
      ctx.lineWidth = Math.max(.8,extent*.014);
      ctx.beginPath();
      for (let i=0;i<=RAYS;i++) {
        const j=i%RAYS, [x,y]=angles[j];
        const v=idle?idleShape[j]:bands[j];
        const petal = Math.cos(j*2*Math.PI/RAYS*8+layer*.8+phase*.18);
        const radius = core*(.63+layer*.14+petal*(.085+.04*e)+.12*v);
        if (i===0) ctx.moveTo(x*radius,y*radius);
        else ctx.lineTo(x*radius,y*radius);
      }
      ctx.closePath();ctx.stroke();
    }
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
    palette = document.documentElement.dataset.theme?.startsWith("dark") ? PALETTES.dark : PALETTES.light;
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
    previousEnergy = 0;
    heat = 0;
    phase = 0;
    lastPulse = -Infinity;
    for (const pulse of pulses) pulse.age = 2;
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
      const dt = last ? Math.min(.1,(now-last)/1000) : 1/30;
      last = now;
      analyser.getByteFrequencyData(bins);
      analyser.getFloatTimeDomainData(samples);
      const level = Math.min(1,rmsLevel(samples)*3);
      spectrumBands(bins, context.sampleRate, target);
      // Silence really is silence. No oscillator or random motion.
      const quiet = level < .008;
      const loudness = quiet ? 0 : Math.min(1,Math.sqrt(level)*1.25);
      energy += (loudness-energy)*(loudness > energy ? .48 : .19);
      for (let i=0;i<RAYS;i++) {
        // The real broadband envelope adds readable motion to the spectrum,
        // including speech with energy concentrated in a few FFT bins.
        const value = quiet ? 0 : Math.min(1,visualBand(target[i],level)*.78+loudness*.22);
        bands[i] += (value-bands[i])*(value > bands[i] ? .65 : .26);
      }
      const weights = frequencyEnergy(target);
      const total = weights[0]+weights[1]+weights[2];
      const warmth = quiet ? 0 : Math.min(1,loudness*(.7+.3*(weights[2]/Math.max(.001,total))));
      heat += (warmth-heat)*.18;
      if (!quiet) phase += dt*energy*5;
      if (!quiet && total>0) {
        const desired = [0,1,2].map(channel=>
          weights.reduce((sum,v,i)=>sum+v*palette[i][channel],0)/total);
        waveColor = mix(waveColor,desired,.18);
      }
      for (const pulse of pulses) pulse.age += dt/.7;
      if (!quiet && loudness > .22 && loudness-previousEnergy > .055 && now-lastPulse>240) {
        const pulse = pulses[pulseIndex++ % pulses.length];
        pulse.age = 0; pulse.strength = loudness; pulse.color = waveColor.slice();
        lastPulse = now;
      }
      previousEnergy += (loudness-previousEnergy)*.22;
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
    waveColor = palette[1].slice();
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
