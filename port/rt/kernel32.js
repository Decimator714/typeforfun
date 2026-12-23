// KERNEL32 replacement: files (virtual file system), memory, strings, modules/resources, profiles.
(function () {
'use strict';
function install(rt) {
  const { m8, dv } = rt;
  const u32 = rt.u32, w32 = rt.w32;
  const INVALID = -1;

  // ---- virtual file system: upper-cased guest path -> { name, data | load() }
  const vfs = rt.vfs = new Map();
  rt.vfsAdd = (path, dataOrLoader) => vfs.set(path.toUpperCase(), typeof dataOrLoader === 'function' ? { name: path, load: dataOrLoader, data: null } : { name: path, data: dataOrLoader });
  rt.vfsDirty = new Set();
  let cwd = 'C:\\TFF';
  const norm = p => {
    p = p.replace(/\//g, '\\');
    if (!/^[A-Za-z]:/.test(p)) p = p.startsWith('\\') ? 'C:' + p : cwd + '\\' + p;
    const parts = [];
    for (const s of p.slice(3).split('\\')) { if (s === '' || s === '.') continue; if (s === '..') parts.pop(); else parts.push(s); }
    return p.slice(0, 2).toUpperCase() + '\\' + parts.join('\\');
  };
  rt.vfsRead = path => { const e = vfs.get(norm(path).toUpperCase()); if (!e) return null; if (!e.data) e.data = e.load(); return e.data; };
  const isDir = P => { if (/^[A-Z]:\\?$/.test(P)) return true; const pre = P + '\\'; for (const k of vfs.keys()) if (k.startsWith(pre)) return true; return false; };
  rt.vfsWrite = (path, data) => { const n = norm(path); vfs.set(n.toUpperCase(), { name: n, data }); rt.vfsDirty.add(n.toUpperCase()); if (rt.onFileChange) rt.onFileChange(n, data); };

  const handles = new Map(); let nextHandle = 0x100;
  const newHandle = o => { const h = nextHandle; nextHandle += 4; handles.set(h, o); return h; };
  rt.handles = handles; rt.newHandle = newHandle;

  function openFile(path, write, create, truncate, failIfExists) {
    const n = norm(path), key = n.toUpperCase(); let e = vfs.get(key);
    if (e && failIfExists) { rt.lastError = 80; return INVALID; }
    if (!e) { if (!create) { rt.lastError = isDir(key) ? 5 : 2; return INVALID; } e = { name: n, data: new Uint8Array(0) }; vfs.set(key, e); rt.vfsDirty.add(key); }
    if (!e.data) e.data = e.load();
    if (truncate) { e.data = new Uint8Array(0); rt.vfsDirty.add(key); }
    return newHandle({ type: 'file', e, key, pos: 0, write });
  }
  function fread(h, buf, n) { const f = handles.get(h); if (!f || f.type !== 'file') return -1; const d = f.e.data; n = Math.max(0, Math.min(n >>> 0, d.length - f.pos)); m8.set(d.subarray(f.pos, f.pos + n), buf); f.pos += n; return n; }
  function fwrite(h, buf, n) {
    const f = handles.get(h); n >>>= 0;
    if (f && f.type === 'std') { const s = rt.str(buf, n); if (rt.opts.onStdout) rt.opts.onStdout(s); return n; }
    if (!f || f.type !== 'file') return -1;
    const end = f.pos + n;
    if (end > f.e.data.length) { const d = new Uint8Array(end); d.set(f.e.data); f.e.data = d; }
    f.e.data.set(m8.subarray(buf, buf + n), f.pos); f.pos = end; rt.vfsDirty.add(f.key); f.dirty = true; return n;
  }
  function fseek(h, off, method) { const f = handles.get(h); if (!f || f.type !== 'file') return -1; f.pos = Math.max(0, (method === 0 ? 0 : method === 1 ? f.pos : f.e.data.length) + off); return f.pos; }
  function fclose(h) { const f = handles.get(h); if (!f) return 0; if (f.type === 'file' && f.dirty && rt.onFileChange) rt.onFileChange(f.e.name, f.e.data); handles.delete(h); return 1; }

  // FILETIME for a fixed date keeps runs reproducible
  const putFileTime = p => { w32(p, 0xd53e8000 | 0); w32(p + 4, 0x01bd0000); };
  const now = () => rt.opts.now ? rt.opts.now() : new Date();
  const putSystemTime = (p, d) => { const v = [d.getFullYear(), d.getMonth() + 1, d.getDay(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]; v.forEach((x, i) => dv.setUint16(p + 2 * i, x, true)); };

  // ---- find files
  function wildcard(pat) { return new RegExp('^' + pat.toUpperCase().replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'); }
  function listDir(pattern) {
    const n = norm(pattern).toUpperCase(), i = n.lastIndexOf('\\'), dir = n.slice(0, i + 1), re = wildcard(n.slice(i + 1) === '*.*' ? '*' : n.slice(i + 1));
    const out = new Map();
    for (const [k, e] of vfs) {
      if (!k.startsWith(dir)) continue;
      const rest = k.slice(dir.length), j = rest.indexOf('\\');
      const nm = j < 0 ? rest : rest.slice(0, j);
      if (re.test(nm) && !out.has(nm)) out.set(nm, { name: e.name.slice(dir.length, dir.length + nm.length), dir: j >= 0, e });
    }
    return [...out.values()];
  }
  function putFindData(p, it) {
    m8.fill(0, p, p + 318);
    w32(p, it.dir ? 0x10 : 0x20); putFileTime(p + 4); putFileTime(p + 12); putFileTime(p + 20);
    if (!it.dir) { if (!it.e.data) it.e.data = it.e.load(); w32(p + 32, it.e.data.length); }
    rt.putStr(p + 44, it.name, 260); rt.putStr(p + 304, it.name.toUpperCase(), 14);
  }

  // ---- character classification (Latin-1)
  function ctype1(c) {
    let t = 0;
    if (c >= 0x41 && c <= 0x5a || c >= 0xc0 && c <= 0xde && c !== 0xd7) t |= 0x101;
    if (c >= 0x61 && c <= 0x7a || c >= 0xdf && c <= 0xff && c !== 0xf7) t |= 0x102;
    if (c >= 0x30 && c <= 0x39) t |= 0x84;
    if (c >= 0x41 && c <= 0x46 || c >= 0x61 && c <= 0x66) t |= 0x80;
    if (c === 0x20 || c >= 9 && c <= 13 || c === 0xa0) t |= 8;
    if (c === 0x20 || c === 9) t |= 0x40;
    if (c < 0x20 || c === 0x7f || c >= 0x80 && c < 0xa0) t |= 0x20;
    if (c > 0x20 && c < 0x7f && !(t & 0x107) || c > 0xa0 && c < 0xc0 || c === 0xd7 || c === 0xf7) t |= 0x10;
    return t;
  }
  const up = c => (c >= 0x61 && c <= 0x7a || c >= 0xe0 && c <= 0xfe && c !== 0xf7) ? c - 32 : c;
  const lo = c => (c >= 0x41 && c <= 0x5a || c >= 0xc0 && c <= 0xde && c !== 0xd7) ? c + 32 : c;
  rt.upper = up; rt.lower = lo;
  function lcmap(flags, src, n, dst, dn, wide) {
    const get = wide ? i => dv.getUint16(src + 2 * i, true) : i => m8[src + i], put = wide ? (i, c) => dv.setUint16(dst + 2 * i, c, true) : (i, c) => { m8[dst + i] = c; };
    if (n < 0) { n = 0; while (get(n)) n++; n++; }
    if (dn === 0) return n;
    if (dn < n) { rt.lastError = 122; return 0; }
    for (let i = 0; i < n; i++) { let c = get(i); if (c < 256) { if (flags & 0x200) c = up(c); else if (flags & 0x100) c = lo(c); } put(i, c); }
    return n;
  }
  function compare(a, an, b, bn, flags, wide) {
    const ga = wide ? i => dv.getUint16(a + 2 * i, true) : i => m8[a + i], gb = wide ? i => dv.getUint16(b + 2 * i, true) : i => m8[b + i];
    if (an < 0) { an = 0; while (ga(an)) an++; } if (bn < 0) { bn = 0; while (gb(bn)) bn++; }
    for (let i = 0; i < Math.min(an, bn); i++) { let x = ga(i), y = gb(i); if (flags & 1) { x = up(x); y = up(y); } if (x !== y) return x < y ? 1 : 3; }
    return an === bn ? 2 : an < bn ? 1 : 3;
  }
  const lstrcmp = (a, b, ci) => { const r = compare(a, -1, b, -1, ci ? 1 : 0, false); return r - 2; };

  // ---- INI files
  function iniPath(file) { const f = rt.str(file) || 'WIN.INI'; return /[\\\/:]/.test(f) ? f : 'C:\\WINDOWS\\' + f; }
  function iniParse(path) {
    const d = rt.vfsRead(path), secs = []; if (!d) return secs;
    let cur = null;
    for (const line of rt.latin1(d).split(/\r?\n/)) {
      const t = line.trim(); let mm;
      if ((mm = /^\[(.*)\]/.exec(t))) { cur = { name: mm[1], keys: [] }; secs.push(cur); }
      else if (cur && t && t[0] !== ';') { const i = t.indexOf('='); if (i > 0) cur.keys.push([t.slice(0, i).trim(), t.slice(i + 1).trim()]); }
    }
    return secs;
  }
  rt.latin1 = d => { let s = ''; for (let i = 0; i < d.length; i += 8192) s += String.fromCharCode.apply(null, d.subarray(i, i + 8192)); return s; };
  rt.fromLatin1 = s => { const d = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) d[i] = s.charCodeAt(i) & 255; return d; };
  function iniGet(file, sec, key) {
    const s = iniParse(iniPath(file)).find(x => x.name.toUpperCase() === sec.toUpperCase()); if (!s) return null;
    if (key === null) return s.keys.map(k => k[0]);
    const k = s.keys.find(x => x[0].toUpperCase() === key.toUpperCase()); return k ? k[1] : null;
  }
  function iniSet(file, sec, key, val) {
    const path = iniPath(file), secs = iniParse(path);
    let s = secs.find(x => x.name.toUpperCase() === sec.toUpperCase());
    if (key === null) { if (s) secs.splice(secs.indexOf(s), 1); }
    else {
      if (!s) secs.push(s = { name: sec, keys: [] });
      const i = s.keys.findIndex(x => x[0].toUpperCase() === key.toUpperCase());
      if (val === null) { if (i >= 0) s.keys.splice(i, 1); } else if (i >= 0) s.keys[i][1] = val; else s.keys.push([key, val]);
    }
    rt.vfsWrite(path, rt.fromLatin1(secs.map(x => '[' + x.name + ']\r\n' + x.keys.map(k => k[0] + '=' + k[1] + '\r\n').join('')).join('\r\n')));
  }
  rt.iniGet = iniGet;

  // ---- modules and resources
  const EXE_PATH = 'C:\\TFF\\TFF32.EXE';
  const modByName = new Map();
  function loadLibrary(name) {
    const base = name.replace(/^.*[\\\/]/, '').toUpperCase();
    for (const dll of ['KERNEL32', 'USER32', 'GDI32', 'WINMM', 'WING32', 'MSACM32', 'COMCTL32', 'COMDLG32', 'ADVAPI32', 'SHELL32', 'WINSPOOL'])
      if (base === dll + '.DLL' || base === dll || base === dll + '.DRV') return rt.systemModule(dll);
    const n = norm(name).toUpperCase();
    if (modByName.has(n)) { const mod = modByName.get(n); mod.refs++; return mod.base; }
    const d = rt.vfsRead(n); if (!d) { rt.lastError = 126; return 0; }
    const mod = rt.mapImage(d, n, false); mod.refs = 1; modByName.set(n, mod);
    return mod.base;
  }
  const sysMods = new Map();
  rt.systemModule = dll => { if (!sysMods.has(dll)) { const b = rt.allocAligned64k(0x1000); sysMods.set(dll, b); rt.modules.set(b, { name: dll, base: b, system: true }); } return sysMods.get(dll); };
  // resource directory walk: type, name, first language
  function resEntry(dirAddr, rsrc, id) {
    const named = u32(dirAddr + 12) & 0xffff, ids = u32(dirAddr + 12) >>> 16;
    for (let i = 0; i < named + ids; i++) {
      const e = dirAddr + 16 + 8 * i, nm = u32(e), offv = u32(e + 4);
      if (typeof id === 'string') {
        if (!(nm & 0x80000000)) continue;
        const sp = rsrc + (nm & 0x7fffffff), len = rt.u16(sp); let s = '';
        for (let k = 0; k < len; k++) s += String.fromCharCode(rt.u16(sp + 2 + 2 * k));
        if (s.toUpperCase() === id.toUpperCase()) return offv;
      } else if (id === null || (!(nm & 0x80000000) && nm === id)) return offv;
    }
    return null;
  }
  const resId = p => { if ((p >>> 0) < 0x10000) return p >>> 0; const s = rt.str(p); return s[0] === '#' ? parseInt(s.slice(1), 10) : s; };
  rt.findResource = (hmod, name, type) => {
    const mod = rt.modules.get(hmod || rt.exe.base); if (!mod || !mod.rsrc) return 0;
    let o = resEntry(mod.rsrc, mod.rsrc, type); if (o === null || !(o & 0x80000000)) return 0;
    o = resEntry(mod.rsrc + (o & 0x7fffffff), mod.rsrc, name); if (o === null || !(o & 0x80000000)) return 0;
    o = resEntry(mod.rsrc + (o & 0x7fffffff), mod.rsrc, null); if (o === null || (o & 0x80000000)) return 0;
    return mod.rsrc + o;
  };
  rt.resourceData = (hmod, name, type) => { const h = rt.findResource(hmod, name, type); if (!h) return null; const mod = rt.modules.get(hmod || rt.exe.base); return { addr: mod.base + u32(h), size: u32(h + 4) }; };
  rt.resId = resId;

  const tls = []; const atoms = new Map(); let nextAtom = 0xC000;
  let cmdLine = 0, envBlock = 0;
  const gflags = new Map();

  const K = {
    // --- process / environment
    GetVersion: [0, () => 0x05650004],
    GetVersionExA: [1, p => { w32(p + 4, 4); w32(p + 8, 0); w32(p + 12, 1381); w32(p + 16, 2); rt.putStr(p + 20, 'Service Pack 6', 128); return 1; }],
    GetProcessVersion: [1, () => 0x00040000],
    GetCommandLineA: [0, () => cmdLine || (cmdLine = rt.allocStr('"' + EXE_PATH + '"'))],
    GetStartupInfoA: [1, p => { m8.fill(0, p, p + 68); w32(p, 68); }],
    GetModuleHandleA: [1, p => p ? (rt.str(p).toUpperCase().replace(/^.*\\/, '') === 'TFF32.EXE' ? rt.exe.base : loadLibrary(rt.str(p))) : rt.exe.base],
    GetModuleFileNameA: [3, (h, buf, n) => { const mod = rt.modules.get(h || rt.exe.base); return rt.putStr(buf, !h || h === rt.exe.base ? EXE_PATH : (mod ? mod.name : ''), n); }],
    GetEnvironmentStrings: [0, () => envBlock || (envBlock = rt.alloc(8))],
    GetEnvironmentStringsW: [0, () => 0],
    FreeEnvironmentStringsA: [1, () => 1], FreeEnvironmentStringsW: [1, () => 1],
    SetEnvironmentVariableA: [2, () => 1],
    ExitProcess: [1, code => { rt.exitCode = code; throw new rt.ExitProcess(code); }],
    GetCurrentProcess: [0, () => -1], GetCurrentThread: [0, () => -2], GetCurrentThreadId: [0, () => 1],
    SetErrorMode: [1, () => 0], GetLastError: [0, () => rt.lastError], SetLastError: [1, e => { rt.lastError = e; }],
    SetUnhandledExceptionFilter: [1, () => 0], UnhandledExceptionFilter: [1, () => 0],
    IsBadReadPtr: [2, p => p ? 0 : 1], IsBadWritePtr: [2, p => p ? 0 : 1], IsBadCodePtr: [1, p => rt.F.has(p >>> 0) ? 0 : 1],
    GetSystemDirectoryA: [2, (buf, n) => rt.putStr(buf, 'C:\\WINDOWS\\SYSTEM32', n)],
    GetTickCount: [0, () => rt.ticks()],
    GetLocalTime: [1, p => putSystemTime(p, now())],
    GetTimeZoneInformation: [1, p => { m8.fill(0, p, p + 172); return 0; }],
    FileTimeToLocalFileTime: [2, (a, b) => { w32(b, u32(a)); w32(b + 4, u32(a + 4)); return 1; }],
    FileTimeToSystemTime: [2, (a, p) => { const t = (BigInt(u32(a + 4)) << 32n) | BigInt(u32(a)); putSystemTime(p, new Date(Number(t / 10000n) - 11644473600000)); return 1; }],
    MulDiv: [3, (a, b, c) => c ? Math.round(a * b / c) : -1],
    // --- TLS, sync (single thread)
    TlsAlloc: [0, () => { tls.push(0); return tls.length - 1; }], TlsGetValue: [1, i => { rt.lastError = 0; return tls[i] | 0; }], TlsSetValue: [2, (i, v) => { tls[i] = v; return 1; }],
    InitializeCriticalSection: [1, () => 0], DeleteCriticalSection: [1, () => 0], EnterCriticalSection: [1, () => 0], LeaveCriticalSection: [1, () => 0],
    InterlockedIncrement: [1, p => { const v = rt.i32(p) + 1; w32(p, v); return v; }], InterlockedDecrement: [1, p => { const v = rt.i32(p) - 1; w32(p, v); return v; }],
    CreateEventA: [4, () => newHandle({ type: 'event' })], SetEvent: [1, () => 1], WaitForSingleObject: [2, () => 0],
    // --- memory
    HeapCreate: [3, () => 0x10000], HeapAlloc: [3, (h, fl, n) => rt.alloc(n, true)], HeapFree: [3, (h, fl, p) => { rt.free(p); return 1; }],
    HeapReAlloc: [4, (h, fl, p, n) => rt.realloc(p, n)], HeapSize: [3, (h, fl, p) => rt.msize(p)],
    GlobalAlloc: [2, (fl, n) => rt.alloc(n || 1)], GlobalFree: [1, p => { rt.free(p); return 0; }], GlobalLock: [1, p => p], GlobalUnlock: [1, () => 1],
    GlobalReAlloc: [3, (p, n) => rt.realloc(p, n)], GlobalSize: [1, p => p ? rt.msize(p) : 0], GlobalHandle: [1, p => p],
    LocalAlloc: [2, (fl, n) => rt.alloc(n || 1)], LocalFree: [1, p => { rt.free(p); return 0; }], LocalReAlloc: [3, (p, n) => rt.realloc(p, n)],
    GlobalAddAtomA: [1, p => { if ((p >>> 0) < 0x10000) return p; const s = rt.str(p).toUpperCase(); for (const [a, n] of atoms) if (n === s) return a; atoms.set(nextAtom, s); return nextAtom++; }],
    GlobalDeleteAtom: [1, () => 0], GlobalGetAtomNameA: [3, (a, buf, n) => rt.putStr(buf, atoms.get(a) || '', n)],
    // --- strings
    lstrlenA: [1, p => { if (!p) return 0; let e = p; while (m8[e]) e++; return e - p; }],
    lstrcpyA: [2, (d, s) => { let i = 0; do { m8[d + i] = m8[s + i]; } while (m8[s + i++]); return d; }],
    lstrcpynA: [3, (d, s, n) => { if (n <= 0) return d; let i = 0; for (; i < n - 1 && m8[s + i]; i++) m8[d + i] = m8[s + i]; m8[d + i] = 0; return d; }],
    lstrcatA: [2, (d, s) => { let e = d; while (m8[e]) e++; let i = 0; do { m8[e + i] = m8[s + i]; } while (m8[s + i++]); return d; }],
    lstrcmpA: [2, (a, b) => lstrcmp(a, b, false)], lstrcmpiA: [2, (a, b) => lstrcmp(a, b, true)],
    CompareStringA: [6, (lc, fl, a, an, b, bn) => compare(a, an, b, bn, fl, false)], CompareStringW: [6, (lc, fl, a, an, b, bn) => compare(a, an, b, bn, fl, true)],
    MultiByteToWideChar: [6, (cp, fl, s, n, d, dn) => { if (n < 0) { n = 0; while (m8[s + n]) n++; n++; } if (!dn) return n; n = Math.min(n, dn); for (let i = 0; i < n; i++) dv.setUint16(d + 2 * i, m8[s + i], true); return n; }],
    WideCharToMultiByte: [8, (cp, fl, s, n, d, dn) => { if (n < 0) { n = 0; while (dv.getUint16(s + 2 * n, true)) n++; n++; } if (!dn) return n; n = Math.min(n, dn); for (let i = 0; i < n; i++) { const c = dv.getUint16(s + 2 * i, true); m8[d + i] = c < 256 ? c : 63; } return n; }],
    GetStringTypeA: [5, (lc, t, s, n, out) => { if (n < 0) { n = 0; while (m8[s + n]) n++; n++; } for (let i = 0; i < n; i++) dv.setUint16(out + 2 * i, t === 1 ? ctype1(m8[s + i]) : 0, true); return 1; }],
    GetStringTypeExA: [5, (lc, t, s, n, out) => K.GetStringTypeA[1](lc, t, s, n, out)],
    GetStringTypeW: [4, (t, s, n, out) => { if (n < 0) { n = 0; while (dv.getUint16(s + 2 * n, true)) n++; n++; } for (let i = 0; i < n; i++) { const c = dv.getUint16(s + 2 * i, true); dv.setUint16(out + 2 * i, t === 1 && c < 256 ? ctype1(c) : 0, true); } return 1; }],
    LCMapStringA: [6, (lc, fl, s, n, d, dn) => lcmap(fl, s, n, d, dn, false)], LCMapStringW: [6, (lc, fl, s, n, d, dn) => lcmap(fl, s, n, d, dn, true)],
    GetACP: [0, () => 1252], GetOEMCP: [0, () => 437], GetThreadLocale: [0, () => 0x409],
    GetCPInfo: [2, (cp, p) => { m8.fill(0, p, p + 20); w32(p, 1); m8[p + 4] = 63; return 1; }],
    // --- files
    CreateFileA: [7, (name, access, share, sa, disp, flags, tmpl) => { const w = (access & 0x40000000) !== 0; return openFile(rt.str(name), w, disp === 1 || disp === 2 || disp === 4, disp === 2 || disp === 5, disp === 1); }],
    ReadFile: [5, (h, buf, n, pRead) => { const r = fread(h, buf, n); if (pRead) w32(pRead, Math.max(0, r)); return r >= 0 ? 1 : 0; }],
    WriteFile: [5, (h, buf, n, pW) => { const r = fwrite(h, buf, n); if (pW) w32(pW, Math.max(0, r)); return r >= 0 ? 1 : 0; }],
    SetFilePointer: [4, (h, lo, pHi, method) => fseek(h, lo, method)],
    GetFileSize: [2, (h, pHi) => { const f = handles.get(h); if (pHi) w32(pHi, 0); return f && f.type === 'file' ? f.e.data.length : -1; }],
    SetEndOfFile: [1, h => { const f = handles.get(h); if (!f || f.type !== 'file') return 0; const d = new Uint8Array(f.pos); d.set(f.e.data.subarray(0, f.pos)); f.e.data = d; f.dirty = true; return 1; }],
    FlushFileBuffers: [1, () => 1], LockFile: [5, () => 1], UnlockFile: [5, () => 1],
    CloseHandle: [1, h => fclose(h)],
    DuplicateHandle: [7, (sp, h, tp, out) => { const f = handles.get(h); if (!f) return 0; w32(out, newHandle(f)); return 1; }],
    GetStdHandle: [1, n => newHandle({ type: 'std', n })], SetStdHandle: [2, () => 1], SetHandleCount: [1, n => n],
    GetFileType: [1, h => { const f = handles.get(h); return !f ? 0 : f.type === 'std' ? 2 : 1; }],
    GetFileTime: [4, (h, c, a, w) => { for (const p of [c, a, w]) if (p) putFileTime(p); return 1; }],
    GetFileAttributesA: [1, p => { const n = norm(rt.str(p)).toUpperCase(); if (vfs.has(n)) return 0x20; if (isDir(n)) return 0x10; rt.lastError = 2; return -1; }],
    DeleteFileA: [1, p => { const n = norm(rt.str(p)).toUpperCase(); if (!vfs.delete(n)) { rt.lastError = 2; return 0; } if (rt.onFileChange) rt.onFileChange(n, null); return 1; }],
    MoveFileA: [2, (a, b) => { const x = norm(rt.str(a)).toUpperCase(), e = vfs.get(x); if (!e) return 0; if (!e.data) e.data = e.load(); vfs.delete(x); if (rt.onFileChange) rt.onFileChange(x, null); rt.vfsWrite(rt.str(b), e.data); return 1; }],
    GetFullPathNameA: [4, (name, n, buf, pPart) => { const s = norm(rt.str(name)); if (s.length + 1 > n) return s.length + 1; rt.putStr(buf, s, n); if (pPart) w32(pPart, buf + s.lastIndexOf('\\') + 1); return s.length; }],
    GetCurrentDirectoryA: [2, (n, buf) => rt.putStr(buf, cwd, n)],
    GetTempPathA: [2, (n, buf) => rt.putStr(buf, 'C:\\TEMP\\', n)],
    GetTempFileNameA: [4, (dir, pre, uniq, buf) => { const s = norm(rt.str(dir) + '\\' + (rt.str(pre) || 'T').slice(0, 3) + (uniq || (rt.ticks() & 0xffff)).toString(16) + '.TMP'); rt.putStr(buf, s); if (!uniq) rt.vfsWrite(s, new Uint8Array(0)); return uniq || 1; }],
    GetVolumeInformationA: [8, (root, nameBuf, nameN, pSerial, pMax, pFlags, fsBuf, fsN) => { if (nameBuf) rt.putStr(nameBuf, 'TFF', nameN); if (pSerial) w32(pSerial, 0x12345678); if (pMax) w32(pMax, 255); if (pFlags) w32(pFlags, 6); if (fsBuf) rt.putStr(fsBuf, 'FAT', fsN); return 1; }],
    FindFirstFileA: [2, (pat, out) => { const items = listDir(rt.str(pat)); if (!items.length) { rt.lastError = 2; return INVALID; } putFindData(out, items[0]); return newHandle({ type: 'find', items, i: 1 }); }],
    FindNextFileA: [2, (h, out) => { const f = handles.get(h); if (!f || f.i >= f.items.length) { rt.lastError = 18; return 0; } putFindData(out, f.items[f.i++]); return 1; }],
    FindClose: [1, h => { handles.delete(h); return 1; }],
    OpenFile: [3, (name, of, style) => {
      const s = rt.str(name), n = norm(s);
      if (of) { m8.fill(0, of, of + 136); m8[of] = 136; rt.putStr(of + 8, n, 128); }
      if (style & 0x4000) { if (vfs.has(n.toUpperCase())) return 1; rt.lastError = 2; if (of) rt.w16(of + 2, 2); return INVALID; }      // OF_EXIST
      if (style & 0x200) { const ok = vfs.delete(n.toUpperCase()); return ok ? 1 : INVALID; }                                              // OF_DELETE
      const h = openFile(s, (style & 3) !== 0, (style & 0x1000) !== 0, (style & 0x1000) !== 0, false);
      if (h === INVALID && of) rt.w16(of + 2, rt.lastError);
      return h;
    }],
    _lclose: [1, h => (fclose(h), 0)], _llseek: [3, (h, off, m) => fseek(h, off, m)],
    _lread: [3, (h, b, n) => fread(h, b, n)], _hread: [3, (h, b, n) => fread(h, b, n)], _lwrite: [3, (h, b, n) => fwrite(h, b, n)], _hwrite: [3, (h, b, n) => fwrite(h, b, n)],
    // --- profiles
    GetPrivateProfileStringA: [6, (sec, key, def, buf, n, file) => {
      if (!sec) { const names = iniParse(iniPath(file)).map(s => s.name).join('\0') + '\0'; return rt.putStr(buf, names, n); }
      if (!key) { const ks = iniGet(file, rt.str(sec), null); return rt.putStr(buf, ks ? ks.join('\0') + '\0' : '', n); }
      const v = iniGet(file, rt.str(sec), rt.str(key));
      return rt.putStr(buf, v !== null ? v : (def ? rt.str(def) : ''), n);
    }],
    GetPrivateProfileIntA: [4, (sec, key, def, file) => { const v = iniGet(file, rt.str(sec), rt.str(key)); if (v === null) return def; const x = parseInt(v, 10); return isNaN(x) ? 0 : x; }],
    WritePrivateProfileStringA: [4, (sec, key, val, file) => { if (!sec) return 1; iniSet(file, rt.str(sec), key ? rt.str(key) : null, val ? rt.str(val) : null); return 1; }],
    // --- modules and resources
    LoadLibraryA: [1, p => loadLibrary(rt.str(p))],
    FreeLibrary: [1, () => 1],
    GetProcAddress: [2, (h, name) => { const mod = rt.modules.get(h); const nm = (name >>> 0) < 0x10000 ? '#' + name : rt.str(name); if (mod && mod.system && rt.hasApi(mod.name, nm)) return rt.thunkFor(mod.name, nm); if (rt.opts.traceApi) console.log('GetProcAddress miss', mod && mod.name, nm); return 0; }],
    FindResourceA: [3, (h, name, type) => rt.findResource(h, resId(name), resId(type))],
    LoadResource: [2, (h, res) => { if (!res) return 0; const mod = rt.modules.get(h || rt.exe.base); return mod.base + u32(res); }],
    LockResource: [1, p => p], SizeofResource: [2, (h, res) => res ? u32(res + 4) : 0],
  };
  rt.ExitProcess = class extends Error { constructor(code) { super('ExitProcess ' + code); this.code = code; } };
  rt.registerApis({ KERNEL32: K });
}
if (typeof module !== 'undefined') module.exports = install; else globalThis.TFF_KERNEL32 = install;
})();
