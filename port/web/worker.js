// Worker side: runs the translated game. It blocks inside the game's message loop, so everything
// from the page arrives through shared memory (event ring) rather than worker messages.
'use strict';
importScripts('/rt/core.js', '/rt/kernel32.js', '/rt/gdi32.js', '/rt/user32.js', '/rt/misc.js', '/rt/winmm.js');
const post = m => self.postMessage(m);
const status = text => post({ type: 'status', text });

function fetchSync(url) {
  const x = new XMLHttpRequest(); x.open('GET', url, false); x.responseType = 'arraybuffer'; x.send();
  if (x.status !== 200) throw new Error('cannot load ' + url);
  return new Uint8Array(x.response);
}
// ---- TrueType files: the game's text is measured from the font's own tables, the way Windows GDI does it
// (whole-pixel advances from hmtx/hdmx, cell height from OS/2 winAscent/winDescent); the canvas only draws glyphs.
function ttfTables(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength), T = {};
  if (d.length < 12) return null;
  for (let i = 0, n = v.getUint16(4); i < n; i++) { const e = 12 + 16 * i; T[String.fromCharCode(d[e], d[e + 1], d[e + 2], d[e + 3])] = { e, off: v.getUint32(e + 8), len: v.getUint32(e + 12) }; }
  for (const t of ['head', 'hhea', 'hmtx', 'maxp', 'cmap', 'name']) if (!T[t] || T[t].off + T[t].len > d.length) return null;
  return { v, T };
}
function ttfParse(d) {
  const p = ttfTables(d); if (!p) return null;
  const { v, T } = p, hh = T.hhea.off;
  const f = { upem: v.getUint16(T.head.off + 18) || 1000, bold: !!(v.getUint16(T.head.off + 44) & 1), numGlyphs: v.getUint16(T.maxp.off + 4) };
  f.hAsc = v.getInt16(hh + 4); f.hDesc = -v.getInt16(hh + 6); f.hGap = v.getInt16(hh + 8); f.awMax = v.getUint16(hh + 10);
  const nh = Math.max(1, v.getUint16(hh + 34)); f.aw = new Uint16Array(f.numGlyphs);
  for (let g = 0; g < f.numGlyphs; g++) f.aw[g] = v.getUint16(T.hmtx.off + 4 * Math.min(g, nh - 1));
  f.xAvg = 0; f.weight = f.bold ? 700 : 400; f.winAsc = f.hAsc; f.winDesc = f.hDesc;
  if (T['OS/2'] && T['OS/2'].len >= 78) {
    const o = T['OS/2'].off; f.xAvg = v.getInt16(o + 2); f.weight = v.getUint16(o + 4); if (v.getUint16(o + 62) & 32) f.bold = true;
    if (v.getUint16(o + 74) + v.getUint16(o + 76)) { f.winAsc = v.getUint16(o + 74); f.winDesc = v.getUint16(o + 76); }
  }
  if (f.xAvg <= 0) { let s = 0, c = 0; for (const a of f.aw) if (a) { s += a; c++; } f.xAvg = c ? Math.round(s / c) : f.upem >> 1; }
  // names: 1 = family, 4 = full name (Windows matches a LOGFONT face name against either)
  const nt = T.name.off, count = v.getUint16(nt + 2), so = nt + v.getUint16(nt + 4), names = {};
  for (let k = 0; k < count; k++) {
    const r = nt + 6 + 12 * k, plat = v.getUint16(r), id = v.getUint16(r + 6), len = v.getUint16(r + 8), o = so + v.getUint16(r + 10);
    if ((id !== 1 && id !== 4) || !len || o + len > d.length || (names[id] && plat !== 3)) continue; let s = '';
    if (plat === 3 || plat === 0) for (let j = 0; j + 1 < len; j += 2) s += String.fromCharCode(v.getUint16(o + j)); else for (let j = 0; j < len; j++) s += String.fromCharCode(d[o + j]);
    names[id] = s;
  }
  f.family = names[1] || names[4] || null; f.full = names[4] || names[1] || null;
  // cmap: Windows Unicode (3,1), else Windows symbol (3,0), else Unicode platform; format 4 only
  const ct = T.cmap.off; let best = -1, bo = 0; f.symbol = false;
  for (let i = 0, n = v.getUint16(ct + 2); i < n; i++) {
    const plat = v.getUint16(ct + 4 + 8 * i), enc = v.getUint16(ct + 6 + 8 * i), o = ct + v.getUint32(ct + 8 + 8 * i);
    if (o + 16 > d.length || v.getUint16(o) !== 4) continue;
    const score = plat === 3 ? (enc === 1 ? 3 : enc === 0 ? 2 : 0) : plat === 0 ? 1 : -1;
    if (score > best) { best = score; bo = o; f.symbol = plat === 3 && enc === 0; }
  }
  f.gid = new Uint16Array(65536);
  if (best >= 0) {
    const sc = v.getUint16(bo + 6) >> 1, e0 = bo + 14, s0 = e0 + 2 * sc + 2, d0 = s0 + 2 * sc, r0 = d0 + 2 * sc;
    for (let s = 0; s < sc; s++) {
      const end = v.getUint16(e0 + 2 * s), start = v.getUint16(s0 + 2 * s), delta = v.getUint16(d0 + 2 * s), ro = v.getUint16(r0 + 2 * s);
      for (let c = start; c <= end && c < 0xFFFF; c++) {
        let g;
        if (!ro) g = (c + delta) & 0xFFFF; else { const q = r0 + 2 * s + ro + 2 * (c - start); g = q + 2 <= d.length ? v.getUint16(q) : 0; if (g) g = (g + delta) & 0xFFFF; }
        if (g < f.numGlyphs) f.gid[c] = g;
      }
    }
  }
  // hdmx: per-size device advances, which GDI uses in place of scaled hmtx values when the size is listed
  f.hdmx = new Map();
  if (T.hdmx && T.hdmx.off + T.hdmx.len <= d.length) {
    const o = T.hdmx.off, n = v.getInt16(o + 2), size = v.getUint32(o + 4);
    for (let i = 0; i < n && size >= f.numGlyphs + 2 && o + 8 + (i + 1) * size <= d.length + 3; i++) { const r = o + 8 + i * size; f.hdmx.set(d[r], d.slice(r + 2, r + 2 + f.numGlyphs)); }
  }
  return f;
}
// Chrome's font sanitizer (OTS) refuses a whole file for defects Windows ignores. Returns a patched copy and
// what was patched; glyph outlines, metrics and character mapping are untouched.
function ttfRepair(src) {
  const d = src.slice(), p = ttfTables(d), notes = []; if (!p) return { data: d, notes };
  const { v, T } = p, numGlyphs = v.getUint16(T.maxp.off + 4);
  // cmap format 4: the closing 0xFFFF segment must map to a real glyph. idDelta 0 maps it to glyph 65535.
  const ct = T.cmap.off, seen = new Set();
  for (let i = 0, n = v.getUint16(ct + 2); i < n; i++) {
    const o = ct + v.getUint32(ct + 8 + 8 * i); if (seen.has(o) || o + 16 > d.length || v.getUint16(o) !== 4) continue; seen.add(o);
    const sc = v.getUint16(o + 6) >> 1, last = sc - 1, endP = o + 14 + 2 * last, startP = o + 16 + 2 * sc + 2 * last, deltaP = startP + 2 * sc, roP = deltaP + 2 * sc;
    if (sc && roP + 2 <= d.length && v.getUint16(endP) === 0xFFFF && v.getUint16(startP) === 0xFFFF && !v.getUint16(roP) && ((0xFFFF + v.getUint16(deltaP)) & 0xFFFF) >= numGlyphs) { v.setUint16(deltaP, 1); notes.push('cmap end segment idDelta -> 1'); }
  }
  // post version 2: glyph name indexes must be 0..257 (standard names) or point at a name stored in the table
  const pt = T.post;
  if (pt && pt.len >= 34 && pt.off + pt.len <= d.length && v.getUint32(pt.off) === 0x20000) {
    const n = v.getUint16(pt.off + 32), end = pt.off + pt.len; let q = pt.off + 34 + 2 * n, stored = 0, bad = 0;
    if (q <= end) {
      while (q < end && q + 1 + d[q] <= end) { q += 1 + d[q]; stored++; }
      for (let g = 0; g < n; g++) { const ip = pt.off + 34 + 2 * g; if (v.getUint16(ip) >= 258 + stored) { v.setUint16(ip, 0); bad++; } }
      if (bad) notes.push('post: ' + bad + ' invalid glyph name indexes -> .notdef');
    }
  }
  return { data: d, notes };
}

self.onmessage = async e => {
  if (e.data.type !== 'start') return;
  try { await boot(new Int32Array(e.data.ring), e.data.saved || []); }
  catch (err) { post({ type: 'error', message: String(err && err.message || err), detail: err && err.stack }); }
};

async function boot(ring, saved) {
  status('Loading translated program...');
  importScripts('/build/tff32.code.js');
  const { createRuntime, MEM_SIZE } = self.TFF_CORE;
  const rt = createRuntime({ buffer: new SharedArrayBuffer(MEM_SIZE), width: 640, height: 480 });
  const t0 = performance.now(); rt.ticks = () => (performance.now() - t0) | 0;
  self.TFF_KERNEL32(rt);

  // ---- files: fetched from the local server on first use
  const manifest = JSON.parse(new TextDecoder().decode(fetchSync('/manifest.json')));
  const P = 'C:\\TFF\\'; const fonts = [];
  for (const [name] of manifest) {
    rt.vfsAdd(P + name.replace(/\//g, '\\'), () => fetchSync('/game/' + name.split('/').map(encodeURIComponent).join('/')));
    if (/\.ttf$/i.test(name)) fonts.push(name);
  }
  const ini = `[SUNPATHS]\r\nINDEP=1\r\nINSTPATH=${P}\r\nGAMEFILES=${P}GAMEFLS\\\r\nINSTALLED=1\r\nDLLPATH=${P}RES\\DLL32\\\r\nFASTDLLPATH=${P}RES\\FDLL32\\\r\nXWVPATH=${P}RES\\XWV\\\r\n`;
  for (const n of ['TFF.INI', 'TFF32.INI']) { rt.vfsAdd('C:\\WINDOWS\\' + n, rt.fromLatin1(ini)); rt.vfsAdd(P + n, rt.fromLatin1(ini)); }
  rt.vfsAdd('C:\\WINDOWS\\SYSTEM32\\WING32.DLL', new Uint8Array(16));
  // files the game wrote in earlier visits (scores, player list, settings) come back from the page's IndexedDB
  for (const f of saved) rt.vfsAdd(f.path, f.data);
  // ---- shared Top Ten: the score file lives on the server; the game just sees an ordinary file
  // (the server knows who is playing from the login cookie, which the browser adds to these requests)
  const SCORE_FILE = P + 'TTLopeni.lst', scoreQuery = () => ''; let scoreSync = 0;
  const pullScores = () => { try { rt.vfsAdd(SCORE_FILE, fetchSync('/scores/TTLopeni.lst' + scoreQuery())); } catch (err) { post({ type: 'log', text: 'scores: ' + err }); } scoreSync = performance.now(); };
  const pushScores = data => {
    try { const x = new XMLHttpRequest(); x.open('POST', '/scores' + scoreQuery(), false); x.responseType = 'arraybuffer'; x.send(data); if (x.status === 200) rt.vfsAdd(SCORE_FILE, new Uint8Array(x.response)); else { post({ type: 'log', text: 'scores: server said ' + x.status }); pullScores(); } }
    catch (err) { post({ type: 'log', text: 'scores: ' + err }); }
    scoreSync = performance.now();
  };
  self.scoreTick = () => { if (performance.now() - scoreSync > 15000) pullScores(); };
  self.pullScores = pullScores;
  pullScores();
  rt.onFileChange = (path, data) => {
    const up = path.toUpperCase();
    if (up === SCORE_FILE.toUpperCase()) { if (data) pushScores(data.slice()); return; }
    if (/\\(TEMPDATA\.LST|TTLOPENI\.LOK|TOP[^\\]*\.TMP)$/.test(up)) return;      // the game's lock and scratch files
    post({ type: 'file', path: up, data: data ? data.slice() : null });
  };

  // ---- fonts shipped with the game
  status('Loading fonts...');
  const byFull = new Map(), byFamily = new Map();   // upper-case full name -> font; upper-case family -> [fonts]
  for (const f of fonts) {
    try {
      const data = rt.vfsRead(P + f.replace(/\//g, '\\')), gf = ttfParse(data); if (!gf || !gf.full) continue;
      const key = gf.full.toUpperCase(); if (byFull.has(key)) continue;       // same face shipped in two folders
      const fix = ttfRepair(data); gf.css = 'tff-font-' + byFull.size; gf.file = f;
      post({ type: 'font', full: gf.full, data: fix.data.slice() });      // the page uses the same fonts for the log-in boxes
      const face = new FontFace(gf.css, fix.data.buffer); await face.load(); self.fonts.add(face);
      byFull.set(key, gf); const fk = gf.family.toUpperCase(); if (!byFamily.has(fk)) byFamily.set(fk, []); byFamily.get(fk).push(gf);
      post({ type: 'log', text: 'font loaded: ' + f + ' = "' + gf.full + '" (family "' + gf.family + '"' + (gf.bold ? ', bold' : '') + ')' + (fix.notes.length ? ' repaired: ' + fix.notes.join('; ') : '') });
    } catch (err) { post({ type: 'log', text: 'font ' + f + ' failed: ' + err }); }
  }
  // a LOGFONT face name matches a full name, or a family (then the bold member when a bold weight is asked for)
  function gameFont(key, weight) {
    const c = byFamily.get(key); if (!c) return byFull.get(key) || null;
    const want = weight >= 600; return c.find(g => g.bold === want) || byFull.get(key) || c[0];
  }

  // ---- text rendering through an OffscreenCanvas
  const tc = new OffscreenCanvas(8, 8), tctx = tc.getContext('2d', { willReadFrequently: true });
  const FALLBACK = { 'MS SANS SERIF': '"Microsoft Sans Serif", Tahoma, Arial, sans-serif', 'SYSTEM': 'Tahoma, Arial, sans-serif', 'COURIER NEW': '"Courier New", monospace', 'ARIAL': 'Arial, sans-serif', 'TIMES NEW ROMAN': '"Times New Roman", serif' };
  const seenFaces = new Set(), CP1252 = [0x20AC, 0x81, 0x201A, 0x192, 0x201E, 0x2026, 0x2020, 0x2021, 0x2C6, 0x2030, 0x160, 0x2039, 0x152, 0x8D, 0x17D, 0x8F, 0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x2DC, 0x2122, 0x161, 0x203A, 0x153, 0x9D, 0x17E, 0x178];
  // Resolve a LOGFONT the way GDI does. Negative height is the em size in pixels, positive is the cell height
  // (ascent + descent); every glyph advances a whole number of pixels and there is no kerning.
  function metrics(font) {
    if (font.m) return font.m;
    const face = (font.face || 'MS Sans Serif'), key = face.toUpperCase(), h = font.height | 0, wt = font.weight | 0, it = font.italic ? 'italic ' : '';
    const gf = gameFont(key, wt); let m;
    if (gf) {
      const cell = gf.winAsc + gf.winDesc, px = Math.max(1, h < 0 ? -h : Math.round((h || 16) * gf.upem / cell)), s = px / gf.upem;
      const dev = gf.hdmx.get(px), bold = wt >= 600 && !gf.bold ? 1 : 0;         // bold asked of a regular face: GDI double-strikes, 1px wider
      const ascent = Math.round(gf.winAsc * s), descent = Math.round(gf.winDesc * s);
      const code = c => { if (c >= 0x80 && c < 0xA0) c = CP1252[c - 0x80]; return gf.symbol && !gf.gid[c] && c < 0x100 ? 0xF000 + c : c; };
      m = { css: it + px + 'px "' + gf.css + '"', px, ascent, descent, bold, code, internal: ascent + descent - px,
        external: Math.max(0, Math.round((gf.hGap - (cell - (gf.hAsc + gf.hDesc))) * s)), avg: Math.max(1, Math.round(gf.xAvg * s)) + bold, max: Math.round(gf.awMax * s) + bold,
        adv(c) { const g = gf.gid[code(c)]; return (dev ? dev[g] : Math.round(gf.aw[g] * s)) + bold; } };
    } else {
      const fam = (wt >= 600 ? 'bold ' : '') + '%px ' + (FALLBACK[key] || '"' + face + '", Tahoma, sans-serif'); let px = h < 0 ? -h : 13;
      if (h > 0) { tctx.font = it + fam.replace('%', 100); const t = tctx.measureText('Mgy'); px = Math.max(4, Math.round(h * 100 / (t.fontBoundingBoxAscent + t.fontBoundingBoxDescent))); }
      const css = it + fam.replace('%', px), widths = new Map(); tctx.font = css; const t = tctx.measureText('Mgy');
      let ascent = Math.round(t.fontBoundingBoxAscent), descent = Math.round(t.fontBoundingBoxDescent); if (h > 0) descent = Math.max(0, h - ascent);
      const code = c => c >= 0x80 && c < 0xA0 ? CP1252[c - 0x80] : c;
      m = { css, px, ascent, descent, bold: 0, code, internal: Math.max(0, ascent + descent - px), external: 0,
        adv(c) { let w = widths.get(c); if (w === undefined) { tctx.font = css; w = Math.round(tctx.measureText(String.fromCharCode(code(c))).width); widths.set(c, w); } return w; } };
      m.avg = m.adv(120); m.max = m.adv(87);
    }
    m.key = m.css + (m.bold ? '+b' : '') + (font.underline ? '+u' : '');
    const tag = key + '|' + h + '|' + wt + '|' + it;
    if (!seenFaces.has(tag) && seenFaces.size < 200) { seenFaces.add(tag); post({ type: 'log', text: 'font requested: ' + face + ' height ' + h + ' weight ' + wt + (it ? ' italic' : '') + ((font.width | 0) ? ' width ' + font.width : '') + ' -> ' + (gf ? gf.file + (m.bold ? ' +bold' : '') : 'system') + ', ' + m.css + ', ascent ' + m.ascent + ' descent ' + m.descent + ' avg ' + m.avg }); }
    return (font.m = m);
  }
  const mcache = new Map(), gcache = new Map();
  function measureText(font, str) {
    const m = metrics(font), k = m.key + '\n' + str; let r = mcache.get(k); if (r) return r;
    let w = 0; for (let i = 0; i < str.length; i++) w += m.adv(str.charCodeAt(i));
    r = { w, h: m.ascent + m.descent, ascent: m.ascent, descent: m.descent, avg: m.avg, max: m.max, internal: m.internal, external: m.external };
    if (mcache.size > 4000) mcache.clear(); mcache.set(k, r); return r;
  }
  // Glyphs are placed one by one at whole-pixel pen positions. `ox` is the padding left of the pen origin, so
  // parts of a glyph that reach left of it (or right of the advance) are not cut off.
  function renderText(font, str) {
    if (!str) return null;
    const m = metrics(font), k = m.key + '\n' + str; let g = gcache.get(k); if (g) return g;
    const mt = measureText(font, str), ox = Math.ceil(m.px / 2), w = mt.w + 2 * ox, h = mt.h; if (w <= 0 || h <= 0) return null;
    if (tc.width < w || tc.height < h) { tc.width = Math.max(tc.width, w); tc.height = Math.max(tc.height, h); }
    tctx.clearRect(0, 0, w, h); tctx.font = m.css; tctx.fillStyle = '#fff'; tctx.textBaseline = 'alphabetic';
    for (let i = 0, x = ox; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c !== 32) { const ch = String.fromCharCode(m.code(c)); tctx.fillText(ch, x, m.ascent); if (m.bold) tctx.fillText(ch, x + 1, m.ascent); }
      x += m.adv(c);
    }
    if (font.underline) tctx.fillRect(ox, Math.min(h - 1, m.ascent + 1), mt.w, Math.max(1, Math.round(m.px / 14)));
    const img = tctx.getImageData(0, 0, w, h).data, alpha = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) alpha[i] = img[4 * i + 3];
    g = { w, h, alpha, ox }; if (gcache.size > 600) gcache.clear(); gcache.set(k, g); return g;
  }

  // ---- host interface used by the Windows layer
  let read = 0;
  const MOUSE = [['move', 0], ['down', 0], ['up', 0], ['down', 2], ['up', 2], ['dbl', 0]];
  rt.host = {
    pollEvents() {
      const out = [], n = Atomics.load(ring, 0);
      if (n - read > 1000) read = n - 1000;
      for (; read < n; read++) {
        const o = 16 + (read % 1000) * 4, type = ring[o], a = ring[o + 1], b = ring[o + 2], c = ring[o + 3];
        if (type === 1) out.push({ type: 'mouse', kind: MOUSE[a][0], button: MOUSE[a][1], x: b, y: c });
        else if (type === 2) out.push({ type: 'key', down: !!a, vk: b, ch: c });
        else if (type === 3) out.push({ type: 'command', id: a });
        else if (type === 4) out.push({ type: 'menuopen', index: a });
        else if (type === 5) out.push({ type: 'close' });
        else if (type === 6) self.pullScores();       // a different player logged in
      }
      return out;
    },
    wait(ms) { self.scoreTick(); if (Atomics.load(ring, 0) === read) Atomics.wait(ring, 0, read, Math.max(1, ms)); },
    yield() { },
    setTitle(text) { post({ type: 'title', text }); },
    audio(msg) { msg.type = 'audio'; if (msg.data) self.postMessage(msg, [msg.data.buffer]); else post(msg); },
    setMenu(menu) { post({ type: 'menu', menu }); },
    // null = hidden (SetCursor(NULL) or ShowCursor count < 0); hinst 0 = a Windows system cursor; otherwise the game's own image
    setCursor(c) {
      const SYS = { 32512: 'default', 32513: 'text', 32514: 'wait', 32515: 'crosshair', 32516: 'default', 32642: 'nwse-resize', 32643: 'nesw-resize', 32644: 'ew-resize', 32645: 'ns-resize', 32646: 'move', 32648: 'not-allowed', 32649: 'pointer', 32650: 'progress', 32651: 'help' };
      post({ type: 'cursor', css: !c ? 'none' : (!c.hinst && SYS[c.id]) || 'default', image: c && c.image ? { key: c.hinst + ':' + c.id, w: c.image.w, h: c.image.h, hotX: c.image.hotX, hotY: c.image.hotY, rgba: c.image.rgba } : null });
    },
    messageBox(text, caption, kind) { const seq = Atomics.load(ring, 4); post({ type: 'messagebox', text, caption, kind }); while (Atomics.load(ring, 4) === seq) Atomics.wait(ring, 4, seq, 1000); return ring[5]; },
    // the main menu draws "Current Astronaut: <name>": that is how the score sync learns who is playing
    measureText, renderText, addFont() { },
  };
  self.TFF_GDI32(rt); self.TFF_USER32(rt); self.TFF_MISC(rt); self.TFF_WINMM(rt);

  status('Starting...');
  rt.exe = rt.mapImage(rt.vfsRead(P + 'TFF32.EXE'), P + 'TFF32.EXE', true);
  rt.bindImports(rt.exe);
  const code = self.TFF_CODE(rt); rt.code = code;
  rt.initCpu();
  post({ type: 'ready', buffer: rt.buffer, screenBase: rt.gdi.screen.base, palBase: rt.gdi.palBase, W: rt.gdi.W, H: rt.gdi.H });
  self.rt = rt;
  try { rt.call(code.entry); post({ type: 'exit' }); }
  catch (err) {
    if (err instanceof rt.ExitProcess) post({ type: 'exit' });
    else {
      const frames = String(err.stack || '').split('\n').filter(l => /f_[0-9A-F]+/.test(l)).slice(0, 12).map(l => /f_([0-9A-F]+)/.exec(l)[1]);
      post({ type: 'error', message: String(err.message || err), detail: { guestStack: frames.join(' < '), lastApis: rt.apiLog.slice(-15) } });
    }
  }
}
