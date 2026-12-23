// WINMM (waveOut, mmio, timeGetTime) and MSACM32 (PCM conversion only).
// Sound data is handed to rt.host.audio(msg); buffer completion is timed here against rt.ticks().
(function () {
'use strict';
function install(rt) {
  const { m8 } = rt, u32 = rt.u32, w32 = rt.w32, u16 = rt.u16;
  const audio = msg => { if (msg.op !== 'write') log(msg.op, msg.dev); audioRaw(msg); };
  const log = (...a) => { if (rt.opts.traceAudio) console.log('audio:', Math.round(rt.ticks()), ...a); };
  const audioRaw = msg => { if (rt.host && rt.host.audio) rt.host.audio(msg); };
  const readFmt = p => ({ tag: u16(p), channels: u16(p + 2), rate: u32(p + 4), avg: u32(p + 8), align: u16(p + 12), bits: u16(p + 14) });
  const pcmOk = f => f.tag === 1 && (f.bits === 8 || f.bits === 16) && f.channels >= 1 && f.channels <= 2 && f.rate >= 4000 && f.rate <= 96000;

  // ---- waveOut
  const devs = new Map(); let nextDev = 0x7100;
  const WOM_OPEN = 0x3BB, WOM_CLOSE = 0x3BC, WOM_DONE = 0x3BD;
  function notify(d, msg, hdr) {
    if (d.cbType === 0x10000) { if (rt.user) rt.user.queue.push({ hwnd: d.cb, msg, wp: d.h, lp: hdr, time: rt.ticks(), pt: 0 }); }
    else if (d.cbType === 0x30000 && d.cb) rt.call(d.cb, d.h, msg, d.inst, hdr, 0);
  }
  function finish(d, q) { w32(q.hdr + 16, (u32(q.hdr + 16) & ~0x10) | 1); d.played += q.len; notify(d, WOM_DONE, q.hdr); }
  rt.pollAudio = () => {
    const now = rt.ticks();
    for (const d of devs.values()) { if (d.paused) continue; while (d.queue.length && d.queue[0].end <= now) finish(d, d.queue.shift()); }
  };
  const MM = {
    timeGetTime: [0, () => rt.ticks()],
    waveOutGetNumDevs: [0, () => 1],
    waveOutGetDevCapsA: [3, (dev, p, n) => { const b = new Uint8Array(52); const v = new DataView(b.buffer); v.setUint16(0, 1, true); v.setUint16(2, 1, true); v.setUint32(4, 0x100, true); b.set(rt.fromLatin1('Web Audio'), 8); v.setUint32(40, 0xFFF, true); v.setUint16(44, 2, true); v.setUint32(48, 0x0C, true); m8.set(b.subarray(0, Math.min(n, 52)), p); return 0; }],
    waveOutOpen: [6, (ph, dev, pfmt, cb, inst, flags) => {
      const f = readFmt(pfmt); log('open', JSON.stringify(f), 'flags', flags.toString(16));
      if (!pcmOk(f)) return 32;                       // WAVERR_BADFORMAT
      if (flags & 1) return 0;                        // WAVE_FORMAT_QUERY
      const d = { h: nextDev, fmt: f, cb, inst, cbType: flags & 0x70000, queue: [], end: 0, paused: false, pauseAt: 0, played: 0, volume: 0xFFFFFFFF | 0 };
      nextDev += 4; devs.set(d.h, d); if (ph) w32(ph, d.h);
      audio({ op: 'open', dev: d.h, rate: f.rate, channels: f.channels, bits: f.bits });
      notify(d, WOM_OPEN, 0); return 0;
    }],
    waveOutClose: [1, h => { const d = devs.get(h); if (!d) return 5; if (d.queue.length) return 33; devs.delete(h); audio({ op: 'close', dev: h }); notify(d, WOM_CLOSE, 0); return 0; }],
    waveOutPrepareHeader: [3, (h, hdr) => { w32(hdr + 16, u32(hdr + 16) | 2); return 0; }],
    waveOutUnprepareHeader: [3, (h, hdr) => { if (u32(hdr + 16) & 0x10) return 33; w32(hdr + 16, u32(hdr + 16) & ~2); return 0; }],
    waveOutWrite: [3, (h, hdr) => {
      const d = devs.get(h); if (!d) return 5;
      const data = u32(hdr), len = u32(hdr + 4), fl = u32(hdr + 16), loops = (fl & 4) ? Math.max(1, u32(hdr + 20)) : 1;
      const now = d.paused ? d.pauseAt : rt.ticks(), dur = len * loops * 1000 / (d.fmt.rate * d.fmt.align);
      const start = Math.max(now, d.end); d.end = start + dur;
      w32(hdr + 16, (fl & ~1) | 0x10);
      d.queue.push({ hdr, len: len * loops, start, end: d.end });
      log('write', len, 'bytes', Math.round(dur), 'ms');
      const pcm = m8.slice(data, data + len);
      audio({ op: 'write', dev: h, data: pcm, loops });
      return 0;
    }],
    waveOutReset: [1, h => { const d = devs.get(h); if (!d) return 5; audio({ op: 'reset', dev: h }); const q = d.queue; d.queue = []; d.end = 0; d.paused = false; d.played = 0; for (const x of q) { w32(x.hdr + 16, (u32(x.hdr + 16) & ~0x10) | 1); notify(d, WOM_DONE, x.hdr); } return 0; }],
    waveOutPause: [1, h => { const d = devs.get(h); if (!d) return 5; if (!d.paused) { d.paused = true; d.pauseAt = rt.ticks(); audio({ op: 'pause', dev: h }); } return 0; }],
    waveOutRestart: [1, h => { const d = devs.get(h); if (!d) return 5; if (d.paused) { const dt = rt.ticks() - d.pauseAt; d.paused = false; d.end += dt; for (const q of d.queue) { q.start += dt; q.end += dt; } audio({ op: 'resume', dev: h }); } return 0; }],
    waveOutSetVolume: [2, (h, v) => { const d = devs.get(h); if (d) d.volume = v; else rt.masterVolume = v; audio({ op: 'volume', dev: d ? h : 0, left: (v & 0xffff) / 0xffff, right: ((v >>> 16) & 0xffff) / 0xffff }); return 0; }],
    waveOutGetVolume: [2, (h, p) => { const d = devs.get(h); if (p) w32(p, d ? d.volume : (rt.masterVolume === undefined ? -1 : rt.masterVolume)); return 0; }],
    waveOutGetPosition: [3, (h, p) => {
      const d = devs.get(h); if (!d) return 5;
      let bytes = d.played; const now = d.paused ? d.pauseAt : rt.ticks(), q = d.queue[0];
      if (q && now > q.start) bytes += Math.min(q.len, Math.floor((now - q.start) * d.fmt.rate * d.fmt.align / 1000 / d.fmt.align) * d.fmt.align);
      const type = u32(p);
      if (type === 1) w32(p + 4, Math.floor(bytes * 1000 / (d.fmt.rate * d.fmt.align))); else if (type === 2) w32(p + 4, Math.floor(bytes / d.fmt.align)); else { w32(p, 4); w32(p + 4, bytes); }
      return 0;
    }],
    // ---- mmio (read-only files)
    mmioOpenA: [3, (name, info, flags) => {
      const path = name ? rt.str(name) : ''; const data = path ? rt.vfsRead(path) : null;
      log('mmioOpen', path, data ? data.length : 'missing');
      if (!data) { if (info) w32(info + 8, 257); return 0; }
      const f = { h: nextDev, data, pos: 0 }; nextDev += 4; files.set(f.h, f); return f.h;
    }],
    mmioClose: [2, h => files.delete(h) ? 0 : 5],
    mmioRead: [3, (h, buf, n) => { const f = files.get(h); if (!f) return -1; n = Math.max(0, Math.min(n, f.data.length - f.pos)); m8.set(f.data.subarray(f.pos, f.pos + n), buf); f.pos += n; return n; }],
    mmioSeek: [3, (h, off, origin) => { const f = files.get(h); if (!f) return -1; const p = origin === 0 ? off : origin === 1 ? f.pos + off : f.data.length + off; if (p < 0) return -1; f.pos = Math.min(p, f.data.length); return f.pos; }],
    mmioDescend: [4, (h, ck, parent, flags) => {
      const f = files.get(h); if (!f) return 5; const d = f.data, v = new DataView(d.buffer, d.byteOffset, d.byteLength);
      const limit = parent ? Math.min(d.length, u32(parent + 12) + u32(parent + 4)) : d.length;
      const wantId = u32(ck), wantType = u32(ck + 8);
      for (;;) {
        if (f.pos + 8 > limit) return 265;            // MMIOERR_CHUNKNOTFOUND
        const id = v.getUint32(f.pos, true), size = v.getUint32(f.pos + 4, true), isList = id === 0x46464952 || id === 0x5453494C;
        const type = isList && f.pos + 12 <= limit ? v.getUint32(f.pos + 8, true) : 0;
        const match = (flags & 0x10) ? id === wantId : (flags & 0x20) ? id === 0x46464952 && (!wantType || type === wantType) : (flags & 0x40) ? id === 0x5453494C && (!wantType || type === wantType) : true;
        if (match) { w32(ck, id); w32(ck + 4, size); w32(ck + 8, type); w32(ck + 12, f.pos + 8); w32(ck + 16, 0); f.pos += isList ? 12 : 8; return 0; }
        f.pos += 8 + size + (size & 1);
      }
    }],
    mmioAscend: [3, (h, ck) => { const f = files.get(h); if (!f) return 5; const size = u32(ck + 4); f.pos = Math.min(f.data.length, u32(ck + 12) + size + (size & 1)); return 0; }],
  };
  const files = new Map();

  // ---- ACM: PCM to PCM (bits, channels, sample rate)
  const streams = new Map();
  const ACM = {
    acmStreamOpen: [8, (ph, had, psrc, pdst, filter, cb, inst, flags) => {
      const src = readFmt(psrc), dst = readFmt(pdst); log('acmStreamOpen', JSON.stringify(src), '->', JSON.stringify(dst), 'flags', flags.toString(16));
      if (!pcmOk(src) || !pcmOk(dst)) return 512;    // ACMERR_NOTPOSSIBLE
      if (flags & 1) return 0;
      const s = { h: nextDev, src, dst, frac: 0 }; nextDev += 4; streams.set(s.h, s); if (ph) w32(ph, s.h); return 0;
    }],
    acmStreamClose: [2, h => streams.delete(h) ? 0 : 5],
    acmStreamPrepareHeader: [3, (h, p) => { w32(p + 4, u32(p + 4) | 0x20000); return 0; }],
    acmStreamUnprepareHeader: [3, (h, p) => { w32(p + 4, u32(p + 4) & ~0x20000); return 0; }],
    acmStreamConvert: [3, (h, p) => {
      const s = streams.get(h); if (!s) return 5;
      const src = u32(p + 12), srcLen = u32(p + 16), dst = u32(p + 28), dstLen = u32(p + 32), a = s.src, b = s.dst;
      const inFrames = Math.floor(srcLen / a.align), maxOut = Math.floor(dstLen / b.align), step = a.rate / b.rate;
      const sample = (i, c) => { const o = src + i * a.align + (a.channels === 2 ? c : 0) * (a.bits >> 3); return a.bits === 8 ? (m8[o] - 128) << 8 : ((m8[o] | (m8[o + 1] << 8)) << 16) >> 16; };
      let out = 0, pos = s.frac;
      for (; out < maxOut && pos < inFrames; out++, pos += step) {
        const i = Math.floor(pos);
        for (let c = 0; c < b.channels; c++) {
          let v = a.channels === 2 && b.channels === 1 ? (sample(i, 0) + sample(i, 1)) >> 1 : sample(i, c);
          const o = dst + out * b.align + c * (b.bits >> 3);
          if (b.bits === 8) m8[o] = (v >> 8) + 128; else { m8[o] = v & 255; m8[o + 1] = (v >> 8) & 255; }
        }
      }
      const used = Math.min(inFrames, Math.floor(pos)); s.frac = pos - used;
      w32(p + 20, used * a.align); w32(p + 36, out * b.align); w32(p + 4, u32(p + 4) | 0x10000);
      return 0;
    }],
  };
  rt.registerApis({ WINMM: MM, MSACM32: ACM });
}
if (typeof module !== 'undefined') module.exports = install; else globalThis.TFF_WINMM = install;
})();
