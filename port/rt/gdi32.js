// GDI32 + WING32 replacement on an emulated 8-bit palettised screen.
// Every surface (screen, bitmaps, WinG DIB sections) lives in guest memory as 8-bit indices.
(function () {
'use strict';
function install(rt) {
  const { m8, dv } = rt, u32 = rt.u32, w32 = rt.w32, i32 = rt.i32;
  const W = rt.opts.width || 640, H = rt.opts.height || 480;
  const G = rt.gdi = { W, H, objs: new Map(), next: 0x2000, palVersion: 1, realized: null, dirty: 1 };
  const screen = G.screen = { w: W, h: H, stride: W, base: rt.alloc(W * H), bottomUp: false, screen: true };
  G.palBase = rt.alloc(1024);                 // RGBA bytes of the system palette, readable by the host
  const sysPal = G.sysPal = new Uint32Array(256);
  const setSys = (i, c) => { c &= 0xffffff; sysPal[i] = c; const p = G.palBase + 4 * i; m8[p] = c & 255; m8[p + 1] = (c >> 8) & 255; m8[p + 2] = (c >> 16) & 255; m8[p + 3] = 255; };
  const RGB = (r, g, b) => r | (g << 8) | (b << 16);
  const STATIC_LO = [[0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0], [0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192], [192, 220, 192], [166, 202, 240]];
  const STATIC_HI = [[255, 251, 240], [160, 160, 164], [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0], [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255]];
  for (let i = 10; i < 246; i++) { const k = i - 10; setSys(i, RGB((k % 6) * 51, (Math.floor(k / 6) % 6) * 51, (Math.floor(k / 36) % 6) * 51)); }
  STATIC_LO.forEach((c, i) => setSys(i, RGB(c[0], c[1], c[2]))); STATIC_HI.forEach((c, i) => setSys(246 + i, RGB(c[0], c[1], c[2])));

  // ---- colour matching
  function nearestIn(table, n, c) {
    const r = c & 255, g = (c >> 8) & 255, b = (c >> 16) & 255; let best = 0, bd = 1e9;
    for (let i = 0; i < n; i++) { const t = table[i], dr = (t & 255) - r, dg = ((t >> 8) & 255) - g, db = ((t >> 16) & 255) - b, d = dr * dr + dg * dg + db * db; if (d < bd) { bd = d; best = i; if (d === 0) break; } }
    return best;
  }
  let nearCache = new Map(), nearVer = 0;
  const nearestSys = c => { if (nearVer !== G.palVersion) { nearCache = new Map(); nearVer = G.palVersion; } c &= 0xffffff; let v = nearCache.get(c); if (v === undefined) { v = nearestIn(sysPal, 256, c); nearCache.set(c, v); } return v; };
  const palSlot = (pal, i) => pal.n >= 256 ? (i & 255) : Math.min(245, 10 + i);
  // COLORREF -> pixel value for a DC
  function colorIndex(dc, c) {
    const s = dc.surface, kind = c >>> 24;
    if (s.mono) { return (c & 0xffffff) === 0xffffff ? 1 : 0; }
    if (kind === 1) { const i = c & 0xffff; if (s.colors) return i & 255; return dc.pal ? palSlot(dc.pal, i) : i & 255; }
    if (s.colors) return nearestIn(s.colors, 256, c);
    return nearestSys(c);
  }
  const surfColor = (s, idx) => s.colors ? s.colors[idx] : sysPal[idx];
  // translation table from one surface's pixel values to another's, or null when identical
  function xlatFor(src, dstDC, srcDC) {
    const dst = dstDC.surface;
    if (src.mono && !dst.mono) { const t = new Uint8Array(256); t[0] = colorIndex(dstDC, dstDC.textColor); t.fill(colorIndex(dstDC, dstDC.bkColor), 1); return t; }
    if (!src.mono && dst.mono) { const t = new Uint8Array(256); const bk = srcDC ? colorIndex(srcDC, srcDC.bkColor) : 255; t[bk] = 1; return t; }
    if (!src.colors && !dst.colors) return null;
    const sc = src.colors || sysPal, dc = dst.colors || sysPal;
    const key = (src.colors ? src.ver : 's' + G.palVersion) + '>' + (dst.colors ? dst.ver : 's' + G.palVersion);
    const cacheOwner = src.colors ? src : dst;
    if (cacheOwner.xkey === key) return cacheOwner.xlat;
    let same = true; for (let i = 0; i < 256; i++) if ((sc[i] & 0xffffff) !== (dc[i] & 0xffffff)) { same = false; break; }
    let t = null;
    if (!same) { t = new Uint8Array(256); for (let i = 0; i < 256; i++) t[i] = (sc[i] & 0xffffff) === (dc[i] & 0xffffff) ? i : nearestIn(dc, 256, sc[i]); }
    cacheOwner.xkey = key; cacheOwner.xlat = t; return t;
  }
  let surfVer = 1;

  // ---- objects
  const newObj = o => { const h = G.next; G.next += 4; o.h = h; G.objs.set(h, o); return h; };
  const obj = h => G.objs.get(h);
  G.newObj = newObj; G.obj = obj;
  const stock = {};
  const mkStock = (i, o) => { stock[i] = newObj(Object.assign(o, { stock: true })); };
  mkStock(0, { type: 'brush', color: 0xffffff }); mkStock(1, { type: 'brush', color: 0xc0c0c0 }); mkStock(2, { type: 'brush', color: 0x808080 });
  mkStock(3, { type: 'brush', color: 0x404040 }); mkStock(4, { type: 'brush', color: 0 }); mkStock(5, { type: 'brush', null: true });
  mkStock(6, { type: 'pen', color: 0xffffff, width: 1, style: 0 }); mkStock(7, { type: 'pen', color: 0, width: 1, style: 0 }); mkStock(8, { type: 'pen', style: 5, width: 0, color: 0 });
  for (const i of [10, 11, 16]) mkStock(i, { type: 'font', height: 16, weight: 400, face: 'Courier New', fixed: true });
  for (const i of [12, 13, 14, 17]) mkStock(i, { type: 'font', height: 13, weight: 400, face: 'MS Sans Serif' });
  mkStock(15, { type: 'palette', n: 20, entries: new Uint32Array(256), def: true });
  G.stock = stock;

  function newSurface(w, h, mono, bits) {
    w = Math.max(1, w); h = Math.max(1, h);
    const s = { w, h, stride: w, base: rt.alloc(w * h), bottomUp: false, mono: !!mono, owned: true };
    if (bits) {
      if (mono) { const stride = ((w + 15) >> 4) << 1; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) m8[s.base + y * w + x] = (m8[bits + y * stride + (x >> 3)] >> (7 - (x & 7))) & 1; }
      else { const stride = (w + 1) & ~1; for (let y = 0; y < h; y++) m8.copyWithin(s.base + y * w, bits + y * stride, bits + y * stride + w); }
    }
    return s;
  }
  // packed DIB in guest memory -> surface descriptor that points at its bits (8 bpp), or a converted copy
  function dibInfo(bmi, bits, usage, dc) {
    const size = u32(bmi), w = i32(bmi + 4), hh = i32(bmi + 8), bpp = rt.u16(bmi + 14), comp = u32(bmi + 16);
    let used = u32(bmi + 32); if (!used && bpp <= 8) used = 1 << bpp;
    const h = Math.abs(hh), colors = new Uint32Array(256);
    for (let i = 0; i < used; i++) {
      if (usage === 1) { const li = rt.u16(bmi + size + 2 * i); colors[i] = dc && dc.pal ? dc.pal.entries[li & 255] : sysPal[li & 255]; }
      else { const p = bmi + size + 4 * i; colors[i] = RGB(m8[p + 2], m8[p + 1], m8[p]); }
    }
    if (!bits) bits = bmi + size + (usage === 1 ? 2 : 4) * used;
    const stride = (((w * bpp + 31) >> 5) << 2);
    if (bpp === 8 && comp === 0) return { w, h, stride, base: bits, bottomUp: hh > 0, colors, ver: 'd' + (surfVer++) };
    // other depths: expand into a temporary 8-bit surface (freed by caller)
    const s = { w, h, stride: w, base: rt.alloc(w * h), bottomUp: false, colors, ver: 'd' + (surfVer++), temp: true };
    if (comp !== 0) { if (!G.warnedRle) { G.warnedRle = true; console.log('gdi: compressed DIB not supported'); } return s; }
    for (let y = 0; y < h; y++) {
      const row = bits + (hh > 0 ? h - 1 - y : y) * stride, out = s.base + y * w;
      for (let x = 0; x < w; x++) {
        if (bpp === 4) m8[out + x] = (m8[row + (x >> 1)] >> ((x & 1) ? 0 : 4)) & 15;
        else if (bpp === 1) m8[out + x] = (m8[row + (x >> 3)] >> (7 - (x & 7))) & 1;
        else if (bpp === 24) { const p = row + 3 * x; m8[out + x] = nearestSys(RGB(m8[p + 2], m8[p + 1], m8[p])); }
        else if (bpp === 16) { const v = rt.u16(row + 2 * x); m8[out + x] = nearestSys(RGB(((v >> 10) & 31) << 3, ((v >> 5) & 31) << 3, (v & 31) << 3)); }
        else if (bpp === 32) { const p = row + 4 * x; m8[out + x] = nearestSys(RGB(m8[p + 2], m8[p + 1], m8[p])); }
      }
    }
    if (bpp > 8) s.colors = null;
    return s;
  }
  G.loadBitmapResource = (hInst, name) => {
    const r = rt.resourceData(hInst, name, 2); if (!r) return 0;
    const d = dibInfo(r.addr, 0, 0, null), s = newSurface(d.w, d.h, false, 0);
    const fake = { surface: s, textColor: 0, bkColor: 0xffffff, pal: null };
    blit(fake, 0, 0, d.w, d.h, d, 0, 0, d.w, d.h, xlatFor(d, fake, null), 0xCC0020, { l: 0, t: 0, r: d.w, b: d.h }, null);
    if (d.temp) rt.free(d.base);
    return newObj({ type: 'bitmap', surface: s });
  };

  // ---- device contexts
  const defaults = () => ({ pen: obj(stock[7]), brush: obj(stock[0]), font: obj(stock[13]), pal: obj(stock[15]), textColor: 0, bkColor: 0xffffff, bkMode: 2, align: 0, cx: 0, cy: 0, stretch: 1, vx: 0, vy: 0, saved: [] });
  G.newDC = (surface, ox, oy, clip, hwnd) => newObj(Object.assign(defaults(), { type: 'dc', surface, ox, oy, clip: clip || { l: 0, t: 0, r: surface.w, b: surface.h }, hwnd: hwnd || 0 }));
  const DC = h => { const d = obj(h); return d && d.type === 'dc' ? d : null; };
  G.DC = DC;
  const touch = s => { if (s.screen) G.dirty++; };

  // ---- raster primitives (device coordinates, clipped)
  const rowAddr = (s, y) => s.base + (s.bottomUp ? s.h - 1 - y : y) * s.stride;
  function fill(dc, l, t, r, b, idx) {
    const s = dc.surface, c = dc.clip; if (l > r) { const x = l; l = r; r = x; } if (t > b) { const x = t; t = b; b = x; }
    l = Math.max(l, c.l, 0); t = Math.max(t, c.t, 0); r = Math.min(r, c.r, s.w); b = Math.min(b, c.b, s.h);
    if (l >= r || t >= b) return;
    for (let y = t; y < b; y++) { const a = rowAddr(s, y); m8.fill(idx, a + l, a + r); }
    touch(s);
  }
  function pset(dc, x, y, idx) { const s = dc.surface, c = dc.clip; if (x < c.l || y < c.t || x >= c.r || y >= c.b || x < 0 || y < 0 || x >= s.w || y >= s.h) return; m8[rowAddr(s, y) + x] = idx; }
  function line(dc, x0, y0, x1, y1, idx, width) {
    const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1; let err = dx - dy;
    const w = Math.max(1, width | 0), o = (w - 1) >> 1;
    for (let guard = 0; guard < 100000; guard++) {
      if (x0 === x1 && y0 === y1) break;
      if (w === 1) pset(dc, x0, y0, idx); else fill(dc, x0 - o, y0 - o, x0 - o + w, y0 - o + w, idx);
      const e2 = 2 * err; if (e2 > -dy) { err -= dy; x0 += sx; } if (e2 < dx) { err += dx; y0 += sy; }
    }
    touch(dc.surface);
  }
  function ellipse(dc, l, t, r, b, fillIdx, penIdx) {
    const rx = (r - l) / 2, ry = (b - t) / 2, cx = l + rx, cy = t + ry; if (rx <= 0 || ry <= 0) return;
    for (let y = t; y < b; y++) {
      const yy = (y + 0.5 - cy) / ry, hw = rx * Math.sqrt(Math.max(0, 1 - yy * yy)), xl = Math.round(cx - hw), xr = Math.round(cx + hw);
      if (fillIdx >= 0) fill(dc, xl, y, xr, y + 1, fillIdx);
      if (penIdx >= 0) { const yy2 = (y + (y < cy ? 1.5 : -0.5) - cy) / ry, hw2 = Math.abs(yy2) >= 1 ? 0 : rx * Math.sqrt(1 - yy2 * yy2), il = Math.round(cx - hw2), ir = Math.round(cx + hw2); fill(dc, xl, y, Math.max(xl + 1, Math.min(il, xr)), y + 1, penIdx); fill(dc, Math.min(xr - 1, Math.max(ir, xl)), y, xr, y + 1, penIdx); }
    }
  }
  function polygon(dc, pts, fillIdx, penIdx, penW) {
    if (fillIdx >= 0) {
      let t = 1e9, b = -1e9; for (const p of pts) { t = Math.min(t, p[1]); b = Math.max(b, p[1]); }
      for (let y = t; y < b; y++) {
        const xs = [];
        for (let i = 0; i < pts.length; i++) { const a = pts[i], c = pts[(i + 1) % pts.length]; if ((a[1] <= y && c[1] > y) || (c[1] <= y && a[1] > y)) xs.push(a[0] + (y - a[1]) * (c[0] - a[0]) / (c[1] - a[1])); }
        xs.sort((p, q) => p - q);
        for (let i = 0; i + 1 < xs.length; i += 2) fill(dc, Math.round(xs[i]), y, Math.round(xs[i + 1]), y + 1, fillIdx);
      }
    }
    if (penIdx >= 0) for (let i = 0; i < pts.length; i++) { const a = pts[i], c = pts[(i + 1) % pts.length]; line(dc, a[0], a[1], c[0], c[1], penIdx, penW); pset(dc, c[0], c[1], penIdx); }
  }
  const ROPS = {
    0xCC0020: (d, s) => s, 0x8800C6: (d, s) => d & s, 0xEE0086: (d, s) => d | s, 0x660046: (d, s) => d ^ s, 0x330008: (d, s) => ~s,
    0x440328: (d, s) => s & ~d, 0xBB0226: (d, s) => d | ~s, 0x1100A6: (d, s) => ~(d | s), 0xC000CA: (d, s, p) => s & p,
    0xB8074A: (d, s, p) => p ^ (s & (d ^ p)), 0xE20746: (d, s, p) => d ^ (s & (p ^ d)), 0x220326: (d, s) => d & ~s, 0x990066: (d, s) => ~(d ^ s),
    0xF00021: (d, s, p) => p, 0x5A0049: (d, s, p) => d ^ p, 0x550009: (d) => ~d, 0x42: () => 0, 0xFF0062: () => 255, 0xAA0029: (d) => d,
  };
  // generic blit with optional stretch, translation table and raster op
  function blit(dc, dx, dy, dw, dh, src, sx, sy, sw, sh, xlat, rop, clip, patIdx) {
    const s = dc.surface, c = clip || dc.clip; let f = ROPS[rop >>> 0];
    if (!f) { if (!G['rop' + rop]) { G['rop' + rop] = 1; console.log('gdi: unsupported raster op ' + (rop >>> 0).toString(16)); } f = ROPS[0xCC0020]; }
    if (dw === 0 || dh === 0) return;
    const flipX = (dw < 0) !== (sw < 0), flipY = (dh < 0) !== (sh < 0);
    if (dw < 0) { dx += dw; dw = -dw; } if (dh < 0) { dy += dh; dh = -dh; } if (sw < 0) { sx += sw; sw = -sw; } if (sh < 0) { sy += sh; sh = -sh; }
    const x0 = Math.max(dx, c.l, 0), y0 = Math.max(dy, c.t, 0), x1 = Math.min(dx + dw, c.r, s.w), y1 = Math.min(dy + dh, c.b, s.h);
    if (x0 >= x1 || y0 >= y1) return;
    const plain = rop >>> 0 === 0xCC0020, same = dw === sw && dh === sh && !flipX && !flipY;
    const mask = s.mono ? 1 : 255, p = patIdx === null || patIdx === undefined ? 0 : patIdx;
    const backwards = src === s && same && (dy > sy);
    for (let k = 0; k < y1 - y0; k++) {
      const y = backwards ? y1 - 1 - k : y0 + k;
      let v = same ? sy + (y - dy) : sy + Math.floor((y - dy) * sh / dh); if (flipY) v = sy + sh - 1 - (v - sy);
      if (src && (v < 0 || v >= src.h)) continue;
      const da = rowAddr(s, y), sa = src ? rowAddr(src, v) : 0;
      if (src && same && plain && !xlat) {
        let a = x0, b = x1, o = sx + (x0 - dx); if (o < 0) { a -= o; o = 0; } if (o + (b - a) > src.w) b = a + src.w - o;
        if (b > a) m8.copyWithin(da + a, sa + o, sa + o + (b - a));
        continue;
      }
      for (let x = x0; x < x1; x++) {
        let sv = 0;
        if (src) { let u = same ? sx + (x - dx) : sx + Math.floor((x - dx) * sw / dw); if (flipX) u = sx + sw - 1 - (u - sx); if (u < 0 || u >= src.w) continue; sv = m8[sa + u]; if (xlat) sv = xlat[sv]; }
        m8[da + x] = plain ? sv : f(m8[da + x], sv, p) & mask;
      }
    }
    touch(s);
  }
  G.blit = blit; G.fill = fill; G.colorIndex = colorIndex;
  const X = (dc, x) => x + dc.ox + dc.vx, Y = (dc, y) => y + dc.oy + dc.vy;
  const brushIdx = dc => dc.brush.null ? -1 : colorIndex(dc, dc.brush.color);
  const penIdx = dc => dc.pen.style === 5 ? -1 : colorIndex(dc, dc.pen.color);
  const getRect = p => ({ l: i32(p), t: i32(p + 4), r: i32(p + 8), b: i32(p + 12) });
  const putRect = (p, r) => { w32(p, r.l); w32(p + 4, r.t); w32(p + 8, r.r); w32(p + 12, r.b); };
  rt.getRect = getRect; rt.putRect = putRect;

  // ---- text (glyphs come from the host)
  const host = () => rt.host || {};
  function measure(font, str) {
    if (host().measureText) return host().measureText(font, str);
    const h = Math.abs(font.height) || 13; return { w: Math.round(str.length * h * 0.5), h, ascent: Math.round(h * 0.8), descent: h - Math.round(h * 0.8), avg: Math.round(h * 0.5), max: h };
  }
  function textOut(dc, x, y, str, opaqueRect) {
    const mt = measure(dc.font, str), a = dc.align;
    if (a & 1) { x = dc.cx; y = dc.cy; }
    let px = X(dc, x), py = Y(dc, y);
    if ((a & 6) === 6) px -= mt.w >> 1; else if (a & 2) px -= mt.w;
    if ((a & 24) === 24) py -= mt.ascent; else if (a & 8) py -= mt.h;
    if (opaqueRect) fill(dc, opaqueRect.l, opaqueRect.t, opaqueRect.r, opaqueRect.b, colorIndex(dc, dc.bkColor));
    else if (dc.bkMode === 2) fill(dc, px, py, px + mt.w, py + mt.h, colorIndex(dc, dc.bkColor));
    const g = host().renderText ? host().renderText(dc.font, str) : null;
    if (g) {
      const idx = colorIndex(dc, dc.textColor), s = dc.surface, c = dc.clip;
      const gox = px - (g.ox | 0);   // g.ox: padding left of the pen origin in the glyph bitmap
      for (let gy = 0; gy < g.h; gy++) { const yy = py + gy; if (yy < c.t || yy >= c.b || yy < 0 || yy >= s.h) continue; const ra = rowAddr(s, yy); for (let gx = 0; gx < g.w; gx++) { if (g.alpha[gy * g.w + gx] < 128) continue; const xx = gox + gx; if (xx < c.l || xx >= c.r || xx < 0 || xx >= s.w) continue; m8[ra + xx] = idx; } }
      touch(s);
    }
    if (a & 1) dc.cx += mt.w;
    return mt;
  }
  G.textOut = textOut; G.measure = measure;
  function drawText(dc, str, r, fmt) {
    if (!(fmt & 0x800)) str = str.replace(/&(.)/g, '$1');
    let lines = (fmt & 0x20) ? [str.replace(/[\r\n]+/g, ' ')] : str.split(/\r?\n/);
    const width = r.r - r.l;
    if ((fmt & 0x10) && !(fmt & 0x20)) {
      const out = [];
      for (const ln of lines) { let cur = ''; for (const word of ln.split(' ')) { const t = cur ? cur + ' ' + word : word; if (cur && measure(dc.font, t).w > width) { out.push(cur); cur = word; } else cur = t; } out.push(cur); }
      lines = out;
    }
    const lh = measure(dc.font, 'Ag').h, total = lh * lines.length; let maxW = 0;
    for (const ln of lines) maxW = Math.max(maxW, measure(dc.font, ln).w);
    if (fmt & 0x400) { r.r = r.l + maxW; r.b = r.t + total; return total; }
    let y = r.t; if (fmt & 4) y = r.t + ((r.b - r.t - total) >> 1); else if (fmt & 8) y = r.b - total;
    const saveAlign = dc.align, saveClip = dc.clip; dc.align = 0;
    if (!(fmt & 0x100)) dc.clip = { l: Math.max(saveClip.l, X(dc, r.l)), t: Math.max(saveClip.t, Y(dc, r.t)), r: Math.min(saveClip.r, X(dc, r.r)), b: Math.min(saveClip.b, Y(dc, r.b)) };
    for (const ln of lines) { const w = measure(dc.font, ln).w; let x = r.l; if (fmt & 1) x = r.l + ((width - w) >> 1); else if (fmt & 2) x = r.r - w; textOut(dc, x, y, ln); y += lh; }
    dc.align = saveAlign; dc.clip = saveClip; return total;
  }
  G.drawText = drawText;

  const CAPS = { 2: 1, 4: 320, 6: 240, 8: W, 10: H, 12: 8, 14: 1, 24: 20, 38: 0x2B81, 88: 96, 90: 96, 104: 256, 106: 20, 108: 18 };
  const selectByType = { pen: 'pen', brush: 'brush', font: 'font' };
  const A = {
    GetDeviceCaps: [2, (h, i) => CAPS[i] | 0],
    GetStockObject: [1, i => stock[i] | 0],
    CreatePen: [3, (style, width, color) => newObj({ type: 'pen', style, width, color })],
    CreateSolidBrush: [1, color => newObj({ type: 'brush', color })],
    CreateFontIndirectA: [1, p => newObj({ type: 'font', height: i32(p), width: i32(p + 4), weight: i32(p + 16), italic: m8[p + 20], underline: m8[p + 21], face: rt.str(p + 28, 32), logfont: m8.slice(p, p + 60) })],
    CreatePalette: [1, p => { const n = rt.u16(p + 2), e = new Uint32Array(256); for (let i = 0; i < n && i < 256; i++) e[i] = u32(p + 4 + 4 * i) & 0xffffff; return newObj({ type: 'palette', n, entries: e }); }],
    CreateBitmap: [5, (w, h, planes, bpp, bits) => newObj({ type: 'bitmap', surface: newSurface(w, h, bpp === 1, bits) })],
    CreateCompatibleDC: [1, () => { const s = newSurface(1, 1, true, 0); const h = G.newDC(s, 0, 0); DC(h).mem = true; DC(h).defSurface = s; return h; }],
    DeleteDC: [1, h => { const d = DC(h); if (!d) return 0; if (d.defSurface) rt.free(d.defSurface.base); G.objs.delete(h); return 1; }],
    DeleteObject: [1, h => { const o = obj(h); if (!o || o.stock) return 1; if (o.type === 'bitmap' && o.surface.owned) rt.free(o.surface.base); if (G.realized === o) G.realized = null; G.objs.delete(h); return 1; }],
    SelectObject: [2, (h, ho) => {
      const d = DC(h), o = obj(ho); if (!d || !o) return 0;
      if (o.type === 'bitmap') { const old = d.bitmap ? d.bitmap.h : (d.defBitmap || (d.defBitmap = newObj({ type: 'bitmap', surface: d.defSurface || d.surface }))); d.bitmap = o; d.surface = o.surface; d.clip = { l: 0, t: 0, r: o.surface.w, b: o.surface.h }; return old; }
      if (o.type === 'region') { d.clip = clipFromRegion(d, o); return 2; }
      const k = selectByType[o.type]; if (!k) return 0; const old = d[k].h; d[k] = o; return old;
    }],
    GetObjectA: [3, (h, n, buf) => {
      const o = obj(h); if (!o) return 0;
      if (o.type === 'bitmap') { if (!buf) return 24; const s = o.surface; w32(buf, 0); w32(buf + 4, s.w); w32(buf + 8, s.h); w32(buf + 12, s.mono ? ((s.w + 15) >> 4) << 1 : (s.w + 1) & ~1); rt.w16(buf + 16, 1); rt.w16(buf + 18, s.mono ? 1 : 8); w32(buf + 20, s.dib ? s.base : 0); return 24; }
      if (o.type === 'font') { if (!buf) return 60; m8.fill(0, buf, buf + Math.min(n, 60)); if (o.logfont) m8.set(o.logfont.subarray(0, Math.min(n, 60)), buf); else { w32(buf, -o.height); w32(buf + 16, o.weight); rt.putStr(buf + 28, o.face, 32); } return Math.min(n, 60); }
      if (o.type === 'pen') { if (!buf) return 16; w32(buf, o.style); w32(buf + 4, o.width); w32(buf + 8, 0); w32(buf + 12, o.color); return 16; }
      if (o.type === 'brush') { if (!buf) return 12; w32(buf, o.null ? 1 : 0); w32(buf + 4, o.color | 0); w32(buf + 8, 0); return 12; }
      if (o.type === 'palette') { if (buf) rt.w16(buf, o.n); return 2; }
      return 0;
    }],
    // palettes
    SelectPalette: [3, (h, hp) => { const d = DC(h), p = obj(hp); if (!d || !p) return 0; const old = d.pal.h; d.pal = p; return old; }],
    RealizePalette: [1, h => {
      const d = DC(h); if (!d || !d.surface.screen || d.pal.def) return 0; const p = d.pal; let n = 0;
      for (let i = 0; i < p.n && i < 256; i++) { const s = palSlot(p, i); if (s < 10 || s > 245) continue; if (sysPal[s] !== p.entries[i]) { setSys(s, p.entries[i]); n++; } }
      G.realized = p; if (n) { G.palVersion++; G.dirty++; }
      return n;
    }],
    AnimatePalette: [4, (hp, start, n, pe) => {
      const p = obj(hp); if (!p) return 0;
      for (let i = 0; i < n; i++) { const k = start + i; if (k > 255) break; p.entries[k] = u32(pe + 4 * i) & 0xffffff; if (G.realized === p) { const s = palSlot(p, k); if (s >= 10 && s <= 245) setSys(s, p.entries[k]); } }
      if (G.realized === p) { G.palVersion++; G.dirty++; }
      return 1;
    }],
    GetSystemPaletteEntries: [4, (h, start, n, out) => { if (out) for (let i = 0; i < n; i++) { const c = sysPal[(start + i) & 255]; w32(out + 4 * i, c); } return n; }],
    GetNearestPaletteIndex: [2, (hp, c) => { const p = obj(hp); return p ? nearestIn(p.entries, Math.min(256, p.n), c) : 0; }],
    // DC state
    SetTextColor: [2, (h, c) => { const d = DC(h); if (!d) return -1; const o = d.textColor; d.textColor = c; return o; }], GetTextColor: [1, h => DC(h) ? DC(h).textColor : 0],
    SetBkColor: [2, (h, c) => { const d = DC(h); if (!d) return -1; const o = d.bkColor; d.bkColor = c; return o; }], GetBkColor: [1, h => DC(h) ? DC(h).bkColor : 0],
    SetBkMode: [2, (h, mode) => { const d = DC(h); if (!d) return 0; const o = d.bkMode; d.bkMode = mode; return o; }], GetBkMode: [1, h => DC(h) ? DC(h).bkMode : 0],
    SetTextAlign: [2, (h, a) => { const d = DC(h); if (!d) return -1; const o = d.align; d.align = a; return o; }], GetTextAlign: [1, h => DC(h) ? DC(h).align : 0],
    SetStretchBltMode: [2, (h, mode) => { const d = DC(h); if (!d) return 0; const o = d.stretch; d.stretch = mode; return o; }],
    SetMapMode: [2, () => 1], SetViewportExtEx: [4, () => 1], SetWindowExtEx: [4, () => 1], ScaleViewportExtEx: [6, () => 1], ScaleWindowExtEx: [6, () => 1],
    SetViewportOrgEx: [4, (h, x, y, old) => { const d = DC(h); if (!d) return 0; if (old) { w32(old, d.vx); w32(old + 4, d.vy); } d.vx = x; d.vy = y; return 1; }],
    OffsetViewportOrgEx: [4, (h, x, y, old) => { const d = DC(h); if (!d) return 0; if (old) { w32(old, d.vx); w32(old + 4, d.vy); } d.vx += x; d.vy += y; return 1; }],
    DPtoLP: [3, (h, pts, n) => { const d = DC(h); if (!d) return 0; for (let i = 0; i < n; i++) { w32(pts + 8 * i, i32(pts + 8 * i) - d.vx); w32(pts + 8 * i + 4, i32(pts + 8 * i + 4) - d.vy); } return 1; }],
    SaveDC: [1, h => { const d = DC(h); if (!d) return 0; const c = Object.assign({}, d); c.saved = null; c.clip = Object.assign({}, d.clip); d.saved.push(c); return d.saved.length; }],
    RestoreDC: [2, (h, n) => { const d = DC(h); if (!d || !d.saved.length) return 0; let c; if (n < 0) { for (let i = 0; i < -n && d.saved.length; i++) c = d.saved.pop(); } else { while (d.saved.length >= n && d.saved.length) c = d.saved.pop(); } if (!c) return 0; const st = d.saved; Object.assign(d, c); d.saved = st; return 1; }],
    // clipping / regions
    CreateRectRgnIndirect: [1, p => newObj({ type: 'region', rect: getRect(p) })],
    CreateRoundRectRgn: [6, (l, t, r, b) => newObj({ type: 'region', rect: { l, t, r, b } })],
    SelectClipRgn: [2, (h, hr) => { const d = DC(h); if (!d) return 0; const o = obj(hr); d.clip = o ? clipFromRegion(d, o) : { l: 0, t: 0, r: d.surface.w, b: d.surface.h }; if (!o && d.baseClip) d.clip = Object.assign({}, d.baseClip); return 2; }],
    GetRgnBox: [2, (hr, p) => { const o = obj(hr); if (!o) return 0; putRect(p, o.rect); return 2; }],
    GetClipBox: [2, (h, p) => { const d = DC(h); if (!d) return 0; putRect(p, { l: d.clip.l - d.ox - d.vx, t: d.clip.t - d.oy - d.vy, r: d.clip.r - d.ox - d.vx, b: d.clip.b - d.oy - d.vy }); return d.clip.r > d.clip.l && d.clip.b > d.clip.t ? 2 : 1; }],
    PtVisible: [3, (h, x, y) => { const d = DC(h); if (!d) return 0; x = X(d, x); y = Y(d, y); return x >= d.clip.l && x < d.clip.r && y >= d.clip.t && y < d.clip.b ? 1 : 0; }],
    RectVisible: [2, (h, p) => { const d = DC(h); if (!d) return 0; const r = getRect(p); return X(d, r.r) > d.clip.l && X(d, r.l) < d.clip.r && Y(d, r.b) > d.clip.t && Y(d, r.t) < d.clip.b ? 1 : 0; }],
    FillRgn: [3, (h, hr, hb) => { const d = DC(h), o = obj(hr), b = obj(hb); if (!d || !o || !b) return 0; fill(d, X(d, o.rect.l), Y(d, o.rect.t), X(d, o.rect.r), Y(d, o.rect.b), colorIndex(d, b.color)); return 1; }],
    // drawing
    PatBlt: [6, (h, x, y, w, hh, rop) => { const d = DC(h); if (!d) return 0; const bi = brushIdx(d); if ((rop >>> 0) === 0xF00021) { if (bi >= 0) fill(d, X(d, x), Y(d, y), X(d, x + w), Y(d, y + hh), bi); } else blit(d, X(d, x), Y(d, y), w, hh, null, 0, 0, w, hh, null, rop, null, Math.max(0, bi)); return 1; }],
    Rectangle: [5, (h, l, t, r, b) => { const d = DC(h); if (!d) return 0; const bi = brushIdx(d), pi = penIdx(d); l = X(d, l); r = X(d, r); t = Y(d, t); b = Y(d, b); if (bi >= 0) fill(d, l, t, r, b, bi); if (pi >= 0) { fill(d, l, t, r, t + 1, pi); fill(d, l, b - 1, r, b, pi); fill(d, l, t, l + 1, b, pi); fill(d, r - 1, t, r, b, pi); } return 1; }],
    RoundRect: [7, (h, l, t, r, b, ew, eh) => {
      const d = DC(h); if (!d) return 0; const bi = brushIdx(d), pi = penIdx(d); l = X(d, l); r = X(d, r); t = Y(d, t); b = Y(d, b);
      const rx = Math.min(ew, r - l) >> 1, ry = Math.min(eh, b - t) >> 1;
      for (let y = t; y < b; y++) {
        let inset = 0; const dyTop = t + ry - y, dyBot = y - (b - 1 - ry), dd = Math.max(dyTop, dyBot);
        if (dd > 0 && ry > 0) inset = Math.round(rx * (1 - Math.sqrt(Math.max(0, 1 - (dd / ry) * (dd / ry)))));
        if (bi >= 0) fill(d, l + inset, y, r - inset, y + 1, bi);
        if (pi >= 0) { if (y === t || y === b - 1) fill(d, l + inset, y, r - inset, y + 1, pi); else { fill(d, l + inset, y, l + inset + 1, y + 1, pi); fill(d, r - inset - 1, y, r - inset, y + 1, pi); } }
      }
      return 1;
    }],
    Ellipse: [5, (h, l, t, r, b) => { const d = DC(h); if (!d) return 0; ellipse(d, X(d, l), Y(d, t), X(d, r), Y(d, b), brushIdx(d), penIdx(d)); return 1; }],
    Polygon: [3, (h, pts, n) => { const d = DC(h); if (!d) return 0; const a = []; for (let i = 0; i < n; i++) a.push([X(d, i32(pts + 8 * i)), Y(d, i32(pts + 8 * i + 4))]); polygon(d, a, brushIdx(d), penIdx(d), d.pen.width); return 1; }],
    MoveToEx: [4, (h, x, y, old) => { const d = DC(h); if (!d) return 0; if (old) { w32(old, d.cx); w32(old + 4, d.cy); } d.cx = x; d.cy = y; return 1; }],
    LineTo: [3, (h, x, y) => { const d = DC(h); if (!d) return 0; const pi = penIdx(d); if (pi >= 0) line(d, X(d, d.cx), Y(d, d.cy), X(d, x), Y(d, y), pi, d.pen.width); d.cx = x; d.cy = y; return 1; }],
    StretchDIBits: [13, (h, xd, yd, wd, hd, xs, ys, ws, hs, bits, bmi, usage, rop) => {
      const d = DC(h); if (!d || !bits || !bmi) return 0;
      const s = dibInfo(bmi, bits, usage, d), top = s.bottomUp || s.temp ? s.h - ys - hs : ys;
      blit(d, X(d, xd), Y(d, yd), wd, hd, s, xs, top, ws, hs, usage === 1 && !d.surface.colors ? palXlat(d, bmi) : xlatFor(s, d, null), rop, null, Math.max(0, brushIdx(d)));
      if (s.temp) rt.free(s.base);
      return hs;
    }],
    // text
    TextOutA: [5, (h, x, y, s, n) => { const d = DC(h); if (!d) return 0; textOut(d, x, y, rt.latin1(m8.subarray(s, s + n))); return 1; }],
    ExtTextOutA: [8, (h, x, y, opt, pr, s, n) => { const d = DC(h); if (!d) return 0; let orr = null, save = null; if (pr && (opt & 6)) { const r = getRect(pr), dr = { l: X(d, r.l), t: Y(d, r.t), r: X(d, r.r), b: Y(d, r.b) }; if (opt & 2) orr = dr; if (opt & 4) { save = d.clip; d.clip = { l: Math.max(save.l, dr.l), t: Math.max(save.t, dr.t), r: Math.min(save.r, dr.r), b: Math.min(save.b, dr.b) }; } } const bm = d.bkMode; if (orr) d.bkMode = 1; textOut(d, x, y, s ? rt.latin1(m8.subarray(s, s + n)) : '', orr); d.bkMode = bm; if (save) d.clip = save; return 1; }],
    GetTextExtentPointA: [4, (h, s, n, out) => { const d = DC(h); if (!d) return 0; const mt = measure(d.font, rt.latin1(m8.subarray(s, s + n))); w32(out, mt.w); w32(out + 4, mt.h); return 1; }],
    GetTextExtentPoint32A: [4, (h, s, n, out) => A.GetTextExtentPointA[1](h, s, n, out)],
    GetTextMetricsA: [2, (h, p) => { const d = DC(h); if (!d) return 0; const mt = measure(d.font, 'x'); m8.fill(0, p, p + 56); w32(p, mt.h); w32(p + 4, mt.ascent); w32(p + 8, mt.descent); w32(p + 12, mt.internal | 0); w32(p + 16, mt.external | 0); w32(p + 20, mt.avg); w32(p + 24, mt.max); w32(p + 28, d.font.weight || 400); w32(p + 36, 96); w32(p + 40, 96); m8[p + 44] = 32; m8[p + 45] = 255; m8[p + 46] = 31; m8[p + 47] = 32; m8[p + 51] = d.font.fixed ? 0 : 0x27; return 1; }],
    AddFontResourceA: [1, p => { const path = rt.str(p), data = rt.vfsRead(path); if (data && host().addFont) host().addFont(path, data); return data ? 1 : 0; }],
    RemoveFontResourceA: [1, () => 1],
    GdiFlush: [0, () => 1],
    // printing: not available
    StartDocA: [2, () => -1], StartPage: [1, () => -1], EndPage: [1, () => -1], EndDoc: [1, () => -1], SetAbortProc: [2, () => -1], Escape: [5, () => 0],
  };
  function clipFromRegion(d, o) { const b = d.baseClip || { l: 0, t: 0, r: d.surface.w, b: d.surface.h }; return { l: Math.max(b.l, X(d, o.rect.l)), t: Math.max(b.t, Y(d, o.rect.t)), r: Math.min(b.r, X(d, o.rect.r)), b: Math.min(b.b, Y(d, o.rect.b)) }; }
  function palXlat(d, bmi) { const size = u32(bmi), t = new Uint8Array(256); let used = u32(bmi + 32) || 256; for (let i = 0; i < used && i < 256; i++) t[i] = palSlot(d.pal, rt.u16(bmi + size + 2 * i)); return t; }
  function bitblt(hd, x, y, w, h, hs, sx, sy, sw, sh, rop) {
    const d = DC(hd), s = DC(hs); if (!d) return 0;
    if (!s) { blit(d, X(d, x), Y(d, y), w, h, null, 0, 0, w, h, null, rop, null, Math.max(0, brushIdx(d))); return 1; }
    blit(d, X(d, x), Y(d, y), w, h, s.surface, X(s, sx), Y(s, sy), sw, sh, xlatFor(s.surface, d, s), rop, null, Math.max(0, brushIdx(d)));
    return 1;
  }
  G.bitblt = bitblt;
  A.BitBlt = [9, (hd, x, y, w, h, hs, sx, sy, rop) => bitblt(hd, x, y, w, h, hs, sx, sy, w, h, rop)];
  A.StretchBlt = [11, (hd, x, y, w, h, hs, sx, sy, sw, sh, rop) => bitblt(hd, x, y, w, h, hs, sx, sy, sw, sh, rop)];
  const WING = {
    WinGCreateDC: [0, () => A.CreateCompatibleDC[1]()],
    WinGRecommendDIBFormat: [1, p => { if (!p) return 0; m8.fill(0, p, p + 40); w32(p, 40); w32(p + 4, 320); w32(p + 8, 1); rt.w16(p + 12, 1); rt.w16(p + 14, 8); return 1; }],
    WinGCreateBitmap: [3, (h, bmi, ppBits) => {
      const w = i32(bmi + 4), hh = i32(bmi + 8), bpp = rt.u16(bmi + 14); if (bpp !== 8) { console.log('WinG: unsupported depth ' + bpp); return 0; }
      const size = u32(bmi), used = u32(bmi + 32) || 256, colors = new Uint32Array(256);
      for (let i = 0; i < used && i < 256; i++) { const p = bmi + size + 4 * i; colors[i] = RGB(m8[p + 2], m8[p + 1], m8[p]); }
      const stride = (w + 3) & ~3, ah = Math.abs(hh), base = rt.alloc(stride * ah);
      if (ppBits) w32(ppBits, base);
      return newObj({ type: 'bitmap', surface: { w, h: ah, stride, base, bottomUp: hh > 0, colors, ver: 'w' + (surfVer++), dib: true, owned: true } });
    }],
    WinGBitBlt: [8, (hd, x, y, w, h, hs, sx, sy) => bitblt(hd, x, y, w, h, hs, sx, sy, w, h, 0xCC0020)],
    WinGStretchBlt: [10, (hd, x, y, w, h, hs, sx, sy, sw, sh) => bitblt(hd, x, y, w, h, hs, sx, sy, sw, sh, 0xCC0020)],
  };
  rt.registerApis({ GDI32: A, WING32: WING });
}
if (typeof module !== 'undefined') module.exports = install; else globalThis.TFF_GDI32 = install;
})();
