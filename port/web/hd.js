// Optional "smooth picture" mode: redraws the 640x480 game picture at the display's full resolution with the
// xBR (level 2) pixel-art scaler, which turns staircase edges into clean diagonals and curves. Runs on the graphics card.
// xBR algorithm by Hyllian (MIT licence); this is a single-pass WebGL 1 version.
'use strict';
const HD = (() => {
  const VS = 'attribute vec2 p; varying vec2 uv; void main() { uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }';
  const FS = `precision highp float;
uniform sampler2D tex; uniform vec2 size; uniform float scale, lv2; varying vec2 uv;
const vec3 W = vec3(14.352, 28.176, 5.472);
const vec4 Ao = vec4(1.0, -1.0, -1.0, 1.0), Bo = vec4(1.0, 1.0, -1.0, -1.0), Co = vec4(1.5, 0.5, -0.5, 0.5);
const vec4 Ax = vec4(1.0, -1.0, -1.0, 1.0), Bx = vec4(0.5, 2.0, -0.5, -2.0), Cx = vec4(1.0, 1.0, -0.5, 0.0);
const vec4 Ay = vec4(1.0, -1.0, -1.0, 1.0), By = vec4(2.0, 0.5, -2.0, -0.5), Cy = vec4(2.0, 0.0, -1.0, 0.5);
vec4 df(vec4 a, vec4 b) { return abs(a - b); }
vec4 ne(vec4 a, vec4 b) { return step(0.02, abs(a - b)); }
vec4 eq(vec4 a, vec4 b) { return 1.0 - ne(a, b); }
float cdf(vec3 a, vec3 b) { vec3 d = abs(a - b); return d.r + d.g + d.b; }
vec4 wd(vec4 a, vec4 b, vec4 c, vec4 d, vec4 e, vec4 f, vec4 g, vec4 h) { return df(a, b) + df(a, c) + df(d, e) + df(d, f) + 4.0 * df(g, h); }
vec3 at(vec2 c, float x, float y) { return texture2D(tex, (c + vec2(x, y)) / size).rgb; }
vec4 lum(vec3 a, vec3 b, vec3 c, vec3 d) { return vec4(dot(a, W), dot(b, W), dot(c, W), dot(d, W)); }
void main() {
  vec2 pos = uv * size, fp = fract(pos), c = floor(pos) + 0.5;
  vec3 A1 = at(c, -1.0, -2.0), B1 = at(c, 0.0, -2.0), C1 = at(c, 1.0, -2.0);
  vec3 A0 = at(c, -2.0, -1.0), A = at(c, -1.0, -1.0), B = at(c, 0.0, -1.0), C = at(c, 1.0, -1.0), C4 = at(c, 2.0, -1.0);
  vec3 D0 = at(c, -2.0, 0.0), D = at(c, -1.0, 0.0), E = at(c, 0.0, 0.0), F = at(c, 1.0, 0.0), F4 = at(c, 2.0, 0.0);
  vec3 G0 = at(c, -2.0, 1.0), G = at(c, -1.0, 1.0), H = at(c, 0.0, 1.0), I = at(c, 1.0, 1.0), I4 = at(c, 2.0, 1.0);
  vec3 G5 = at(c, -1.0, 2.0), H5 = at(c, 0.0, 2.0), I5 = at(c, 1.0, 2.0);
  vec4 b = lum(B, D, H, F), cc = lum(C, A, G, I), e = vec4(dot(E, W));
  vec4 d = b.yzwx, f = b.wxyz, g = cc.zwxy, h = b.zwxy, i = cc.wxyz;
  vec4 i4 = lum(I4, C1, A0, G5), i5 = lum(I5, C4, A1, G0), h5 = lum(H5, F4, B1, D0), f4 = h5.yzwx;
  vec4 fx = Ao * fp.y + Bo * fp.x, fxl = Ax * fp.y + Bx * fp.x, fxu = Ay * fp.y + By * fp.x;
  // only smooth where there is a real edge (keeps single pixels, corners and text stems intact)
  vec4 keep = ne(f, b) * ne(h, d) + eq(e, i) * ne(f, i4) * ne(h, i5) + eq(e, g) + eq(e, cc);
  vec4 lv1 = ne(e, f) * ne(e, h) * step(0.5, keep);
  vec4 lv2l = ne(e, g) * ne(d, g), lv2u = ne(e, cc) * ne(b, cc);
  vec4 dl = vec4(1.0 / scale), dl2 = vec4(0.5 / scale, 1.0 / scale, 0.5 / scale, 1.0 / scale), du2 = dl2.yxwz;
  vec4 fx45 = smoothstep(Co - dl, Co + dl, fx), fx30 = smoothstep(Cx - dl2, Cx + dl2, fxl), fx60 = smoothstep(Cy - du2, Cy + du2, fxu);
  vec4 w1 = wd(e, cc, g, i, h5, f4, h, f), w2 = wd(h, d, i5, f, i4, b, e, i);
  vec4 edr = step(w1 + 0.001, w2) * lv1;
  vec4 edrl = step(2.0 * df(f, g), df(h, cc)) * lv2l * edr * lv2, edru = step(2.0 * df(h, cc), df(f, g)) * lv2u * edr * lv2;
  vec4 m = max(max(fx30 * edrl, fx60 * edru), fx45 * edr);
  vec4 px = step(df(e, f), df(e, h));
  vec3 r1 = mix(E, mix(H, F, px.x), m.x); r1 = mix(r1, mix(B, D, px.z), m.z);
  vec3 r2 = mix(E, mix(F, B, px.y), m.y); r2 = mix(r2, mix(D, H, px.w), m.w);
  gl_FragColor = vec4(mix(r1, r2, step(cdf(E, r1), cdf(E, r2))), 1.0);
}`;
  // "Soft": sharp bicubic (Catmull-Rom family) with the overshoot clamped, so edges stay clean without halos
  const FS2 = `precision highp float;
uniform sampler2D tex; uniform vec2 size; varying vec2 uv;
vec4 wt(float x) { float c = 0.75, x2 = x * x, x3 = x2 * x;
  return vec4(-c * x3 + 2.0 * c * x2 - c * x, (2.0 - c) * x3 + (c - 3.0) * x2 + 1.0, -(2.0 - c) * x3 + (3.0 - 2.0 * c) * x2 + c * x, c * x3 - c * x2); }
void main() {
  vec2 pos = uv * size - 0.5, f = fract(pos), c = floor(pos) + 0.5;
  vec4 wx = wt(f.x), wy = wt(f.y);
  vec3 sum = vec3(0.0), mn = vec3(1.0), mx = vec3(0.0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec3 t = texture2D(tex, (c + vec2(float(i) - 1.0, float(j) - 1.0)) / size).rgb;
    sum += t * wx[i] * wy[j];
    if (i > 0 && i < 3 && j > 0 && j < 3) { mn = min(mn, t); mx = max(mx, t); }
  }
  gl_FragColor = vec4(clamp(sum, mn, mx), 1.0);
}`;
  const MODES = ['off', 'soft', 'edges', 'edges+'];      // soft = sharp bicubic; edges = xBR straight diagonals only; edges+ = full xBR
  let gl = null, cv = null, progs = null, cur = null, ok = false, mode = 0, lost = false;
  function program(fs) {
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]]) {
      const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { console.log('hd shader', gl.getShaderInfoLog(sh)); return null; }
      gl.attachShader(prog, sh);
    }
    gl.bindAttribLocation(prog, 0, 'p');
    gl.linkProgram(prog); if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { console.log('hd link', gl.getProgramInfoLog(prog)); return null; }
    return { prog, size: gl.getUniformLocation(prog, 'size'), scale: gl.getUniformLocation(prog, 'scale'), lv2: gl.getUniformLocation(prog, 'lv2') };
  }
  function build() {
    gl = cv.getContext('webgl', { alpha: false, antialias: false, depth: false, powerPreference: 'low-power' });
    if (!gl) return false;
    const xbr = program(FS), soft = program(FS2); if (!xbr || !soft) return false;
    progs = { soft, edges: xbr, 'edges+': xbr }; cur = null;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    return true;
  }
  return {
    // source: the game's own canvas; the smooth picture is laid exactly over it and lets clicks through
    init(source) {
      cv = document.createElement('canvas'); cv.id = 'hd'; cv.className = 'ph-no-capture';      // replays record the original picture underneath, once
      cv.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;display:none';
      source.after(cv);
      cv.addEventListener('webglcontextlost', e => { e.preventDefault(); lost = true; });
      cv.addEventListener('webglcontextrestored', () => { lost = !build(); });
      try { ok = build(); } catch (e) { console.log('hd', e); ok = false; }
      return ok;
    },
    get available() { return ok; },
    get on() { return mode > 0; },
    get mode() { return MODES[mode]; },
    set(name) { mode = ok ? Math.max(0, MODES.indexOf(name)) : 0; cv.style.display = mode ? 'block' : 'none'; },
    next() { this.set(MODES[(mode + 1) % MODES.length]); return MODES[mode]; },
    // cssW/cssH: size of the game picture on the page
    resize(cssW, cssH) {
      if (!ok) return;
      const r = Math.min(devicePixelRatio || 1, 3);
      cv.style.width = cssW + 'px'; cv.style.height = cssH + 'px';
      cv.width = Math.max(1, Math.round(cssW * r)); cv.height = Math.max(1, Math.round(cssH * r));
    },
    draw(rgba, w, h) {
      if (!mode || lost) return;
      const p = progs[MODES[mode]]; if (cur !== p) { gl.useProgram(p.prog); cur = p; }
      gl.viewport(0, 0, cv.width, cv.height);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      gl.uniform2f(p.size, w, h); if (p.scale) gl.uniform1f(p.scale, Math.max(1, cv.height / h)); if (p.lv2) gl.uniform1f(p.lv2, MODES[mode] === 'edges+' ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
})();
