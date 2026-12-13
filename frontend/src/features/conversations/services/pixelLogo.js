// One triangle covers the visible area. The photo texture contains only the
// visible source pixels, so even a panorama fits on a mobile GPU.
const FPS = 30;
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
uniform vec4 region;
uniform vec2 seed, rotation;
uniform float pulse, strength, baseScale;
out vec4 color;
void main() {
  vec2 p = region.xy + uv * region.zw;
  vec2 cell = floor(p);
  vec4 pixel = texelFetch(photo, ivec2(cell), 0);
  vec2 source = cell + seed;
  float direction = 1.0 - 2.0 * mod(source.x + source.y, 2.0);
  // Neighbors breathe in opposite phases: 46% to 98% of a cell.
  // Rotation and pulse are calculated only once per frame on the CPU.
  float stampScale = baseScale + direction * pulse;
  vec2 q = (fract(p) - 0.5) / stampScale;
  float c = rotation.x, s = direction * rotation.y;
  vec2 coord = mat2(c, -s, s, c) * q + 0.5;
  float aa = max(length(dFdx(p)), length(dFdy(p)));
  float lod = log2(max(1.0, float(textureSize(logo, 0).x) * aa / stampScale));
  vec4 mark = textureLod(logo, coord, lod);
  mark.a *= step(0.0, coord.x) * step(coord.x, 1.0) *
            step(0.0, coord.y) * step(coord.y, 1.0);
  color = vec4(mix(pixel.rgb, mark.rgb, mark.a * strength), pixel.a);
}`;

// Decode and rasterize the tiny brand asset once, ahead of the secret zoom.
// No WebGL context is allocated until the effect actually becomes visible.
const logoSize = 512;
let preparedLogo;
export function preparePixelLogo() {
  if (!preparedLogo) {
    preparedLogo = new Promise((resolve, reject) => {
      const logo = new Image(logoSize, logoSize);
      logo.onerror = reject;
      logo.onload = () => {
        try {
          const stamp = document.createElement("canvas");
          stamp.width = stamp.height = logoSize;
          stamp.getContext("2d").drawImage(logo, 0, 0, logoSize, logoSize);
          resolve(stamp);
        } catch (error) { reject(error); }
      };
      logo.src = "/logo-main.svg";
    }).catch(error => { preparedLogo = undefined; throw error; });
  }
  return preparedLogo;
}

function programFor(gl) {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  return program;
}

export function createPixelLogo(surface, image) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  const gl = canvas.getContext("webgl2", {
    antialias: false, depth: false, stencil: false, premultipliedAlpha: false, powerPreference: "low-power",
  });
  if (!gl) return null;
  const crop = document.createElement("canvas");
  const ctx = crop.getContext("2d");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0, last = -Infinity, disposed = false, ready = false, view, previous;
  let startedAt;
  let locations;
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    document.removeEventListener("visibilitychange", refresh);
    motion.removeEventListener("change", refresh);
    canvas.removeEventListener("webglcontextlost", dispose);
    canvas.remove();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  function draw(now) {
    frame = 0;
    if (disposed || document.hidden || !view || !ready) return;
    // Keep input redraws responsive, but advance the animation at the target frame rate.
    const tick = Math.floor(now * FPS / 1000);
    if (tick !== last) {
      startedAt ??= tick;
      const elapsed = (tick - startedAt) / FPS;
      const angle = motion.matches ? 0 : (elapsed % 8) * 2 * Math.PI / 8;
      // A 3-second cycle alternates big/small neighbors, without flashing.
      const pulse = motion.matches ? 0 : -0.26 * Math.cos((elapsed % 3) * 2 * Math.PI / 3);
      gl.uniform2f(locations.rotation, Math.cos(angle), Math.sin(angle));
      gl.uniform1f(locations.pulse, pulse);
      gl.uniform1f(locations.baseScale, motion.matches ? 0.88 : 0.72);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      last = tick;
    }
    if (!motion.matches) frame = requestAnimationFrame(draw);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    last = -Infinity;
    draw(performance.now());
  }
  function texture(unit, name, filter) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(locations[name], unit);
  }
  function update(next) {
    view = next;
    if (disposed || !ready) return;
    try {
      const { w, h, x, y, size, strength } = view;
      const left = Math.max(0, (w - image.naturalWidth * size) / 2 + x);
      const top = Math.max(0, (h - image.naturalHeight * size) / 2 + y);
      const width = Math.min(w, image.naturalWidth * size);
      const height = Math.min(h, image.naturalHeight * size);
      const u = Math.max(0, image.naturalWidth / 2 - (width / 2 + x) / size);
      const v = Math.max(0, image.naturalHeight / 2 - (height / 2 + y) / size);
      const sx = Math.floor(u), sy = Math.floor(v);
      const sw = Math.ceil(u + width / size) - sx, sh = Math.ceil(v + height / size) - sy;
      const key = [sx, sy, sw, sh].join();
      if (key !== previous) {
        crop.width = sw;
        crop.height = sh;
        ctx.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
        gl.activeTexture(gl.TEXTURE0);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, crop);
        previous = key;
      }
      // Cap the drawing buffer independently of device pixel density.
      const ratio = Math.min(devicePixelRatio, 1.5, Math.sqrt(600000 / (width * height)));
      const cw = Math.max(1, Math.round(width * ratio)), ch = Math.max(1, Math.round(height * ratio));
      if (canvas.width !== cw) canvas.width = cw;
      if (canvas.height !== ch) canvas.height = ch;
      Object.assign(canvas.style, { left:left+"px", top:top+"px", width:width+"px", height:height+"px" });
      gl.viewport(0, 0, cw, ch);
      gl.uniform4f(locations.region, u - sx, v - sy, width / size, height / size);
      gl.uniform2f(locations.seed, sx, sy);
      gl.uniform1f(locations.strength, strength * strength * (3 - 2 * strength));
      if (!canvas.isConnected) surface.append(canvas);
      refresh();
    } catch { dispose(); }
  }
  try {
    const program = programFor(gl);
    locations = Object.fromEntries(["photo", "logo", "region", "seed", "rotation", "strength", "pulse", "baseScale"]
      .map(name => [name, gl.getUniformLocation(program, name)]));
    texture(0, "photo", gl.NEAREST);
    texture(1, "logo", gl.LINEAR);
    document.addEventListener("visibilitychange", refresh);
    motion.addEventListener("change", refresh);
    canvas.addEventListener("webglcontextlost", dispose);
    preparePixelLogo().then(stamp => {
      if (disposed) return;
      try {
        gl.activeTexture(gl.TEXTURE1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stamp);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        ready = true;
        if (view) update(view);
      } catch { dispose(); }
    }).catch(dispose);
    return { update, dispose };
  } catch {
    dispose();
    return null;
  }
}
