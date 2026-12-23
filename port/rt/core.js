// Runtime core: guest memory, PE loader, heap, API thunks. Works in Node and in a browser worker.
(function () {
'use strict';
const MEM_SIZE = 0x10000000;           // 256 MB guest address space
const THUNK_BASE = 0x30000, TEB = 0x20000, STACK_TOP = 0x3ff000, HEAP_BASE = 0x1000000;
const RET_SENTINEL = 0x2fff0;

function createRuntime(opts) {
  const buffer = opts.buffer || new ArrayBuffer(MEM_SIZE);
  const rt = {
    buffer, m8: new Uint8Array(buffer), dv: new DataView(buffer), TEB,
    F: new Map(), apiLog: [], modules: new Map(), opts, lastError: 0, exitCode: null,
  };
  const regs = new ArrayBuffer(32);
  rt.R = new Int32Array(regs); rt.R16 = new Uint16Array(regs); rt.R8 = new Uint8Array(regs);
  const { R, m8, dv } = rt;

  // ---- memory helpers
  rt.u32 = a => dv.getUint32(a, true); rt.i32 = a => dv.getInt32(a, true);
  rt.u16 = a => dv.getUint16(a, true); rt.i16 = a => dv.getInt16(a, true);
  rt.w32 = (a, v) => dv.setInt32(a, v, true); rt.w16 = (a, v) => dv.setUint16(a, v, true);
  rt.str = (p, max) => { if (!p) return null; let e = p; const lim = max === undefined ? MEM_SIZE : p + max; while (e < lim && m8[e]) e++; let s = ''; for (let i = p; i < e; i += 8192) s += String.fromCharCode.apply(null, m8.subarray(i, Math.min(e, i + 8192))); return s; };
  rt.wstr = (p, max) => { if (!p) return null; let s = ''; for (let i = 0; max === undefined || i < max; i++) { const c = dv.getUint16(p + 2 * i, true); if (!c) break; s += String.fromCharCode(c); } return s; };
  // write a C string, at most max bytes including the terminator; returns characters written
  rt.putStr = (p, s, max) => { let n = s.length; if (max !== undefined && n > max - 1) n = Math.max(0, max - 1); for (let i = 0; i < n; i++) m8[p + i] = s.charCodeAt(i) & 255; if (max === undefined || max > 0) m8[p + n] = 0; return n; };
  rt.putWStr = (p, s, max) => { let n = s.length; if (max !== undefined && n > max - 1) n = Math.max(0, max - 1); for (let i = 0; i < n; i++) dv.setUint16(p + 2 * i, s.charCodeAt(i), true); dv.setUint16(p + 2 * n, 0, true); return n; };
  rt.bytes = (p, n) => m8.subarray(p, p + n);

  // ---- heap: size-class free lists over a bump allocator; 8-byte header holds the block size
  let brk = HEAP_BASE; const freeLists = new Map();
  rt.alloc = (size, zero) => {
    size = Math.max(8, (size + 7) & ~7);
    const fl = freeLists.get(size); let p;
    if (fl && fl.length) { p = fl.pop(); if (zero !== false) m8.fill(0, p, p + size); }
    else { if (brk + size + 8 > MEM_SIZE) throw new Error('guest out of memory'); p = brk + 8; brk += size + 8; dv.setUint32(p - 8, size, true); }
    dv.setUint32(p - 4, 0xA110C, true);
    return p;
  };
  rt.free = p => { if (!p) return; if (dv.getUint32(p - 4, true) !== 0xA110C) return; dv.setUint32(p - 4, 0xF4EE, true); const s = dv.getUint32(p - 8, true); let fl = freeLists.get(s); if (!fl) freeLists.set(s, fl = []); fl.push(p); };
  rt.msize = p => dv.getUint32(p - 8, true);
  rt.realloc = (p, size, zero) => { if (!p) return rt.alloc(size, zero); const old = rt.msize(p); if (size <= old) return p; const q = rt.alloc(Math.max(size, old + (old >> 1)), zero); m8.copyWithin(q, p, p + old); rt.free(p); return q; };
  rt.allocAligned64k = size => { brk = (brk + 0xffff) & ~0xffff; const p = brk; brk += (size + 0xffff) & ~0xffff; if (brk > MEM_SIZE) throw new Error('guest out of memory'); return p; };
  rt.allocStr = s => { const p = rt.alloc(s.length + 1); rt.putStr(p, s); return p; };
  rt.heapUsed = () => brk - HEAP_BASE;

  // ---- API thunks
  const apis = {}; let nextThunk = THUNK_BASE; const thunkByName = new Map();
  rt.registerApis = table => { for (const dll in table) Object.assign(apis[dll.toUpperCase()] || (apis[dll.toUpperCase()] = {}), table[dll]); };
  rt.hasApi = (dll, name) => !!(apis[dll.toUpperCase()] || {})[name];
  rt.unimplemented = new Map();
  rt.thunkFor = (dll, name) => {
    const key = dll.toUpperCase().replace(/\.(DLL|DRV)$/, '') + '!' + name;
    if (thunkByName.has(key)) return thunkByName.get(key);
    const addr = nextThunk; nextThunk += 4; thunkByName.set(key, addr);
    rt.F.set(addr, () => {
      const def = (apis[key.split('!')[0]] || {})[name];
      if (!def) {
        rt.unimplemented.set(key, (rt.unimplemented.get(key) || 0) + 1);
        if (rt.opts.autoStub && rt.opts.nargs[key] !== undefined) { rt.apiLog.push('STUB ' + name); R[4] += 4 + 4 * rt.opts.nargs[key]; R[0] = 0; return; }
        throw new Error('unimplemented API ' + key + ' (called from ' + rt.u32(R[4]).toString(16) + ')');
      }
      const n = def[0], sp = R[4];
      if (rt.apiLog.length > 400) rt.apiLog.splice(0, 200);
      let r;
      if (n < 0) { rt.apiLog.push(name); r = def[1](sp + 4); R[4] = sp + 4; }
      else {
        const a = new Array(n); for (let i = 0; i < n; i++) a[i] = dv.getInt32(sp + 4 + 4 * i, true);
        rt.apiLog.push(name + '(' + a.map(x => (x >>> 0).toString(16)).join(',') + ')');
        r = def[1].apply(null, a);
        R[4] = sp + 4 + 4 * n;
      }
      if (r === undefined) r = 0; else if (r === true) r = 1; else if (r === false) r = 0;
      R[0] = r;
      if (rt.opts.traceApi) console.log('  api', rt.apiLog[rt.apiLog.length - 1], '->', (R[0] >>> 0).toString(16));
    });
    return addr;
  };
  rt.shadow = []; rt.retMismatch = (at, got, want) => { if (!rt.mismatches) rt.mismatches = []; if (rt.mismatches.length < 5) rt.mismatches.push('ret at ' + at.toString(16) + ' pops ' + (got >>> 0).toString(16) + ' expected ' + (want >>> 0).toString(16) + ' esp=' + (R[4] >>> 0).toString(16)); };
  rt.nofunc = a => { throw new Error('call to untranslated address ' + a.toString(16)); };
  rt.F.set(RET_SENTINEL, () => { throw new Error('return sentinel executed'); });

  // call guest code: stdcall/cdecl function at addr with 32-bit args; returns eax
  rt.call = (addr, ...args) => {
    const f = rt.F.get(addr >>> 0); if (!f) return rt.nofunc(addr >>> 0);
    const save = [R[3], R[5], R[6], R[7]], sp0 = R[4];
    for (let i = args.length - 1; i >= 0; i--) { R[4] -= 4; dv.setInt32(R[4], args[i], true); }
    R[4] -= 4; dv.setInt32(R[4], RET_SENTINEL, true);
    rt.shadow.push(RET_SENTINEL); f(); rt.shadow.pop();
    R[4] = sp0; R[3] = save[0]; R[5] = save[1]; R[6] = save[2]; R[7] = save[3];
    return R[0];
  };

  // ---- PE loader
  rt.mapImage = (file, name, wantBase) => {
    const f = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const pe = f.getUint32(0x3c, true), opt = pe + 24, nsec = f.getUint16(pe + 6, true), optsz = f.getUint16(pe + 20, true);
    const prefBase = f.getUint32(opt + 28, true), imageSize = f.getUint32(opt + 56, true), hdrSize = f.getUint32(opt + 60, true);
    const base = wantBase ? prefBase : rt.allocAligned64k(imageSize);
    m8.set(file.subarray(0, hdrSize), base);
    for (let i = 0; i < nsec; i++) {
      const s = opt + optsz + 40 * i, va = f.getUint32(s + 12, true), rs = f.getUint32(s + 16, true), ro = f.getUint32(s + 20, true), vs = f.getUint32(s + 8, true);
      m8.set(file.subarray(ro, ro + Math.min(rs, vs || rs)), base + va);
    }
    const dir = i => [f.getUint32(opt + 96 + 8 * i, true), f.getUint32(opt + 100 + 8 * i, true)];
    const mod = { name, base, size: imageSize, rsrc: dir(2)[0] ? base + dir(2)[0] : 0, entry: base + f.getUint32(opt + 16, true), importRva: dir(1)[0] };
    rt.modules.set(base, mod);
    return mod;
  };
  rt.bindImports = mod => {
    if (!mod.importRva) return;
    for (let d = mod.base + mod.importRva; rt.u32(d + 12); d += 20) {
      const dll = rt.str(mod.base + rt.u32(d + 12));
      let names = mod.base + (rt.u32(d) || rt.u32(d + 16)), iat = mod.base + rt.u32(d + 16);
      for (; rt.u32(names); names += 4, iat += 4) {
        const v = rt.u32(names);
        rt.w32(iat, rt.thunkFor(dll, (v & 0x80000000) ? '#' + (v & 0xffff) : rt.str(mod.base + v + 2)));
      }
    }
  };

  // ---- start-up state
  rt.initCpu = () => {
    R.fill(0); R[4] = STACK_TOP;
    rt.w32(TEB + 0, -1);            // SEH chain end
    rt.w32(TEB + 4, STACK_TOP + 0x1000); rt.w32(TEB + 8, 0x100000);
    rt.w32(TEB + 0x18, TEB);
  };
  return rt;
}
const api = { createRuntime, MEM_SIZE };
if (typeof module !== 'undefined') module.exports = api; else globalThis.TFF_CORE = api;
})();
