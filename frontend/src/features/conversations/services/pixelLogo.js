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
uniform vec2 seed;
uniform float angle, strength, animated;
out vec4 color;

// A shared edge ID makes each arc continuous across the two adjacent cells,
// even when the visible source crop moves during a pan.
float edgeSeed(vec2 edge) {
  return fract(dot(mod(edge, 127.0), vec2(0.75487766, 0.56984029)));
}
float discharge(float t, float across, vec2 edge, float axis, float aa) {
  float id = edgeSeed(edge + vec2(17.0 * axis, 31.0 * axis));
  float wave = 0.5 + 0.5 * cos(angle * 2.0 - dot(edge, vec2(0.42, 0.33)));
  // A slow wave selects sparse links; each fades in and out, never strobes.
  float envelope = smoothstep(0.63, 0.94, wave) * smoothstep(0.22, 0.55, id);
  float zig = 0.050 * sin(31.4159265 * t + 6.2831853 * id + angle * 3.0)
            + 0.024 * sin(69.1150384 * t - angle * 2.0 + id * 4.0);
  zig *= sin(3.14159265 * t);
  float distanceToArc = abs(across - zig);
  float core = 1.0 - smoothstep(0.010, 0.021 + aa, distanceToArc);
  float glow = 1.0 - smoothstep(0.018, 0.105 + aa, distanceToArc);
  return envelope * (0.62 * core + 0.30 * glow);
}

void main() {
  vec2 p = region.xy + uv * region.zw;
  vec2 cell = floor(p);
  vec4 pixel = texelFetch(photo, ivec2(cell), 0);
  vec2 q = fract(p) - 0.5;
  // Anchor parity and the travelling pulse to the source image, not screen.
  vec2 source = cell + seed;
  float direction = 1.0 - 2.0 * mod(source.x + source.y, 2.0);
  float phase = direction * angle;
  float wave = 0.5 + 0.5 * cos(angle * 2.0 - dot(source, vec2(0.42, 0.33)));
  float breath = 0.5 + 0.5 * sin(angle * 3.0 - dot(source, vec2(0.21, 0.17)));
  // Positive phase is clockwise in the image's downward-Y coordinates.
  // Clockwise logos contract, counterclockwise expand; never cross tile bounds.
  float stampScale = mix(0.88, 0.88 - direction * (0.085 + 0.035 * breath), animated);
  float c = cos(phase), s = sin(phase);
  vec2 coord = mat2(c, -s, s, c) * (q / stampScale) + 0.5;
  // Explicit LOD avoids blurred edges at the discontinuities between cells.
  float aa = max(length(dFdx(p)), length(dFdy(p)));
  float lod = log2(max(1.0, float(textureSize(logo, 0).x) * aa / stampScale));
  vec4 mark = textureLod(logo, coord, lod);
  mark.a *= step(0.0, coord.x) * step(coord.x, 1.0) *
            step(0.0, coord.y) * step(coord.y, 1.0);
  vec3 field = pixel.rgb;
  if (animated > 0.5 && aa < 0.065) {
    // Each fragment evaluates only its nearest horizontal and vertical link.
    // The branch skips tiny cells, where electrical detail would alias.
    vec2 hEdge = source + vec2(step(0.0, q.x), 0.0);
    vec2 vEdge = source + vec2(0.0, step(0.0, q.y));
    float horizontal = discharge(q.x < 0.0 ? q.x + 1.0 : q.x, q.y, hEdge, 0.0, aa);
    float vertical = discharge(q.y < 0.0 ? q.y + 1.0 : q.y, q.x, vEdge, 1.0, aa);
    float arc = max(horizontal, vertical);
    vec3 violet = vec3(0.73, 0.48, 1.0);
    vec3 cyan = vec3(0.38, 0.88, 1.0);
    vec3 tint = mix(cyan, violet, step(0.0, direction));
    float halo = (1.0 - smoothstep(0.05, 0.50, length(q))) * (0.08 + 0.16 * wave);
    field = mix(field, tint, halo * strength);
    field = mix(field, mix(violet, cyan, 0.5 + 0.5 * sin(angle)), arc * strength);
    mark.rgb = mix(mark.rgb, tint, 0.08 * wave);
  }
  color = vec4(mix(field, mark.rgb, mark.a * strength), pixel.a);
}`;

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
  const logoSize = 1024;
  const logo = new Image(logoSize, logoSize);
  let frame = 0, last = -Infinity, disposed = false, ready = false, view, previous;
  let locations;
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    logo.onload = logo.onerror = null;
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
      const revolution = FPS * 15;
      gl.uniform1f(locations.angle, motion.matches ? 0 : (tick % revolution) * 2 * Math.PI / revolution);
      gl.uniform1f(locations.animated, motion.matches ? 0 : 1);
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
      const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(1000000 / (width * height)));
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
    locations = Object.fromEntries(["photo", "logo", "region", "seed", "angle", "strength", "animated"]
      .map(name => [name, gl.getUniformLocation(program, name)]));
    texture(0, "photo", gl.NEAREST);
    texture(1, "logo", gl.LINEAR);
    document.addEventListener("visibilitychange", refresh);
    motion.addEventListener("change", refresh);
    canvas.addEventListener("webglcontextlost", dispose);
    logo.onerror = dispose;
    logo.onload = () => {
      if (disposed) return;
      try {
        const stamp = document.createElement("canvas");
        stamp.width = stamp.height = logoSize;
        stamp.getContext("2d").drawImage(logo, 0, 0, logoSize, logoSize);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stamp);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        ready = true;
        if (view) update(view);
      } catch { dispose(); }
    };
    logo.src = "/logo-main.svg";
    return { update, dispose };
  } catch {
    dispose();
    return null;
  }
}
