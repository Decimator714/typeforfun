// Smaller DLLs: registry (in memory), multimedia stubs, common dialogs, shell, printing.
(function () {
'use strict';
function install(rt) {
  const { m8 } = rt, u32 = rt.u32, w32 = rt.w32;
  const reg = rt.registry = new Map(); const keys = new Map(); let nextKey = 0x5000;
  const keyPath = (h, sub) => { const base = keys.get(h) || ('ROOT' + (h >>> 0).toString(16)); return (base + (sub ? '\\' + rt.str(sub) : '')).toUpperCase(); };
  const openKey = path => { const h = nextKey; nextKey += 4; keys.set(h, path); return h; };
  const ADV = {
    RegOpenKeyExA: [5, (h, sub, opt, sam, out) => { const p = keyPath(h, sub); if (!reg.has(p)) return 2; w32(out, openKey(p)); return 0; }],
    RegCreateKeyExA: [9, (h, sub, r, cls, opt, sam, sa, out, disp) => { const p = keyPath(h, sub); if (disp) w32(disp, reg.has(p) ? 2 : 1); if (!reg.has(p)) reg.set(p, new Map()); w32(out, openKey(p)); return 0; }],
    RegCloseKey: [1, h => { keys.delete(h); return 0; }],
    RegQueryValueExA: [6, (h, name, r, pType, buf, pSize) => { const k = reg.get(keys.get(h)); const v = k && k.get((name ? rt.str(name) : '').toUpperCase()); if (!v) return 2; if (pType) w32(pType, v.type); const n = v.data.length; if (buf && pSize) { if (u32(pSize) < n) { w32(pSize, n); return 234; } m8.set(v.data, buf); } if (pSize) w32(pSize, n); return 0; }],
    RegSetValueExA: [6, (h, name, r, type, data, n) => { const k = reg.get(keys.get(h)); if (!k) return 6; k.set((name ? rt.str(name) : '').toUpperCase(), { type, data: m8.slice(data, data + n) }); return 0; }],
    RegDeleteKeyA: [2, (h, sub) => { reg.delete(keyPath(h, sub)); return 0; }], RegDeleteValueA: [2, (h, name) => { const k = reg.get(keys.get(h)); if (k) k.delete(rt.str(name).toUpperCase()); return 0; }],
  };
  rt.registerApis({
    ADVAPI32: ADV,
    COMDLG32: { CommDlgExtendedError: [0, () => 0], GetFileTitleA: [3, (p, buf, n) => { const s = rt.str(p).replace(/^.*[\\\/:]/, ''); if (s.length + 1 > n) return s.length + 1; rt.putStr(buf, s, n); return 0; }], GetOpenFileNameA: [1, () => 0], GetSaveFileNameA: [1, () => 0], PrintDlgA: [1, () => 0] },
    WINSPOOL: { OpenPrinterA: [3, () => 0], ClosePrinter: [1, () => 1], DocumentPropertiesA: [6, () => -1] },
    SHELL32: { DragFinish: [1, () => 0], DragQueryFileA: [4, () => 0], SHAppBarMessage: [2, () => 0] },
    COMCTL32: { '#17': [0, () => 0] },
    KERNEL32: {
      RaiseException: [4, (code, flags, n, args) => { throw new Error('guest raised exception ' + (code >>> 0).toString(16) + (n ? ' args ' + [0, 1, 2].slice(0, n).map(i => u32(args + 4 * i).toString(16)).join(',') : '')); }],
      RtlUnwind: [4, () => { throw new Error('RtlUnwind not supported'); }],
    },
  });
}
if (typeof module !== 'undefined') module.exports = install; else globalThis.TFF_MISC = install;
})();
