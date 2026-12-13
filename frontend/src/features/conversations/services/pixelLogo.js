// One cached GPU pipeline, one visible canvas, one draw call. Native photos
// and the nearest-neighbor fallback remain available if WebGL is unavailable.
export const PIXEL_CANVAS_START = 12;
export const LOGO_START = 30;
export const LOGO_FULL = 44;
const LOGO_MAX_OPACITY = 0.5;
export const MAX_RENDER_PIXELS = 550000;
const LOGO_SIZE = 1024;
const FPS = 30;
const FRAME_MS = 1000 / FPS;
export function advanceLogoTime(elapsed, previous, now) {
  return previous == null ? elapsed : elapsed + Math.min(FRAME_MS, Math.max(0, now - previous));
}

export function logoOpacity(size) {
  const t = Math.max(0, Math.min(1, (size - LOGO_START) / (LOGO_FULL - LOGO_START)));
  return LOGO_MAX_OPACITY * t * t * (3 - 2 * t);
}

export function visiblePhotoCrop(nw, nh, { w, h, x, y, size }) {
  if (![nw, nh, w, h, x, y, size].every(Number.isFinite) ||
      Math.min(nw, nh, w, h, size) <= 0) return null;
  const left = (w - nw * size) / 2 + x;
  const top = (h - nh * size) / 2 + y;
  const sx = Math.max(0, Math.floor(-left / size));
  const sy = Math.max(0, Math.floor(-top / size));
  const ex = Math.min(nw, Math.ceil((w - left) / size));
  const ey = Math.min(nh, Math.ceil((h - top) / size));
  return ex > sx && ey > sy ? { sx, sy, ex, ey, left, top } : null;
}
export function paddedPhotoCrop(bounds, nw, nh) {
  // Pan and zoom within this region only change uniforms, not textures.
  const padX = Math.max(8, Math.ceil((bounds.ex - bounds.sx) / 2));
  const padY = Math.max(8, Math.ceil((bounds.ey - bounds.sy) / 2));
  return {
    sx:Math.max(0, bounds.sx - padX), sy:Math.max(0, bounds.sy - padY),
    ex:Math.min(nw, bounds.ex + padX), ey:Math.min(nh, bounds.ey + padY),
  };
}
export function renderBuffer(w, h, dpr = 1, limit = 4096) {
  const ratio = Math.min(dpr, 1.25, Math.sqrt(MAX_RENDER_PIXELS / (w * h)), limit / Math.max(w, h));
  return { width:Math.max(1, Math.floor(w * ratio)), height:Math.max(1, Math.floor(h * ratio)) };
}
export function logoMotion(seconds, reduced = false) {
  const angle = reduced ? 0 : (seconds % 8) * Math.PI / 4;
  return { c:Math.cos(angle), s:Math.sin(angle),
    pulse:reduced ? 0 : .025 * Math.cos((seconds % 3) * Math.PI * 2 / 3) };
}

const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  uv = vec2(p.x, 1.0 - p.y);
}`;
const fragment = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D photo, logo;
uniform vec4 region, clipRect;
uniform vec2 seed, cropSize, rotation, viewport;
uniform vec3 surfaceColor;
uniform float pulse, strength, lod, radius;
out vec4 color;
void main() {
  vec2 p = region.xy + uv * region.zw;
  vec2 cell = floor(p);
  if (any(lessThan(cell, vec2(0.0))) || any(greaterThanEqual(cell, cropSize))) {
    color = vec4(0.0); return;
  }
  vec2 screen = uv * viewport;
  if (any(lessThan(screen, clipRect.xy)) || any(greaterThan(screen, clipRect.zw))) {
    color = vec4(0.0); return;
  }
  if (radius > 0.0) {
    vec2 d = max(max(clipRect.xy + radius - screen, screen - clipRect.zw + radius), vec2(0.0));
    if (dot(d,d) > radius * radius) { color = vec4(0.0); return; }
  }
  // Exact source pixel, no texture interpolation at any fractional zoom.
  vec4 pixel = texelFetch(photo, ivec2(cell), 0);
  vec3 rgb = mix(surfaceColor, pixel.rgb, pixel.a);
  if (strength > 0.0) {
    float direction = 1.0 - 2.0 * mod(cell.x + cell.y + seed.x + seed.y, 2.0);
    float stampScale = 0.725 + direction * pulse;
    vec2 q = (fract(p) - 0.5) / stampScale;
    float c = rotation.x, s = direction * rotation.y;
    vec2 coord = mat2(c, -s, s, c) * q + 0.5;
    vec4 mark = textureLod(logo, coord, lod);
    float inside = step(0.0, coord.x) * step(coord.x, 1.0) *
                   step(0.0, coord.y) * step(coord.y, 1.0);
    rgb = mix(rgb, mark.rgb, mark.a * inside * strength * pixel.a);
  }
  color = vec4(rgb, 1.0);
}`;

let logoPromise, pipelinePromise;
export function preparePixelLogo() {
  if (!logoPromise) {
    logoPromise = new Promise((resolve, reject) => {
      const logo = new Image(LOGO_SIZE, LOGO_SIZE);
      logo.onerror = reject;
      logo.onload = () => {
        try {
          const stamp = document.createElement("canvas");
          stamp.width = stamp.height = LOGO_SIZE;
          stamp.getContext("2d").drawImage(logo, 0, 0, LOGO_SIZE, LOGO_SIZE);
          resolve(stamp);
        } catch (error) { reject(error); }
      };
      // The test deployment's gray branding must not affect the easter egg.
      logo.src = "/pixel-logo.svg";
    }).catch(error => { logoPromise = undefined; throw error; });
  }
  return logoPromise;
}
const idle = () => new Promise(resolve => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(resolve, { timeout:500 });
  else setTimeout(resolve, 0);
});
async function makePipeline(stamp) {
  const canvas = document.createElement("canvas");
  canvas.className = "chat-pixel-logo-surface";
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = canvas.height = 1;
  const gl = canvas.getContext("webgl2", {
    antialias:false, depth:false, stencil:false, alpha:true,
    premultipliedAlpha:false, powerPreference:"low-power",
  });
  if (!gl) return null;
  try {
    const program = gl.createProgram();
    const shaders = [];
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      shaders.push(shader);
    }
    gl.linkProgram(program);
    const parallel = gl.getExtension("KHR_parallel_shader_compile");
    if (parallel) {
      // Avoid synchronously waiting on the driver's shader compiler.
      while (!gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)) {
        if (gl.isContextLost()) throw Error("WebGL context lost");
        await new Promise(resolve => setTimeout(resolve, 16));
      }
    }
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    for (const shader of shaders) { gl.detachShader(program, shader); gl.deleteShader(shader); }
    gl.useProgram(program);
    const locations = Object.fromEntries([
      "photo","logo","region","clipRect","seed","cropSize","rotation","viewport",
      "surfaceColor","pulse","strength","lod","radius",
    ].map(name => [name, gl.getUniformLocation(program, name)]));
    function texture(unit, name, min, mag) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(locations[name], unit);
      return tex;
    }
    const photoTexture = texture(0, "photo", gl.NEAREST, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    texture(1, "logo", gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stamp);
    gl.generateMipmap(gl.TEXTURE_2D);
    // Warm the actual logo branch, not just the photo-only branch.
    gl.uniform4f(locations.region, 0, 0, 1, 1);
    gl.uniform4f(locations.clipRect, 0, 0, 1, 1);
    gl.uniform2f(locations.cropSize, 1, 1);
    gl.uniform2f(locations.viewport, 1, 1);
    gl.uniform2f(locations.rotation, 1, 0);
    gl.uniform1f(locations.strength, 1);
    gl.viewport(0, 0, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const pipeline = { canvas, gl, locations, photoTexture,
      tw:256, th:256, maxTexture:gl.getParameter(gl.MAX_TEXTURE_SIZE),
      maxBuffer:Math.min(...gl.getParameter(gl.MAX_VIEWPORT_DIMS)), owner:null, lost:false };
    canvas.addEventListener("webglcontextlost", event => {
      event.preventDefault();
      pipeline.lost = true;
      pipelinePromise = undefined;
      pipeline.owner?.lost();
    });
    return pipeline;
  } catch {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return null;
  }
}
function warmPipeline() {
  // Keep the program and uploaded logo in ONE context across photo opens.
  if (!pipelinePromise) pipelinePromise = preparePixelLogo().then(async stamp => {
    await idle();
    return makePipeline(stamp);
  }).catch(() => null);
  return pipelinePromise;
}

export function createPixelLogo(surface, image, onReady) {
  const root = document.documentElement;
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const crop = document.createElement("canvas");
  const ctx = crop.getContext("2d");
  let gpu, region, view, disposed = false, failed = false, frame = 0;
  let active = false, strength = 0, nextDraw = 0, previousDraw = null, elapsed = 0;
  let background = [0,0,0], outline = 0, corner = 0;
  let preparedSize = "";
  const token = { lost() {
    failed = true; hide(); onReady?.();
  } };
  const cancel = () => { if (frame) cancelAnimationFrame(frame); frame = 0; };
  function hide() {
    cancel();
    active = false;
    previousDraw = null;
    nextDraw = 0;
    if (gpu?.owner === token) gpu.canvas.remove();
  }
  function appearance() {
    const style = getComputedStyle(image);
    outline = parseFloat(style.outlineWidth) || 0;
    corner = parseFloat(style.borderTopLeftRadius) || 0;
    const values = getComputedStyle(root).backgroundColor.match(/[\d.]+/g);
    if (values?.length >= 3) background = values.slice(0,3).map(n => Number(n) / 255);
  }
  function resizeBuffer() {
    if (!gpu || !view || !(view.w > 0 && view.h > 0)) return;
    const { canvas, gl, maxBuffer } = gpu;
    const { width, height } = renderBuffer(view.w, view.h, window.devicePixelRatio || 1, maxBuffer);
    const key = width + ":" + height;
    if (preparedSize !== key || canvas.width !== width || canvas.height !== height) {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      gl.viewport(0, 0, width, height);
      preparedSize = key;
    }
  }
  function upload(bounds) {
    const { gl, maxTexture, photoTexture } = gpu;
    if (region && region.sx <= bounds.sx && region.sy <= bounds.sy &&
        region.ex >= bounds.ex && region.ey >= bounds.ey) return;
    if (!ctx) throw Error("Photo crop unavailable");
    const nw = image.naturalWidth, nh = image.naturalHeight;
    let next = paddedPhotoCrop(bounds, nw, nh);
    if (next.ex - next.sx > maxTexture || next.ey - next.sy > maxTexture) next = bounds;
    const w = next.ex - next.sx, h = next.ey - next.sy;
    if (w > maxTexture || h > maxTexture) throw Error("Photo crop exceeds GPU limits");
    if (crop.width !== w) crop.width = w;
    if (crop.height !== h) crop.height = h;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(image, next.sx, next.sy, w, h, 0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, photoTexture);
    if (w > gpu.tw || h > gpu.th) {
      gpu.tw = Math.min(maxTexture, Math.max(gpu.tw, 2 ** Math.ceil(Math.log2(w))));
      gpu.th = Math.min(maxTexture, Math.max(gpu.th, 2 ** Math.ceil(Math.log2(h))));
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gpu.tw, gpu.th, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, crop);
    region = next;
  }
  function draw(now) {
    if (!active || disposed || document.hidden || !gpu || gpu.lost) return;
    if (!motion.matches && strength > 0) {
      elapsed = advanceLogoTime(elapsed, previousDraw, now);
      previousDraw = now;
    } else previousDraw = null;
    const { c, s, pulse } = logoMotion(elapsed / 1000, motion.matches);
    const { gl, locations:l } = gpu;
    gl.uniform2f(l.rotation, c, s);
    gl.uniform1f(l.pulse, pulse);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function animate(now) {
    frame = 0;
    if (!active || disposed || document.hidden || strength <= 0) {
      previousDraw = null; nextDraw = 0; return;
    }
    if (motion.matches) {
      // Paint the static frame even if the media-query change event is
      // delivered after this animation callback.
      draw(now);
      previousDraw = null; nextDraw = 0; return;
    }
    if (now >= nextDraw - 2) {
      draw(now);
      // Use a stable 30fps deadline rather than a threshold from the last
      // callback (which can alternate 33ms and 50ms on a 60Hz display).
      nextDraw += FRAME_MS;
      if (nextDraw <= now) nextDraw = now + FRAME_MS;
    }
    frame = requestAnimationFrame(animate);
  }
  function refresh() {
    if (!active || document.hidden) {
      cancel(); previousDraw = null; nextDraw = 0; return;
    }
    const now = performance.now();
    draw(now);
    if (!motion.matches && strength > 0) {
      if (!frame) {
        nextDraw = now + FRAME_MS;
        frame = requestAnimationFrame(animate);
      }
    } else { cancel(); nextDraw = 0; }
  }
  function update(next) {
    view = next;
    if (disposed || failed || !gpu || gpu.lost || gpu.owner !== token) return false;
    resizeBuffer(); // Allocate before the easter egg becomes visible.
    if (!(next.size >= PIXEL_CANVAS_START) || !image.naturalWidth) { hide(); return false; }
    const bounds = visiblePhotoCrop(image.naturalWidth, image.naturalHeight, next);
    if (!bounds) { hide(); return false; }
    try {
      upload(bounds);
      const { w, h, size, borderScale = 1 } = next;
      const { gl, canvas, locations:l } = gpu;
      strength = logoOpacity(size);
      const inset = outline * borderScale;
      const left = bounds.left + inset, top = bounds.top + inset;
      const right = bounds.left + image.naturalWidth * size - inset;
      const bottom = bounds.top + image.naturalHeight * size - inset;
      const radius = Math.max(0, Math.min(corner * borderScale - inset, (right-left)/2, (bottom-top)/2));
      gl.uniform4f(l.region, -bounds.left / size - region.sx, -bounds.top / size - region.sy, w / size, h / size);
      gl.uniform2f(l.seed, region.sx, region.sy);
      gl.uniform2f(l.cropSize, region.ex - region.sx, region.ey - region.sy);
      gl.uniform2f(l.viewport, w, h);
      gl.uniform4f(l.clipRect, left, top, right, bottom);
      gl.uniform1f(l.radius, radius);
      gl.uniform3f(l.surfaceColor, ...background);
      gl.uniform1f(l.strength, strength);
      gl.uniform1f(l.lod, Math.max(0, Math.log2(LOGO_SIZE / (.70 * size * Math.min(canvas.width/w, canvas.height/h)))));
      active = true;
      if (!canvas.isConnected) surface.append(canvas);
      // Zoom updates already arrive from a single requestAnimationFrame.
      // Draw the new coordinates now; never restart the GPU pipeline on zoom.
      refresh();
      return true;
    } catch {
      failed = true; hide(); return false;
    }
  }
  const theme = new MutationObserver(() => {
    appearance();
    if (view && active) update(view);
  });
  theme.observe(root, { attributes:true, attributeFilter:["data-theme"] });
  document.addEventListener("visibilitychange", refresh);
  motion.addEventListener("change", refresh);
  warmPipeline().then(pipeline => {
    if (disposed) return;
    if (!pipeline || pipeline.lost || pipeline.owner) { failed = true; return; }
    gpu = pipeline;
    gpu.owner = token;
    appearance();
    if (view) resizeBuffer();
    onReady?.();
  }).catch(() => { failed = true; });
  return { update, suspend() { view = null; hide(); }, dispose() {
    if (disposed) return;
    disposed = true;
    hide();
    if (gpu?.owner === token) gpu.owner = null;
    theme.disconnect();
    document.removeEventListener("visibilitychange", refresh);
    motion.removeEventListener("change", refresh);
    crop.width = crop.height = 0;
  } };
}
