// USER32 replacement: windows, messages, timers, painting, menus, dialogs, basic controls.
// One "main" top-level window fills the emulated screen; other top-level windows (dialogs) float above it.
(function () {
'use strict';
function install(rt) {
  const { m8, dv } = rt, u32 = rt.u32, w32 = rt.w32, i32 = rt.i32, G = rt.gdi, getRect = rt.getRect, putRect = rt.putRect;
  const W = G.W, H = G.H, host = () => rt.host || {};
  const U = rt.user = { wins: new Map(), top: [], next: 0x10000, classes: new Map(), atoms: new Map(), queue: [], timers: [], hooks: [], focus: null, active: null, capture: null, main: null, quit: null, mouse: { x: 0, y: 0, buttons: 0 }, keys: new Uint8Array(256), msgTime: 0, msgPos: 0, menus: new Map(), cursor: 0 };
  const WM = { CREATE: 1, DESTROY: 2, MOVE: 3, SIZE: 5, ACTIVATE: 6, SETFOCUS: 7, KILLFOCUS: 8, ENABLE: 10, SETTEXT: 12, GETTEXT: 13, GETTEXTLENGTH: 14, PAINT: 15, CLOSE: 16, QUIT: 18, ERASEBKGND: 20, SHOWWINDOW: 24, ACTIVATEAPP: 28, SETCURSOR: 32, GETFONT: 49, SETFONT: 48, NCCREATE: 129, NCDESTROY: 130, NCACTIVATE: 134, GETDLGCODE: 135, KEYDOWN: 256, KEYUP: 257, CHAR: 258, SYSKEYDOWN: 260, INITDIALOG: 272, COMMAND: 273, SYSCOMMAND: 274, TIMER: 275, INITMENU: 278, INITMENUPOPUP: 279, CTLCOLOREDIT: 307, CTLCOLORBTN: 309, CTLCOLORDLG: 310, CTLCOLORSTATIC: 312, MOUSEMOVE: 512, LBUTTONDOWN: 513, LBUTTONUP: 514, LBUTTONDBLCLK: 515, RBUTTONDOWN: 516, RBUTTONUP: 517 };
  const WS = { CHILD: 0x40000000, VISIBLE: 0x10000000, DISABLED: 0x08000000, CAPTION: 0x00C00000, POPUP: 0x80000000 | 0, BORDER: 0x00800000, CLIPCHILDREN: 0x02000000 };

  // ---- classes
  const procThunk = name => rt.thunkFor('USER32', name);
  function addClass(c) { c.atom = 0xC100 + U.classes.size; U.classes.set(c.name.toUpperCase(), c); U.atoms.set(c.atom, c); return c.atom; }
  const findClass = p => (p >>> 0) < 0x10000 ? U.atoms.get(p >>> 0) : U.classes.get(rt.str(p).toUpperCase());
  const namePtrs = new Map();
  const strPtr = s => { if (!namePtrs.has(s)) namePtrs.set(s, rt.allocStr(s)); return namePtrs.get(s); };

  // ---- windows
  const win = h => U.wins.get(h >>> 0);
  const DESKTOP = 0xD0000;
  function origin(w) { let x = 0, y = 0; for (let p = w; p; p = p.parent) { x += p.x + p.nc.l; y += p.y + p.nc.t; } return { x, y }; }
  const clientW = w => Math.max(0, w.w - w.nc.l - w.nc.r), clientH = w => Math.max(0, w.hh - w.nc.t - w.nc.b);
  function clientClip(w) { let c = { l: 0, t: 0, r: W, b: H }; for (let p = w; p; p = p.parent) { const o = origin(p); c = { l: Math.max(c.l, o.x), t: Math.max(c.t, o.y), r: Math.min(c.r, o.x + clientW(p)), b: Math.min(c.b, o.y + clientH(p)) }; } return c; }
  const isVisible = w => { for (let p = w; p; p = p.parent) if (!p.visible) return false; return true; };
  const topOf = w => { while (w.parent) w = w.parent; return w; };
  const send = (w, msg, wp, lp) => { if (!w || w.destroyed) return 0; return rt.call(w.proc, w.h, msg, wp | 0, lp | 0); };
  const post = (w, msg, wp, lp) => { U.queue.push({ hwnd: w ? w.h : 0, msg, wp: wp | 0, lp: lp | 0, time: rt.ticks(), pt: U.mouse.x | (U.mouse.y << 16) }); };
  U.send = send; U.post = post; U.win = win;
  const MAKELONG = (lo, hi) => (lo & 0xffff) | (hi << 16);
  function invalidate(w, r, erase) {
    if (!w || w.destroyed) return;
    const full = { l: 0, t: 0, r: clientW(w), b: clientH(w) }; r = r || full;
    w.update = w.update ? { l: Math.min(w.update.l, r.l), t: Math.min(w.update.t, r.t), r: Math.max(w.update.r, r.r), b: Math.max(w.update.b, r.b) } : Object.assign({}, r);
    if (erase) w.erase = true;
    if (w.nc.t) w.ncDirty = true;
    for (const c of w.children) invalidate(c, null, true);
  }
  function invalidateAll() { for (const t of U.top) invalidate(t, null, true); }
  function getDC(w, clipRect) {
    if (!w) return G.newDC(G.screen, 0, 0, null, 0);
    const o = origin(w); let c = clientClip(w);
    if (clipRect) c = { l: Math.max(c.l, o.x + clipRect.l), t: Math.max(c.t, o.y + clipRect.t), r: Math.min(c.r, o.x + clipRect.r), b: Math.min(c.b, o.y + clipRect.b) };
    const h = G.newDC(G.screen, o.x, o.y, c, w.h); const d = G.DC(h); d.baseClip = Object.assign({}, c);
    if (w.font) d.font = w.font;
    return h;
  }
  const releaseDC = h => { G.objs.delete(h); };
  U.getDC = getDC; U.releaseDC = releaseDC;
  function drawFrame(w) {       // caption and border of floating windows
    if (!w.nc.t || !isVisible(w)) return;
    const h = G.newDC(G.screen, 0, 0, null, 0), d = G.DC(h), x = w.x, y = w.y;
    G.fill(d, x, y, x + w.w, y + w.hh, G.colorIndex(d, 0xc0c0c0));
    G.fill(d, x, y, x + w.w, y + 1, G.colorIndex(d, 0xffffff)); G.fill(d, x, y, x + 1, y + w.hh, G.colorIndex(d, 0xffffff));
    G.fill(d, x, y + w.hh - 1, x + w.w, y + w.hh, 0); G.fill(d, x + w.w - 1, y, x + w.w, y + w.hh, 0);
    G.fill(d, x + 3, y + 3, x + w.w - 3, y + w.nc.t - 1, G.colorIndex(d, 0x800000));
    d.textColor = 0xffffff; d.bkMode = 1; d.font = G.obj(G.stock[13]); d.clip = { l: x + 3, t: y + 3, r: x + w.w - 3, b: y + w.nc.t };
    G.textOut(d, x + 6, y + 4, w.text || '');
    G.objs.delete(h); w.ncDirty = false;
  }
  function setFocus(w) {
    const old = U.focus; if (old === w) return old ? old.h : 0;
    U.focus = w;
    if (old && !old.destroyed) send(old, WM.KILLFOCUS, w ? w.h : 0, 0);
    if (w && U.focus === w) send(w, WM.SETFOCUS, old ? old.h : 0, 0);
    return old ? old.h : 0;
  }
  function activate(w) {
    w = w ? topOf(w) : null; const old = U.active; if (old === w) return;
    U.active = w;
    if (old && !old.destroyed) { send(old, WM.NCACTIVATE, 0, 0); send(old, WM.ACTIVATE, 0, w ? w.h : 0); }
    if (w) {
      const i = U.top.indexOf(w); if (i >= 0 && w !== U.main) { U.top.splice(i, 1); U.top.push(w); }
      if (!U.appActive) { U.appActive = true; send(w, WM.ACTIVATEAPP, 1, 0); }
      send(w, WM.NCACTIVATE, 1, 0); send(w, WM.ACTIVATE, 1, old ? old.h : 0);
    }
  }
  function showWindow(w, cmd) {
    const was = w.visible, show = cmd !== 0;
    if (was !== show) {
      w.visible = show; w.style = show ? (w.style | WS.VISIBLE) : (w.style & ~WS.VISIBLE);
      send(w, WM.SHOWWINDOW, show ? 1 : 0, 0);
      if (show) { invalidate(w, null, true); if (!w.sized) { w.sized = true; send(w, WM.SIZE, cmd === 3 ? 2 : 0, MAKELONG(clientW(w), clientH(w))); send(w, WM.MOVE, 0, MAKELONG(w.x, w.y)); } }
      else { if (U.focus && isDescendant(U.focus, w)) setFocus(null); if (w.parent) invalidate(w.parent, null, true); else invalidateAll(); }
    }
    if (show && !w.parent && cmd !== 4 && cmd !== 8) activate(w);
    if (!show && !w.parent && U.active === w) { const o = [...U.top].reverse().find(t => t !== w && t.visible && t.enabled); activate(o || null); }
    return was ? 1 : 0;
  }
  const isDescendant = (w, anc) => { for (let p = w; p; p = p.parent) if (p === anc) return true; return false; };
  function destroy(w) {
    if (!w || w.destroyed) return 0;
    if (w.visible && !w.parent) { w.visible = false; if (U.active === w) { const o = [...U.top].reverse().find(t => t !== w && t.visible); activate(o || null); } }
    for (const t of [...U.top]) if (t.owner === w) destroy(t);
    send(w, WM.DESTROY, 0, 0);
    for (const c of [...w.children]) destroy(c);
    send(w, WM.NCDESTROY, 0, 0);
    w.destroyed = true; U.wins.delete(w.h);
    if (w.parent) { const i = w.parent.children.indexOf(w); if (i >= 0) w.parent.children.splice(i, 1); invalidate(w.parent, null, true); }
    else { const i = U.top.indexOf(w); if (i >= 0) U.top.splice(i, 1); invalidateAll(); }
    if (U.focus === w) U.focus = null; if (U.capture === w) U.capture = null; if (U.main === w) U.main = null;
    U.timers = U.timers.filter(t => t.win !== w); U.queue = U.queue.filter(q => q.hwnd !== w.h);
    if (w.extra) rt.free(w.extra);
    return 1;
  }
  function setPos(w, x, y, cw, ch, flags) {
    const moved = !(flags & 2) && (x !== w.x || y !== w.y), sized = !(flags & 1) && (cw !== w.w || ch !== w.hh);
    if (w === U.main) { /* the main window always fills the screen */ }
    else {
      if (moved || sized) { if (w.parent) invalidate(w.parent, null, true); else invalidateAll(); }
      if (moved) { w.x = x; w.y = y; } if (sized) { w.w = cw; w.hh = ch; }
    }
    if (flags & 0x40) showWindow(w, 5); if (flags & 0x80) showWindow(w, 0);
    if (w !== U.main) { if (sized) { w.sized = true; send(w, WM.SIZE, 0, MAKELONG(clientW(w), clientH(w))); } if (moved) send(w, WM.MOVE, 0, MAKELONG(w.x, w.y)); if (moved || sized) invalidate(w, null, true); }
    return 1;
  }
  function createWindow(ex, clsP, nameP, style, x, y, cw, ch, parentH, menu, hinst, param) {
    const cls = findClass(clsP); if (!cls) { rt.lastError = 1407; if (rt.opts.traceApi) console.log('CreateWindow: unknown class', (clsP >>> 0) < 0x10000 ? clsP : rt.str(clsP)); return 0; }
    const isChild = (style & WS.CHILD) !== 0, parent = isChild ? win(parentH) : null, owner = !isChild && parentH ? win(parentH) : null;
    const CWD = 0x80000000 | 0;
    const w = { h: U.next, cls, proc: cls.proc, style, ex, parent, owner: owner ? topOf(owner) : null, children: [], x, y, w: cw, hh: ch, text: nameP ? ((nameP >>> 0) < 0x10000 ? '' : rt.str(nameP)) : '', id: isChild ? menu & 0xffff : 0, menu: isChild ? 0 : menu, props: new Map(), visible: false, enabled: !(style & WS.DISABLED), update: null, erase: false, userdata: 0, hinst, nc: { l: 0, t: 0, r: 0, b: 0 }, extra: cls.wndExtra ? rt.alloc(cls.wndExtra) : 0, font: null };
    U.next += 4; w.hwnd = w.h;      // w.h / w.hwnd: handle; w.w / w.hh: size
    if (!isChild && !U.main && !owner && !(style & WS.POPUP)) { U.main = w; x = 0; y = 0; cw = W; ch = H; }
    else if (!isChild) {
      if (style & WS.CAPTION) w.nc = { l: 4, t: 22, r: 4, b: 4 };
      if (cw === CWD || cw <= 0) { cw = 300; ch = 200; } if (x === CWD) { x = (W - cw) >> 1; y = (H - ch) >> 1; }
    } else { if (x === CWD) { x = 0; y = 0; } if (cw === CWD) { cw = 0; ch = 0; } }
    w.x = x; w.y = y; w.w = cw; w.hh = ch;
    U.wins.set(w.hwnd, w);
    if (parent) parent.children.push(w); else { if (w === U.main) U.top.unshift(w); else U.top.push(w); }
    const cs = rt.alloc(48);
    w32(cs, param); w32(cs + 4, hinst); w32(cs + 8, menu); w32(cs + 12, parentH); w32(cs + 16, ch); w32(cs + 20, cw); w32(cs + 24, y); w32(cs + 28, x); w32(cs + 32, style); w32(cs + 36, nameP); w32(cs + 40, (clsP >>> 0) < 0x10000 ? strPtr(cls.name) : clsP); w32(cs + 44, ex);
    for (const hk of U.hooks) if (hk.id === 5) { const cbt = rt.alloc(8); w32(cbt, cs); w32(cbt + 4, 0); rt.call(hk.proc, 3, w.hwnd, cbt); rt.free(cbt); }
    let ok = send(w, WM.NCCREATE, 0, cs) !== 0;
    if (ok) ok = send(w, WM.CREATE, 0, cs) !== -1;
    rt.free(cs);
    if (!ok || w.destroyed) { if (!w.destroyed) destroy(w); return 0; }
    if (w === U.main && host().setTitle) host().setTitle(w.text);
    if (isChild && cw > 0) { w.sized = true; send(w, WM.SIZE, 0, MAKELONG(clientW(w), clientH(w))); send(w, WM.MOVE, 0, MAKELONG(w.x, w.y)); }
    if (style & WS.VISIBLE) { w.style &= ~WS.VISIBLE; showWindow(w, 5); }
    return w.hwnd;
  }
  const _clientH = clientH;

  // ---- menus
  const newMenu = () => { const mnu = { h: U.next, items: [] }; U.next += 4; U.menus.set(mnu.h, mnu); return mnu; };
  function parseMenu(p) {
    function level() { const mnu = newMenu(); for (;;) { const fl = rt.u16(p); p += 2; let id = 0; if (!(fl & 0x10)) { id = rt.u16(p); p += 2; } const text = rt.wstr(p); p += 2 * (text.length + 1); const it = { id, text, flags: fl & ~0x80, sub: null }; if (!text && !id && !(fl & 0x10)) it.flags |= 0x800; mnu.items.push(it); if (fl & 0x10) it.sub = level(); if (fl & 0x80) break; } return mnu; }
    p += 4; return level();
  }
  function findItem(mnu, id, flags) {
    if (!mnu) return null;
    if (flags & 0x400) return mnu.items[id] ? { mnu, i: id, it: mnu.items[id] } : null;
    for (let i = 0; i < mnu.items.length; i++) { const it = mnu.items[i]; if (!it.sub && it.id === (id & 0xffff)) return { mnu, i, it }; if (it.sub) { const r = findItem(it.sub, id, 0); if (r) return r; } }
    return null;
  }
  const menuTree = mnu => mnu ? mnu.items.map(it => ({ id: it.id, text: it.text, checked: !!(it.flags & 8), grayed: !!(it.flags & 3), separator: !!(it.flags & 0x800), sub: it.sub ? menuTree(it.sub) : null })) : [];
  function syncMenu() { if (U.main && host().setMenu) host().setMenu(menuTree(U.menus.get(U.main.menu))); }
  U.syncMenu = syncMenu;

  // ---- message queue
  function pumpHost() {
    const evs = host().pollEvents ? host().pollEvents() : [];
    for (const e of evs) {
      if (e.type === 'mouse') {
        U.mouse.x = e.x; U.mouse.y = e.y;
        if (e.kind === 'down') U.mouse.buttons |= e.button === 2 ? 2 : 1; else if (e.kind === 'up') U.mouse.buttons &= ~(e.button === 2 ? 2 : 1);
        U.keys[e.button === 2 ? 2 : 1] = (U.mouse.buttons & (e.button === 2 ? 2 : 1)) ? 0x80 : 0;
        const t = U.capture || windowFromPoint(e.x, e.y); if (!t) continue;
        const o = origin(t), right = e.button === 2;
        const msg = e.kind === 'move' ? WM.MOUSEMOVE : e.kind === 'down' ? (right ? WM.RBUTTONDOWN : WM.LBUTTONDOWN) : e.kind === 'dbl' ? WM.LBUTTONDBLCLK : (right ? WM.RBUTTONUP : WM.LBUTTONUP);
        const last = U.queue[U.queue.length - 1];
        if (msg === WM.MOUSEMOVE && last && last.msg === WM.MOUSEMOVE && last.hwnd === t.hwnd) U.queue.pop();
        U.queue.push({ hwnd: t.hwnd, msg, wp: U.mouse.buttons, lp: MAKELONG(e.x - o.x, e.y - o.y), time: rt.ticks(), pt: MAKELONG(e.x, e.y), mouse: true });
      } else if (e.type === 'key') {
        U.keys[e.vk & 255] = e.down ? 0x80 | (U.keys[e.vk & 255] ^ 1) & 1 : U.keys[e.vk & 255] & 1;
        const t = U.focus || U.active; if (!t) continue;
        U.queue.push({ hwnd: t.hwnd, msg: e.down ? WM.KEYDOWN : WM.KEYUP, wp: e.vk, lp: e.down ? 1 : 0xC0000001 | 0, time: rt.ticks(), pt: 0, ch: e.down ? e.ch : 0 });
      } else if (e.type === 'command') { if (U.main) post(U.main, WM.COMMAND, e.id, 0); }
      else if (e.type === 'menuopen') { if (U.main) { const mnu = U.menus.get(U.main.menu); if (mnu) { send(U.main, WM.INITMENU, mnu.h, 0); const it = mnu.items[e.index]; if (it && it.sub) send(U.main, WM.INITMENUPOPUP, it.sub.h, e.index); syncMenu(); } } }
      else if (e.type === 'close') { if (U.active) post(U.active, WM.SYSCOMMAND, 0xF060, 0); }
    }
  }
  function windowFromPoint(x, y) {
    function hit(w) {
      if (!w.visible) return null; const o = origin(w);
      if (x < o.x - w.nc.l || y < o.y - w.nc.t || x >= o.x - w.nc.l + w.w || y >= o.y - w.nc.t + w.hh) return null;
      for (let i = w.children.length - 1; i >= 0; i--) { const c = w.children[i]; if (!c.enabled && c.cls.builtin === 'static') continue; const r = hit(c); if (r) return r; }
      return w;
    }
    for (let i = U.top.length - 1; i >= 0; i--) { const r = hit(U.top[i]); if (r) { if (!topOf(r).enabled) return null; return r.enabled ? r : null; } }
    return null;
  }
  function paintMsg() {
    function find(w) { if (!w.visible) return null; if (w.ncDirty) drawFrame(w); if (w.update) return w; for (const c of w.children) { const r = find(c); if (r) return r; } return null; }
    for (const t of U.top) { const w = find(t); if (w) return { hwnd: w.hwnd, msg: WM.PAINT, wp: 0, lp: 0, time: rt.ticks(), pt: 0, paint: true }; }
    return null;
  }
  function timerMsg() {
    const now = rt.ticks(); let best = null;
    for (const t of U.timers) if (t.next <= now && (!best || t.next < best.next)) best = t;
    if (!best) return null;
    best.next = now + best.ms;
    return { hwnd: best.win ? best.win.hwnd : 0, msg: WM.TIMER, wp: best.id, lp: best.proc, time: now, pt: 0 };
  }
  const matches = (q, hwnd, lo, hi) => (!hwnd || q.hwnd === hwnd || (win(q.hwnd) && isDescendant(win(q.hwnd), win(hwnd)))) && ((!lo && !hi) || (q.msg >= lo && q.msg <= hi));
  function nextMessage(hwnd, lo, hi, remove) {
    pumpHost(); if (rt.pollAudio) rt.pollAudio();
    if (U.quit !== null && !U.queue.length) return { hwnd: 0, msg: WM.QUIT, wp: U.quit, lp: 0, time: rt.ticks(), pt: 0 };
    for (let i = 0; i < U.queue.length; i++) if (matches(U.queue[i], hwnd, lo, hi)) { const q = U.queue[i]; if (remove) U.queue.splice(i, 1); return q; }
    const p = paintMsg(); if (p && matches(p, hwnd, lo, hi)) return p;
    const t = timerMsg(); if (t && matches(t, hwnd, lo, hi)) return t;
    return null;
  }
  function putMsg(p, q) { w32(p, q.hwnd); w32(p + 4, q.msg); w32(p + 8, q.wp); w32(p + 12, q.lp); w32(p + 16, q.time); w32(p + 20, q.pt & 0xffff); w32(p + 24, q.pt >>> 16); U.msgTime = q.time; U.msgPos = q.pt; U.lastMsg = q; }
  function preDeliver(q) { if (q.mouse) { const w = win(q.hwnd); if (w) send(w, WM.SETCURSOR, w.hwnd, MAKELONG(1, q.msg)); if (w && (q.msg === WM.LBUTTONDOWN || q.msg === WM.RBUTTONDOWN) && U.active !== topOf(w)) activate(w); } }

  // ---- default window procedure
  function defProc(h, msg, wp, lp) {
    const w = win(h); if (!w) return 0;
    switch (msg) {
      case WM.NCCREATE: return 1;
      case WM.CLOSE: destroy(w); return 0;
      case WM.SETTEXT: w.text = lp ? rt.str(lp) : ''; if (w === U.main && host().setTitle) host().setTitle(w.text); if (w.nc.t) w.ncDirty = true; return 1;
      case WM.GETTEXT: return wp > 0 ? rt.putStr(lp, w.text, wp) : 0;
      case WM.GETTEXTLENGTH: return w.text.length;
      case WM.ERASEBKGND: { const b = w.cls.background; if (!b) return 0; const d = G.DC(wp); if (!d) return 0; const color = b <= 31 ? sysColor(b - 1) : (G.obj(b) || {}).color; if (color === undefined) return 0; G.fill(d, d.ox, d.oy, d.ox + clientW(w), d.oy + _clientH(w), G.colorIndex(d, color)); return 1; }
      case WM.PAINT: { const ps = rt.alloc(64); beginPaint(w, ps); endPaint(w, ps); rt.free(ps); return 0; }
      case WM.ACTIVATE: if ((wp & 0xffff) && w.visible) setFocus(w); return 0;
      case WM.SETCURSOR: {   // as Windows: the parent gets first refusal; a class with no cursor leaves the pointer as it is
        if (w.parent && send(w.parent, WM.SETCURSOR, wp, lp)) return 1;
        if ((lp & 0xffff) === 1) { const c = (win(wp) || w).cls.cursor; if (c) { setCursor(c); return 1; } return 0; }   // wp = the window under the pointer
        setCursor(sysCursor(32512)); return 0;
      }
      case WM.SYSCOMMAND: if ((wp & 0xfff0) === 0xF060) send(w, WM.CLOSE, 0, 0); return 0;
      case WM.SHOWWINDOW: return 0;
      case WM.CTLCOLOREDIT: { const d = G.DC(wp); if (d) { d.bkColor = 0xffffff; d.textColor = 0; } return G.stock[0]; }
      case WM.CTLCOLORBTN: case WM.CTLCOLORDLG: case WM.CTLCOLORSTATIC: { const d = G.DC(wp); if (d) { d.bkColor = 0xc0c0c0; d.textColor = 0; } return G.stock[1]; }
      case 0x7B /*CONTEXTMENU*/: case 0x84 /*NCHITTEST*/: return msg === 0x84 ? 1 : 0;
    }
    return 0;
  }
  const SYSCOLORS = [0xc0c0c0, 0x808000, 0x800000, 0x808080, 0xc0c0c0, 0xffffff, 0, 0, 0, 0xffffff, 0xc0c0c0, 0xc0c0c0, 0x808080, 0x800000, 0xffffff, 0xc0c0c0, 0x808080, 0x808080, 0, 0xc0c0c0, 0xffffff, 0, 0xdfdfdf, 0, 0xe1ffff];
  const sysColor = i => SYSCOLORS[i] === undefined ? 0xc0c0c0 : SYSCOLORS[i];
  // ---- mouse pointer: current cursor handle + ShowCursor display count (shown while the count is >= 0)
  U.cursors = new Map(); U.cursorIds = new Map(); U.cursorShow = 0; U.cursorShown = undefined;
  function loadCursor(hinst, name) {
    const id = (name >>> 0) < 0x10000 ? name >>> 0 : rt.str(name), key = (hinst || 0) + ':' + id;
    if (!U.cursorIds.has(key)) { const h = U.next; U.next += 4; const info = { hinst, id }; if (hinst) { try { info.image = cursorImage(hinst, name); } catch (e) { info.image = null; } } U.cursors.set(h, info); U.cursorIds.set(key, h); }
    return U.cursorIds.get(key);
  }
  const sysCursor = id => loadCursor(0, id);
  function syncCursor() { const c = U.cursorShow >= 0 && U.cursor ? (U.cursors.get(U.cursor) || { id: 32512 }) : null; if (c !== U.cursorShown) { U.cursorShown = c; if (host().setCursor) host().setCursor(c); } }
  function setCursor(hc) { const old = U.cursor; U.cursor = hc; syncCursor(); return old; }
  function showCursor(show) { U.cursorShow += show ? 1 : -1; syncCursor(); return U.cursorShow; }
  // decode a cursor resource (RT_GROUP_CURSOR -> RT_CURSOR: hotspot + DIB with XOR image and AND mask) to RGBA
  function cursorImage(hinst, name) {
    const u16 = rt.u16, grp = rt.resourceData(hinst, name, 12); if (!grp || grp.size < 20) return null;
    const res = rt.resourceData(hinst, u16(grp.addr + 18), 1); if (!res || res.size < 44) return null;
    const p = res.addr, hotX = u16(p), hotY = u16(p + 2), bi = p + 4, hdr = u32(bi), w = u32(bi + 4), h = u32(bi + 8) >> 1, bpp = u16(bi + 14);
    if (w <= 0 || h <= 0 || w > 128 || h > 128 || u32(bi + 16) !== 0) return null;
    const ncol = bpp <= 8 ? (u32(bi + 32) || 1 << bpp) : 0, pal = bi + hdr, xor = pal + 4 * ncol, xs = ((w * bpp + 31) >> 5) << 2, and = xor + xs * h, as = ((w + 31) >> 5) << 2;
    const m = rt.m8, rgba = new Uint8Array(w * h * 4); let anyAlpha = false;
    if (bpp === 32) for (let i = 0; i < w * h; i++) if (m[xor + 4 * i + 3]) { anyAlpha = true; break; }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const row = xor + (h - 1 - y) * xs, o = 4 * (y * w + x), masked = (m[and + (h - 1 - y) * as + (x >> 3)] >> (7 - (x & 7))) & 1; let r, g, b, a = 255;
      if (bpp === 32) { b = m[row + 4 * x]; g = m[row + 4 * x + 1]; r = m[row + 4 * x + 2]; if (anyAlpha) a = m[row + 4 * x + 3]; }
      else if (bpp === 24) { b = m[row + 3 * x]; g = m[row + 3 * x + 1]; r = m[row + 3 * x + 2]; }
      else { const i = bpp === 8 ? m[row + x] : bpp === 4 ? (m[row + (x >> 1)] >> (x & 1 ? 0 : 4)) & 15 : (m[row + (x >> 3)] >> (7 - (x & 7))) & 1, c = pal + 4 * i; b = m[c]; g = m[c + 1]; r = m[c + 2]; }
      if (masked && !(bpp === 32 && anyAlpha)) { if (r | g | b) { r = g = b = 0; } else a = 0; }   // AND=1: transparent, or "invert screen" (drawn black)
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
    }
    return { w, h, hotX: Math.min(hotX, w - 1), hotY: Math.min(hotY, h - 1), rgba };
  }
  U.cursorImage = cursorImage; U.cursor = sysCursor(32512);   // a new process starts with the arrow
  function beginPaint(w, ps) {
    const r = w.update || { l: 0, t: 0, r: 0, b: 0 }; w.update = null;
    const hdc = getDC(w, r); w.paintDC = hdc;
    let erased = 1; if (w.erase) { w.erase = false; erased = send(w, WM.ERASEBKGND, hdc, 0) ? 0 : 1; } else erased = 0;
    m8.fill(0, ps, ps + 64); w32(ps, hdc); w32(ps + 4, erased); putRect(ps + 8, r);
    return hdc;
  }
  function endPaint(w, ps) { releaseDC(u32(ps)); w.paintDC = 0; return 1; }

  // ---- built-in controls
  const parentNotify = (w, code) => { if (w.parent) send(w.parent, WM.COMMAND, MAKELONG(w.id, code), w.hwnd); };
  const ctlColor = (w, hdc, msg) => { const p = w.parent || w; const hb = send(p, msg, hdc, w.hwnd); const b = G.obj(hb); return b && b.color !== undefined ? b.color : (msg === WM.CTLCOLOREDIT ? 0xffffff : 0xc0c0c0); };
  function frame3d(d, l, t, r, b, sunken) { const hi = G.colorIndex(d, sunken ? 0x808080 : 0xffffff), lo = G.colorIndex(d, sunken ? 0xffffff : 0x808080); G.fill(d, l, t, r, t + 1, hi); G.fill(d, l, t, l + 1, b, hi); G.fill(d, l, b - 1, r, b, lo); G.fill(d, r - 1, t, r, b, lo); }
  function buttonProc(h, msg, wp, lp) {
    const w = win(h); if (!w) return 0; const type = w.style & 15, cw = clientW(w), ch = _clientH(w);
    switch (msg) {
      case WM.PAINT: {
        const ps = rt.alloc(64), hdc = beginPaint(w, ps), d = G.DC(hdc), bg = ctlColor(w, hdc, WM.CTLCOLORBTN);
        d.bkMode = 1; d.textColor = w.enabled ? 0 : 0x808080;
        if (type <= 1 || type === 11) { G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, 0xc0c0c0)); frame3d(d, d.ox, d.oy, d.ox + cw, d.oy + ch, w.pressed); if (type === 1 || U.focus === w) { G.fill(d, d.ox, d.oy + ch - 1, d.ox + cw, d.oy + ch, 0); G.fill(d, d.ox + cw - 1, d.oy, d.ox + cw, d.oy + ch, 0); } G.drawText(d, w.text, { l: 0, t: 0, r: cw, b: ch }, 0x25); }
        else if (type === 7) { G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, bg)); frame3d(d, d.ox, d.oy + 6, d.ox + cw, d.oy + ch, true); d.bkMode = 2; d.bkColor = bg; G.textOut(d, 8, 0, w.text.replace('&', '')); }
        else { G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, bg)); const by = d.oy + ((ch - 12) >> 1); G.fill(d, d.ox, by, d.ox + 12, by + 12, G.colorIndex(d, 0xffffff)); frame3d(d, d.ox, by, d.ox + 12, by + 12, true); if (w.check) G.fill(d, d.ox + 3, by + 3, d.ox + 9, by + 9, 0); G.drawText(d, w.text, { l: 17, t: 0, r: cw, b: ch }, 0x24); }
        endPaint(w, ps); rt.free(ps); return 0;
      }
      case WM.LBUTTONDOWN: case WM.LBUTTONDBLCLK: U.capture = w; w.pressed = true; setFocus(w); invalidate(w); return 0;
      case WM.LBUTTONUP: { const was = w.pressed; w.pressed = false; if (U.capture === w) U.capture = null; invalidate(w); const x = (lp << 16) >> 16, y = lp >> 16; if (was && x >= 0 && y >= 0 && x < cw && y < ch) click(w); return 0; }
      case WM.KEYDOWN: if (wp === 32) click(w); return 0;
      case WM.SETFOCUS: case WM.KILLFOCUS: case WM.ENABLE: invalidate(w); return 0;
      case WM.SETTEXT: w.text = lp ? rt.str(lp) : ''; invalidate(w); return 1;
      case WM.GETDLGCODE: return type === 1 ? 0x2010 : type === 0 ? 0x2020 : 0x2000;
      case 0xF0: return w.check | 0; case 0xF1: w.check = wp; invalidate(w); return 0;
      case 0xF4: w.style = (w.style & ~15) | (wp & 15); invalidate(w); return 0; case 0xF5: click(w); return 0;
      case WM.SETFONT: w.font = G.obj(wp) || null; return 0; case WM.GETFONT: return w.font ? w.font.h : 0;
    }
    return defProc(h, msg, wp, lp);
    function click(b) {
      const t = b.style & 15;
      if (t === 3) b.check = b.check ? 0 : 1; else if (t === 9 || t === 4) { if (b.parent) for (const s of b.parent.children) if (s.cls.builtin === 'button' && ((s.style & 15) === 9 || (s.style & 15) === 4) && s.check) { s.check = 0; invalidate(s); } b.check = 1; }
      invalidate(b); parentNotify(b, 0);
    }
  }
  function staticProc(h, msg, wp, lp) {
    const w = win(h); if (!w) return 0;
    if (msg === WM.PAINT) {
      const ps = rt.alloc(64), hdc = beginPaint(w, ps), d = G.DC(hdc), bg = ctlColor(w, hdc, WM.CTLCOLORSTATIC), type = w.style & 31, cw = clientW(w), ch = _clientH(w);
      if (type <= 2 || type === 11 || type === 12) { G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, bg)); d.bkMode = 1; G.drawText(d, w.text, { l: 0, t: 0, r: cw, b: ch }, (type === 1 ? 1 : type === 2 ? 2 : 0) | (type >= 11 ? 0x20 : 0x10)); }
      else if (type === 4 || type === 7) G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, 0); else if (type === 5 || type === 8) G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, 0x808080)); else if (type === 6 || type === 9) G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, 0xffffff));
      else if (type === 0x12) frame3d(d, d.ox, d.oy, d.ox + cw, d.oy + ch, true);
      endPaint(w, ps); rt.free(ps); return 0;
    }
    if (msg === WM.SETTEXT) { w.text = lp ? rt.str(lp) : ''; invalidate(w, null, true); return 1; }
    if (msg === WM.SETFONT) { w.font = G.obj(wp) || null; return 0; } if (msg === WM.GETFONT) return w.font ? w.font.h : 0;
    if (msg === WM.ERASEBKGND) return 1;
    return defProc(h, msg, wp, lp);
  }
  function editProc(h, msg, wp, lp) {
    const w = win(h); if (!w) return 0; if (w.caret === undefined) { w.caret = w.text.length; w.limit = 30000; }
    const changed = () => { invalidate(w); parentNotify(w, 0x400); parentNotify(w, 0x300); };
    switch (msg) {
      case WM.PAINT: {
        const ps = rt.alloc(64), hdc = beginPaint(w, ps), d = G.DC(hdc), bg = ctlColor(w, hdc, WM.CTLCOLOREDIT), cw = clientW(w), ch = _clientH(w);
        G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, bg));
        const border = (w.style & WS.BORDER) || (w.ex & 0x200) ? 2 : 0; if (border) frame3d(d, d.ox, d.oy, d.ox + cw, d.oy + ch, true);
        d.bkMode = 1; const shown = (w.style & 0x20) ? '*'.repeat(w.text.length) : w.text, mt = G.measure(d.font, 'Ag'), ty = (w.style & 4) ? border + 1 : Math.max(border, (ch - mt.h) >> 1);
        G.textOut(d, border + 2, ty, shown);
        if (U.focus === w) { const cx = border + 2 + G.measure(d.font, shown.slice(0, w.caret)).w; G.fill(d, d.ox + cx, d.oy + ty, d.ox + cx + 1, d.oy + ty + mt.h, G.colorIndex(d, d.textColor)); }
        endPaint(w, ps); rt.free(ps); return 0;
      }
      case WM.ERASEBKGND: return 1;
      case WM.LBUTTONDOWN: setFocus(w); w.caret = w.text.length; invalidate(w); return 0;
      case WM.SETFOCUS: invalidate(w); parentNotify(w, 0x100); return 0;
      case WM.KILLFOCUS: invalidate(w); parentNotify(w, 0x200); return 0;
      case WM.GETDLGCODE: return 0x89;
      case WM.CHAR:
        if (w.style & 0x800) return 0;
        if (wp === 8) { if (w.caret > 0) { w.text = w.text.slice(0, w.caret - 1) + w.text.slice(w.caret); w.caret--; changed(); } }
        else if (wp >= 32 && w.text.length < w.limit) { let c = String.fromCharCode(wp); if (w.style & 8) c = c.toUpperCase(); if (w.style & 0x10) c = c.toLowerCase(); if ((w.style & 0x2000) && !/[0-9]/.test(c)) return 0; w.text = w.text.slice(0, w.caret) + c + w.text.slice(w.caret); w.caret++; changed(); }
        return 0;
      case WM.KEYDOWN:
        if (wp === 37) w.caret = Math.max(0, w.caret - 1); else if (wp === 39) w.caret = Math.min(w.text.length, w.caret + 1); else if (wp === 36) w.caret = 0; else if (wp === 35) w.caret = w.text.length;
        else if (wp === 46 && w.caret < w.text.length && !(w.style & 0x800)) { w.text = w.text.slice(0, w.caret) + w.text.slice(w.caret + 1); changed(); }
        invalidate(w); return 0;
      case WM.SETTEXT: w.text = lp ? rt.str(lp).slice(0, w.limit) : ''; w.caret = w.text.length; invalidate(w); return 1;
      case 0xC5: w.limit = wp || 30000; return 0;
      case 0xB1: w.caret = lp < 0 ? w.text.length : Math.min(w.text.length, lp); invalidate(w); return 0;
      case 0xB0: if (wp) w32(wp, w.caret); if (lp) w32(lp, w.caret); return MAKELONG(w.caret, w.caret);
      case 0xB8: return 0; case 0xB9: return 0; case 0xCF: if (wp) w.style |= 0x800; else w.style &= ~0x800; return 1;
      case WM.SETFONT: w.font = G.obj(wp) || null; invalidate(w); return 0; case WM.GETFONT: return w.font ? w.font.h : 0;
    }
    return defProc(h, msg, wp, lp);
  }
  function listProc(combo) {
    const M = combo ? { add: 0x143, reset: 0x14B, count: 0x146, setsel: 0x14E, getsel: 0x147, gettext: 0x148, textlen: 0x149, del: 0x144, insert: 0x14A, find: 0x14C, setdata: 0x151, getdata: 0x150, selstr: 0x14D, findx: 0x158 } : { add: 0x180, reset: 0x184, count: 0x18B, setsel: 0x186, getsel: 0x188, gettext: 0x189, textlen: 0x18A, del: 0x182, insert: 0x181, find: 0x18F, setdata: 0x19A, getdata: 0x199, selstr: 0x18C, findx: 0x1A2 };
    return function (h, msg, wp, lp) {
      const w = win(h); if (!w) return 0; if (!w.items) { w.items = []; w.sel = -1; w.topIdx = 0; }
      const lh = 15, cw = clientW(w), ch = _clientH(w);
      const find = (s, exact) => w.items.findIndex(it => exact ? it.text.toUpperCase() === s.toUpperCase() : it.text.toUpperCase().startsWith(s.toUpperCase()));
      switch (msg) {
        case M.add: w.items.push({ text: rt.str(lp), data: 0 }); if (!combo && (w.style & 2)) w.items.sort((a, b) => a.text.localeCompare(b.text)); invalidate(w); return w.items.length - 1;
        case M.insert: { const i = wp < 0 || wp > w.items.length ? w.items.length : wp; w.items.splice(i, 0, { text: rt.str(lp), data: 0 }); invalidate(w); return i; }
        case M.del: if (wp >= w.items.length) return -1; w.items.splice(wp, 1); if (w.sel >= w.items.length) w.sel = -1; invalidate(w); return w.items.length;
        case M.reset: w.items = []; w.sel = -1; w.topIdx = 0; invalidate(w); return 0;
        case M.count: return w.items.length;
        case M.setsel: w.sel = wp >= 0 && wp < w.items.length ? wp : -1; if (w.sel >= 0) { if (w.sel < w.topIdx) w.topIdx = w.sel; const vis = Math.max(1, Math.floor(ch / lh)); if (w.sel >= w.topIdx + vis) w.topIdx = w.sel - vis + 1; } invalidate(w); return w.sel;
        case M.getsel: return w.sel;
        case M.gettext: if (!w.items[wp]) return -1; return rt.putStr(lp, w.items[wp].text);
        case M.textlen: return w.items[wp] ? w.items[wp].text.length : -1;
        case M.find: return find(rt.str(lp), false); case M.findx: return find(rt.str(lp), true);
        case M.selstr: { const i = find(rt.str(lp), false); if (i >= 0) { w.sel = i; invalidate(w); } return i; }
        case M.setdata: if (!w.items[wp]) return -1; w.items[wp].data = lp; return 0;
        case M.getdata: return w.items[wp] ? w.items[wp].data : -1;
        case WM.GETTEXT: { const t = combo && w.sel >= 0 ? w.items[w.sel].text : w.text; return wp > 0 ? rt.putStr(lp, t, wp) : 0; }
        case WM.GETTEXTLENGTH: return combo && w.sel >= 0 ? w.items[w.sel].text.length : w.text.length;
        case WM.GETDLGCODE: return 1;
        case WM.ERASEBKGND: return 1;
        case WM.PAINT: {
          const ps = rt.alloc(64), hdc = beginPaint(w, ps), d = G.DC(hdc);
          G.fill(d, d.ox, d.oy, d.ox + cw, d.oy + ch, G.colorIndex(d, 0xffffff)); frame3d(d, d.ox, d.oy, d.ox + cw, d.oy + ch, true); d.bkMode = 1;
          if (combo) { G.textOut(d, 4, 3, w.sel >= 0 ? w.items[w.sel].text : ''); G.fill(d, d.ox + cw - 16, d.oy + 2, d.ox + cw - 2, d.oy + Math.min(ch, 20) - 2, G.colorIndex(d, 0xc0c0c0)); G.textOut(d, cw - 13, 2, 'v'); }
          else for (let i = w.topIdx, y = 2; i < w.items.length && y + lh <= ch; i++, y += lh) { if (i === w.sel) { G.fill(d, d.ox + 2, d.oy + y, d.ox + cw - 2, d.oy + y + lh, G.colorIndex(d, 0x800000)); d.textColor = 0xffffff; } else d.textColor = 0; G.textOut(d, 4, y, w.items[i].text); }
          endPaint(w, ps); rt.free(ps); return 0;
        }
        case WM.LBUTTONDOWN: case WM.LBUTTONDBLCLK: {
          setFocus(w);
          if (combo) { if (w.items.length) { w.sel = (w.sel + 1) % w.items.length; invalidate(w); parentNotify(w, 1); } }
          else { const i = w.topIdx + Math.floor(((lp >> 16) - 2) / lh); if (i >= 0 && i < w.items.length) { w.sel = i; invalidate(w); parentNotify(w, 1); if (msg === WM.LBUTTONDBLCLK) parentNotify(w, 2); } }
          return 0;
        }
        case WM.KEYDOWN: { let s = w.sel; if (wp === 38) s--; else if (wp === 40) s++; else return 0; s = Math.max(0, Math.min(w.items.length - 1, s)); if (s !== w.sel && w.items.length) { rt.call(w.proc, h, M.setsel, s, 0); parentNotify(w, 1); } return 0; }
        case WM.SETFONT: w.font = G.obj(wp) || null; return 0; case WM.GETFONT: return w.font ? w.font.h : 0;
      }
      return defProc(h, msg, wp, lp);
    };
  }
  // ---- dialogs
  function dlgProc(h, msg, wp, lp) {
    const w = win(h); if (!w) return 0;
    const proc = w.extra ? u32(w.extra + 4) : 0;
    if (proc) { w32(w.extra, 0); const r = rt.call(proc, h, msg, wp, lp); if (!win(h)) return 0; if (r) { if (msg === WM.CTLCOLORDLG || msg === WM.CTLCOLORSTATIC || msg === WM.CTLCOLORBTN || msg === WM.CTLCOLOREDIT || msg === WM.INITDIALOG || msg === 0x2B || msg === 0x2E || msg === 0x37) return r; return u32(w.extra); } }
    switch (msg) {
      case WM.CLOSE: post(w, WM.COMMAND, 2, 0); return 0;
      case WM.ERASEBKGND: { const d = G.DC(wp); if (d) G.fill(d, d.ox, d.oy, d.ox + clientW(w), d.oy + _clientH(w), G.colorIndex(d, 0xc0c0c0)); return 1; }
      case 0x401: /*DM_SETDEFID*/ w.defId = wp; return 1; case 0x400: return w.defId ? MAKELONG(w.defId, 0x534B) : 0;
      case WM.SETFONT: w.font = G.obj(wp) || null; return 0; case WM.GETFONT: return w.font ? w.font.h : 0;
      case WM.ACTIVATE: if (wp & 0xffff) { const f = w.lastFocus && !w.lastFocus.destroyed ? w.lastFocus : firstTab(w); setFocus(f || w); } else if (U.focus && isDescendant(U.focus, w)) w.lastFocus = U.focus; return 0;
    }
    return defProc(h, msg, wp, lp);
  }
  const tabStops = w => w.children.filter(c => c.visible && c.enabled && (c.style & 0x10000));
  const firstTab = w => tabStops(w)[0] || null;
  function createDialog(hinst, tpl, parentH, proc, param) {
    let p = tpl; const style = u32(p), ex = u32(p + 4), n = rt.u16(p + 8), x = rt.i16(p + 10), y = rt.i16(p + 12), cx = rt.i16(p + 14), cy = rt.i16(p + 16); p += 18;
    const szOrOrd = () => { if (rt.u16(p) === 0xffff) { const v = rt.u16(p + 2); p += 4; return v; } const s = rt.wstr(p); p += 2 * (s.length + 1); return s; };
    szOrOrd(); szOrOrd(); const title = szOrOrd();
    if (style & 0x40) { p += 2; szOrOrd(); }
    const DX = v => Math.round(v * 6 / 4), DY = v => Math.round(v * 13 / 8);
    const cap = (style & WS.CAPTION) === WS.CAPTION, isChild = (style & WS.CHILD) !== 0;
    const ww = DX(cx) + (cap && !isChild ? 8 : 0), wh = DY(cy) + (cap && !isChild ? 26 : 0);
    const owner = win(parentH);
    const px = isChild ? DX(x) : (W - ww) >> 1, py = isChild ? DY(y) : (H - wh) >> 1;
    const h = createWindow(ex, strPtr('#32770'), title ? strPtr(String(title)) : 0, style & ~WS.VISIBLE, px, py, ww, wh, parentH, 0, hinst, 0);
    if (!h) return 0; const w = win(h); w32(w.extra + 4, proc); w.isDialog = true; w.font = G.obj(G.stock[13]);
    const CLASSES = { 0x80: 'BUTTON', 0x81: 'EDIT', 0x82: 'STATIC', 0x83: 'LISTBOX', 0x84: 'SCROLLBAR', 0x85: 'COMBOBOX' };
    for (let i = 0; i < n; i++) {
      p = (p + 3) & ~3;
      const st = u32(p), ext = u32(p + 4), ix = rt.i16(p + 8), iy = rt.i16(p + 10), icx = rt.i16(p + 12), icy = rt.i16(p + 14), id = rt.u16(p + 16); p += 18;
      let cls = szOrOrd(); if (typeof cls === 'number') cls = CLASSES[cls] || 'STATIC';
      const text = szOrOrd(); const extra = rt.u16(p); p += 2 + extra;
      const ch = createWindow(ext, strPtr(cls), typeof text === 'string' && text ? strPtr(text) : 0, st | WS.CHILD, DX(ix), DY(iy), DX(icx), DY(icy), h, id, hinst, 0);
      if (ch) { const c = win(ch); if (c) { send(c, WM.SETFONT, G.stock[13], 0); if (c.cls.builtin === 'button' && (st & 15) === 1) w.defId = id; } }
    }
    if (!win(h)) return 0;
    const first = firstTab(w);
    if (send(w, WM.INITDIALOG, first ? first.hwnd : 0, param) && win(h) && first && !first.destroyed && !(U.focus && isDescendant(U.focus, w))) w.lastFocus = first;
    if (!win(h)) return 0;
    if (style & WS.VISIBLE) showWindow(w, 5);
    return h;
  }

  // ---- wsprintf
  rt.sprintf = (fmt, args) => {
    let out = '', ai = 0; const f = rt.str(fmt);
    for (let i = 0; i < f.length; i++) {
      if (f[i] !== '%') { out += f[i]; continue; }
      let j = i + 1, flags = '', width = '', prec = '';
      while ('-0#+ '.includes(f[j])) flags += f[j++];
      while (/[0-9]/.test(f[j])) width += f[j++];
      if (f[j] === '.') { j++; while (/[0-9]/.test(f[j])) prec += f[j++]; }
      while ('lhw'.includes(f[j])) j++;
      const c = f[j]; let s;
      if (c === '%') s = '%';
      else { const v = i32(args + 4 * ai++); if (c === 'd' || c === 'i') s = String(v); else if (c === 'u') s = String(v >>> 0); else if (c === 'x') s = (v >>> 0).toString(16); else if (c === 'X') s = (v >>> 0).toString(16).toUpperCase(); else if (c === 'c' || c === 'C') s = String.fromCharCode(v & 255); else if (c === 's' || c === 'S') { s = v ? rt.str(v) : '(null)'; if (prec) s = s.slice(0, +prec); } else s = '%' + c; if (prec && 'diuxX'.includes(c)) s = s.padStart(+prec, '0'); }
      if (width) s = flags.includes('-') ? s.padEnd(+width) : s.padStart(+width, flags.includes('0') ? '0' : ' ');
      out += s; i = j;
    }
    return out;
  };
  const rectOp = fn => (a, b, c) => fn(a, b, c);
  const empty = r => r.r <= r.l || r.b <= r.t;
  const A = {
    __DefDlgProc: [4, dlgProc], __ButtonProc: [4, buttonProc], __StaticProc: [4, staticProc], __EditProc: [4, editProc], __ListProc: [4, listProc(false)], __ComboProc: [4, listProc(true)],
    DefWindowProcA: [4, defProc],
    RegisterClassA: [1, p => { const name = (u32(p + 36) >>> 0) < 0x10000 ? '#' + u32(p + 36) : rt.str(u32(p + 36)); if (U.classes.has(name.toUpperCase())) { rt.lastError = 1410; return 0; } return addClass({ name, style: u32(p), proc: u32(p + 4), clsExtra: u32(p + 8), wndExtra: u32(p + 12), hinst: u32(p + 16), icon: u32(p + 20), cursor: u32(p + 24), background: u32(p + 28), menuName: u32(p + 32) }); }],
    UnregisterClassA: [2, p => { const c = findClass(p); if (!c) return 0; U.classes.delete(c.name.toUpperCase()); U.atoms.delete(c.atom); return 1; }],
    GetClassInfoA: [3, (hinst, p, out) => { const c = findClass(p); if (!c) return 0; w32(out, c.style); w32(out + 4, c.proc); w32(out + 8, c.clsExtra); w32(out + 12, c.wndExtra); w32(out + 16, c.hinst); w32(out + 20, c.icon); w32(out + 24, c.cursor); w32(out + 28, c.background); w32(out + 32, c.menuName); w32(out + 36, strPtr(c.name)); return 1; }],
    GetClassNameA: [3, (h, buf, n) => { const w = win(h); return w ? rt.putStr(buf, w.cls.name, n) : 0; }],
    CreateWindowExA: [12, createWindow],
    DestroyWindow: [1, h => destroy(win(h))],
    ShowWindow: [2, (h, cmd) => { const w = win(h); return w ? showWindow(w, cmd) : 0; }],
    UpdateWindow: [1, h => { const w = win(h); if (!w) return 0; const go = x => { if (!x.visible) return; if (x.ncDirty) drawFrame(x); if (x.update) send(x, WM.PAINT, 0, 0); for (const c of [...x.children]) go(c); }; go(w); return 1; }],
    IsWindow: [1, h => win(h) ? 1 : 0], IsWindowVisible: [1, h => { const w = win(h); return w && isVisible(w) ? 1 : 0; }], IsWindowEnabled: [1, h => { const w = win(h); return w && w.enabled ? 1 : 0; }], IsIconic: [1, () => 0],
    IsChild: [2, (p, c) => { const a = win(p), b = win(c); return a && b && b !== a && isDescendant(b, a) ? 1 : 0; }],
    EnableWindow: [2, (h, en) => { const w = win(h); if (!w) return 0; const was = !w.enabled; if (w.enabled !== !!en) { w.enabled = !!en; w.style = en ? w.style & ~WS.DISABLED : w.style | WS.DISABLED; send(w, WM.ENABLE, en ? 1 : 0, 0); } return was ? 1 : 0; }],
    GetParent: [1, h => { const w = win(h); return !w ? 0 : w.parent ? w.parent.hwnd : w.owner ? w.owner.hwnd : 0; }],
    GetWindow: [2, (h, cmd) => { const w = win(h); if (!w) return 0; const sib = w.parent ? w.parent.children : U.top, i = sib.indexOf(w); const r = cmd === 5 ? w.children[0] : cmd === 4 ? w.owner : cmd === 0 ? sib[0] : cmd === 1 ? sib[sib.length - 1] : cmd === 2 ? sib[i + 1] : cmd === 3 ? sib[i - 1] : null; return r ? r.hwnd : 0; }],
    GetTopWindow: [1, h => { const w = win(h); const l = w ? w.children : U.top; return l.length ? l[0].hwnd : 0; }],
    GetDesktopWindow: [0, () => DESKTOP], GetActiveWindow: [0, () => U.active ? U.active.hwnd : 0], GetForegroundWindow: [0, () => U.active ? U.active.hwnd : 0],
    GetLastActivePopup: [1, h => { const w = win(h); if (!w) return h; const pop = [...U.top].reverse().find(t => t.owner === w && t.visible); return pop ? pop.hwnd : h; }],
    SetActiveWindow: [1, h => { const o = U.active ? U.active.hwnd : 0; const w = win(h); if (w) activate(w); return o; }], SetForegroundWindow: [1, h => { const w = win(h); if (w) activate(w); return 1; }], BringWindowToTop: [1, h => { const w = win(h); if (w && !w.parent) activate(w); return 1; }],
    GetFocus: [0, () => U.focus ? U.focus.hwnd : 0], SetFocus: [1, h => setFocus(win(h) || null)],
    GetCapture: [0, () => U.capture ? U.capture.hwnd : 0], SetCapture: [1, h => { const o = U.capture ? U.capture.hwnd : 0; U.capture = win(h) || null; return o; }], ReleaseCapture: [0, () => { U.capture = null; return 1; }],
    FindWindowA: [2, () => 0], GetWindowThreadProcessId: [2, (h, p) => { if (p) w32(p, 1); return 1; }], ShowOwnedPopups: [2, () => 1],
    GetWindowLongA: [2, (h, i) => { const w = win(h); if (!w) return 0; switch (i) { case -4: return w.proc; case -6: return w.hinst; case -8: return w.parent ? w.parent.hwnd : w.owner ? w.owner.hwnd : 0; case -12: return w.id; case -16: return w.style; case -20: return w.ex; case -21: return w.userdata; } return w.extra && i >= 0 && i + 4 <= w.cls.wndExtra ? u32(w.extra + i) : 0; }],
    SetWindowLongA: [3, (h, i, v) => { const w = win(h); if (!w) return 0; let o = 0; switch (i) { case -4: o = w.proc; w.proc = v >>> 0; return o; case -6: o = w.hinst; w.hinst = v; return o; case -12: o = w.id; w.id = v; return o; case -16: o = w.style; w.style = v; w.enabled = !(v & WS.DISABLED); return o; case -20: o = w.ex; w.ex = v; return o; case -21: o = w.userdata; w.userdata = v; return o; case -8: o = w.owner ? w.owner.hwnd : 0; w.owner = win(v) || null; return o; } if (w.extra && i >= 0 && i + 4 <= w.cls.wndExtra) { o = u32(w.extra + i); w32(w.extra + i, v); } return o; }],
    SetPropA: [3, (h, n, v) => { const w = win(h); if (!w) return 0; w.props.set((n >>> 0) < 0x10000 ? n >>> 0 : rt.str(n).toUpperCase(), v); return 1; }],
    GetPropA: [2, (h, n) => { const w = win(h); if (!w) return 0; return w.props.get((n >>> 0) < 0x10000 ? n >>> 0 : rt.str(n).toUpperCase()) | 0; }],
    RemovePropA: [2, (h, n) => { const w = win(h); if (!w) return 0; const k = (n >>> 0) < 0x10000 ? n >>> 0 : rt.str(n).toUpperCase(), v = w.props.get(k) | 0; w.props.delete(k); return v; }],
    GetWindowTextA: [3, (h, buf, n) => { const w = win(h); return w ? send(w, WM.GETTEXT, n, buf) : 0; }], GetWindowTextLengthA: [1, h => { const w = win(h); return w ? send(w, WM.GETTEXTLENGTH, 0, 0) : 0; }],
    SetWindowTextA: [2, (h, p) => { const w = win(h); return w ? send(w, WM.SETTEXT, 0, p) : 0; }],
    // geometry
    GetClientRect: [2, (h, p) => { const w = win(h); if (h === DESKTOP || !w) { putRect(p, { l: 0, t: 0, r: W, b: H }); return 1; } putRect(p, { l: 0, t: 0, r: clientW(w), b: _clientH(w) }); return 1; }],
    GetWindowRect: [2, (h, p) => { const w = win(h); if (h === DESKTOP || !w) { putRect(p, { l: 0, t: 0, r: W, b: H }); return 1; } const o = origin(w); putRect(p, { l: o.x - w.nc.l, t: o.y - w.nc.t, r: o.x - w.nc.l + w.w, b: o.y - w.nc.t + w.hh }); return 1; }],
    ClientToScreen: [2, (h, p) => { const w = win(h); if (w) { const o = origin(w); w32(p, i32(p) + o.x); w32(p + 4, i32(p + 4) + o.y); } return 1; }],
    ScreenToClient: [2, (h, p) => { const w = win(h); if (w) { const o = origin(w); w32(p, i32(p) - o.x); w32(p + 4, i32(p + 4) - o.y); } return 1; }],
    MapWindowPoints: [4, (a, b, p, n) => { const wa = win(a), wb = win(b), oa = wa ? origin(wa) : { x: 0, y: 0 }, ob = wb ? origin(wb) : { x: 0, y: 0 }; for (let i = 0; i < n; i++) { w32(p + 8 * i, i32(p + 8 * i) + oa.x - ob.x); w32(p + 8 * i + 4, i32(p + 8 * i + 4) + oa.y - ob.y); } return MAKELONG(oa.x - ob.x, oa.y - ob.y); }],
    WindowFromPoint: [2, (x, y) => { const w = windowFromPoint(x, y); return w ? w.hwnd : 0; }],
    SetWindowPos: [7, (h, after, x, y, cx, cy, fl) => { const w = win(h); if (!w) return 0; if (w.parent || w === U.main) return setPos(w, x, y, cx, cy, fl); return setPos(w, x, y, cx, cy, fl); }],
    MoveWindow: [6, (h, x, y, cx, cy) => { const w = win(h); return w ? setPos(w, x, y, cx, cy, 0) : 0; }],
    BeginDeferWindowPos: [1, () => 1], DeferWindowPos: [8, (d, h, after, x, y, cx, cy, fl) => { const w = win(h); if (w) setPos(w, x, y, cx, cy, fl); return 1; }], EndDeferWindowPos: [1, () => 1],
    AdjustWindowRectEx: [4, () => 1],
    GetWindowPlacement: [2, (h, p) => { const w = win(h); if (!w) return 0; w32(p, 44); w32(p + 4, 0); w32(p + 8, w === U.main ? 3 : 1); putRect(p + 28, { l: w.x, t: w.y, r: w.x + w.w, b: w.y + w.hh }); return 1; }], SetWindowPlacement: [2, () => 1],
    GetSystemMetrics: [1, i => ({ 0: W, 1: H, 2: 16, 3: 16, 4: 19, 5: 1, 6: 1, 7: 3, 8: 3, 11: 32, 12: 32, 13: 32, 14: 32, 15: 0, 16: W, 17: H, 19: 1, 28: 100, 29: 30, 36: 4, 37: 4, 43: 3, 45: 2, 46: 2, 61: W, 62: H })[i] | 0],
    GetSysColor: [1, sysColor],
    SystemParametersInfoA: [4, (a, b, p) => { if (a === 48 && p) { putRect(p, { l: 0, t: 0, r: W, b: H }); return 1; } return 0; }],
    // rectangles
    SetRect: [5, (p, l, t, r, b) => { putRect(p, { l, t, r, b }); return 1; }], SetRectEmpty: [1, p => { putRect(p, { l: 0, t: 0, r: 0, b: 0 }); return 1; }],
    CopyRect: [2, (d, s) => { putRect(d, getRect(s)); return 1; }], IsRectEmpty: [1, p => empty(getRect(p)) ? 1 : 0],
    InflateRect: [3, (p, dx, dy) => { const r = getRect(p); putRect(p, { l: r.l - dx, t: r.t - dy, r: r.r + dx, b: r.b + dy }); return 1; }],
    OffsetRect: [3, (p, dx, dy) => { const r = getRect(p); putRect(p, { l: r.l + dx, t: r.t + dy, r: r.r + dx, b: r.b + dy }); return 1; }],
    EqualRect: [2, (a, b) => { const x = getRect(a), y = getRect(b); return x.l === y.l && x.t === y.t && x.r === y.r && x.b === y.b ? 1 : 0; }],
    PtInRect: [3, (p, x, y) => { const r = getRect(p); return x >= r.l && x < r.r && y >= r.t && y < r.b ? 1 : 0; }],
    IntersectRect: [3, (d, a, b) => { const x = getRect(a), y = getRect(b), r = { l: Math.max(x.l, y.l), t: Math.max(x.t, y.t), r: Math.min(x.r, y.r), b: Math.min(x.b, y.b) }; if (empty(r)) { putRect(d, { l: 0, t: 0, r: 0, b: 0 }); return 0; } putRect(d, r); return 1; }],
    UnionRect: [3, (d, a, b) => { const x = getRect(a), y = getRect(b); const r = empty(x) ? y : empty(y) ? x : { l: Math.min(x.l, y.l), t: Math.min(x.t, y.t), r: Math.max(x.r, y.r), b: Math.max(x.b, y.b) }; putRect(d, r); return empty(r) ? 0 : 1; }],
    // painting
    GetDC: [1, h => getDC(win(h) || null)], ReleaseDC: [2, (h, dc) => { releaseDC(dc); return 1; }],
    BeginPaint: [2, (h, ps) => { const w = win(h); return w ? beginPaint(w, ps) : 0; }], EndPaint: [2, (h, ps) => { const w = win(h); return w ? endPaint(w, ps) : 0; }],
    InvalidateRect: [3, (h, p, erase) => { const w = win(h); if (!w) { if (!h) invalidateAll(); return 1; } invalidate(w, p ? getRect(p) : null, !!erase); return 1; }],
    ValidateRect: [2, h => { const w = win(h); if (w) { w.update = null; w.erase = false; } return 1; }],
    RedrawWindow: [4, (h, p, rgn, fl) => { const w = win(h) || U.main; if (!w) return 0; if (fl & 1) invalidate(w, p ? getRect(p) : null, !!(fl & 4)); if (fl & 0x100) A.UpdateWindow[1](w.hwnd); return 1; }],
    FillRect: [3, (hdc, p, hb) => { const d = G.DC(hdc); if (!d) return 0; const r = getRect(p), color = (hb >>> 0) <= 31 ? sysColor(hb - 1) : (G.obj(hb) || {}).color; if (color === undefined) return 1; G.fill(d, r.l + d.ox + d.vx, r.t + d.oy + d.vy, r.r + d.ox + d.vx, r.b + d.oy + d.vy, G.colorIndex(d, color)); return 1; }],
    DrawTextA: [5, (hdc, s, n, p, fmt) => { const d = G.DC(hdc); if (!d) return 0; const str = n < 0 ? rt.str(s) : rt.latin1(m8.subarray(s, s + n)), r = getRect(p), hgt = G.drawText(d, str, r, fmt); if (fmt & 0x400) putRect(p, r); return hgt; }],
    TabbedTextOutA: [8, (hdc, x, y, s, n) => { const d = G.DC(hdc); if (!d) return 0; const mt = G.textOut(d, x, y, rt.latin1(m8.subarray(s, s + n)).replace(/\t/g, '    ')); return MAKELONG(mt.w, mt.h); }],
    GrayStringA: [9, (hdc, hb, fn, s, n, x, y) => { const d = G.DC(hdc); if (!d || !s) return 0; const c = d.textColor; d.textColor = 0x808080; G.textOut(d, x, y, n ? rt.latin1(m8.subarray(s, s + n)) : rt.str(s)); d.textColor = c; return 1; }],
    // messages
    GetMessageA: [4, (p, h, lo, hi) => { for (;;) { const q = nextMessage(h, lo, hi, true); if (q) { putMsg(p, q); if (q.msg === WM.QUIT) return 0; preDeliver(q); return 1; } let wait = 50; const now = rt.ticks(); for (const t of U.timers) wait = Math.min(wait, Math.max(0, t.next - now)); if (host().wait) host().wait(wait); else throw new Error('message loop idle with no host'); } }],
    PeekMessageA: [5, (p, h, lo, hi, fl) => { const q = nextMessage(h, lo, hi, !!(fl & 1)); if (!q) { if (host().yield) host().yield(); return 0; } putMsg(p, q); if (fl & 1) preDeliver(q); return 1; }],
    WaitMessage: [0, () => { if (!U.queue.length && host().wait) host().wait(20); return 1; }],
    TranslateMessage: [1, p => { const q = U.lastMsg; if (q && u32(p + 4) === WM.KEYDOWN && q.ch) { U.queue.unshift({ hwnd: u32(p), msg: WM.CHAR, wp: q.ch, lp: 1, time: q.time, pt: q.pt }); q.ch = 0; return 1; } return 0; }],
    DispatchMessageA: [1, p => { const h = u32(p), msg = u32(p + 4), wp = u32(p + 8), lp = u32(p + 12); if (msg === WM.TIMER && lp) return rt.call(lp, h, msg, wp, rt.ticks()); const w = win(h); return w ? send(w, msg, wp, lp) : 0; }],
    SendMessageA: [4, (h, msg, wp, lp) => { const w = win(h); return w ? send(w, msg, wp, lp) : 0; }],
    PostMessageA: [4, (h, msg, wp, lp) => { const w = win(h); if (h && !w) return 0; post(w, msg, wp, lp); return 1; }],
    PostQuitMessage: [1, code => { U.quit = code; }],
    CallWindowProcA: [5, (proc, h, msg, wp, lp) => proc ? rt.call(proc, h, msg, wp, lp) : 0],
    GetMessagePos: [0, () => U.msgPos], GetMessageTime: [0, () => U.msgTime], SetMessageQueue: [1, () => 1],
    RegisterWindowMessageA: [1, p => { const s = rt.str(p).toUpperCase(); if (!U.regMsgs) U.regMsgs = new Map(); if (!U.regMsgs.has(s)) U.regMsgs.set(s, 0xC000 + U.regMsgs.size); return U.regMsgs.get(s); }],
    SetTimer: [4, (h, id, ms, proc) => { const w = win(h) || null; if (!w && !id) id = 0x7000 + U.timers.length; U.timers = U.timers.filter(t => !(t.win === w && t.id === id)); U.timers.push({ win: w, id, ms: Math.max(1, ms), next: rt.ticks() + Math.max(1, ms), proc }); return id || 1; }],
    KillTimer: [2, (h, id) => { const w = win(h) || null, n = U.timers.length; U.timers = U.timers.filter(t => !(t.win === w && t.id === id)); U.queue = U.queue.filter(q => !(q.msg === WM.TIMER && q.wp === id && q.hwnd === (w ? w.hwnd : 0))); return n !== U.timers.length ? 1 : 0; }],
    SetWindowsHookExA: [4, (id, proc) => { const hk = { h: U.next, id, proc }; U.next += 4; U.hooks.push(hk); return hk.h; }], UnhookWindowsHookEx: [1, h => { U.hooks = U.hooks.filter(k => k.h !== h); return 1; }], CallNextHookEx: [4, () => 0],
    // input
    GetKeyState: [1, vk => { const v = U.keys[vk & 255]; return ((v & 0x80) ? 0xFF80 : 0) | (v & 1); }], GetCursorPos: [1, p => { w32(p, U.mouse.x); w32(p + 4, U.mouse.y); return 1; }],
    SetCursor: [1, setCursor], ShowCursor: [1, showCursor],
    LoadCursorA: [2, loadCursor],
    LoadIconA: [2, () => 0x1C0], MessageBeep: [1, () => 1],
    // resources
    LoadStringA: [4, (hinst, id, buf, n) => { const r = rt.resourceData(hinst, (id >> 4) + 1, 6); if (!r) { if (n) m8[buf] = 0; return 0; } let p = r.addr; for (let i = 0; i < (id & 15); i++) p += 2 + 2 * rt.u16(p); const len = rt.u16(p); let s = ''; for (let i = 0; i < len; i++) { const c = rt.u16(p + 2 + 2 * i); s += String.fromCharCode(c < 256 ? c : 63); } return rt.putStr(buf, s, n); }],
    LoadBitmapA: [2, (hinst, name) => G.loadBitmapResource(hinst, rt.resId(name))],
    LoadAcceleratorsA: [2, (hinst, name) => { const r = rt.resourceData(hinst, rt.resId(name), 9); if (!r) return 0; const list = []; for (let p = r.addr; p < r.addr + r.size; p += 8) { list.push({ fl: m8[p], key: rt.u16(p + 2), cmd: rt.u16(p + 4) }); if (m8[p] & 0x80) break; } const h = U.next; U.next += 4; if (!U.accels) U.accels = new Map(); U.accels.set(h, list); return h; }],
    TranslateAcceleratorA: [3, (h, ha, p) => { const list = U.accels && U.accels.get(ha); if (!list) return 0; const msg = u32(p + 4), wp = u32(p + 8); if (msg !== WM.KEYDOWN && msg !== WM.SYSKEYDOWN) return 0; const ctrl = !!(U.keys[17] & 0x80), shift = !!(U.keys[16] & 0x80), alt = !!(U.keys[18] & 0x80); for (const a of list) { if (!(a.fl & 1) || a.key !== wp) continue; if (!!(a.fl & 8) !== ctrl || !!(a.fl & 4) !== shift || !!(a.fl & 0x10) !== alt) continue; const w = win(h); if (w) send(w, WM.COMMAND, MAKELONG(a.cmd, 1), 0); return 1; } return 0; }],
    // menus
    LoadMenuA: [2, (hinst, name) => { const r = rt.resourceData(hinst, rt.resId(name), 4); return r ? parseMenu(r.addr).h : 0; }],
    DestroyMenu: [1, h => U.menus.delete(h) ? 1 : 0],
    GetMenu: [1, h => { const w = win(h); return w && !w.parent ? w.menu : 0; }], SetMenu: [2, (h, hm) => { const w = win(h); if (!w) return 0; w.menu = hm; if (w === U.main) syncMenu(); return 1; }], DrawMenuBar: [1, () => { syncMenu(); return 1; }],
    GetSubMenu: [2, (h, pos) => { const mnu = U.menus.get(h); return mnu && mnu.items[pos] && mnu.items[pos].sub ? mnu.items[pos].sub.h : 0; }],
    GetMenuItemCount: [1, h => { const mnu = U.menus.get(h); return mnu ? mnu.items.length : -1; }],
    GetMenuItemID: [2, (h, pos) => { const mnu = U.menus.get(h); const it = mnu && mnu.items[pos]; return !it || it.sub ? -1 : it.id; }],
    GetMenuState: [3, (h, id, fl) => { const r = findItem(U.menus.get(h), id, fl); if (!r) return -1; return r.it.sub ? (r.it.flags & 0xff) | 0x10 | (r.it.sub.items.length << 8) : r.it.flags; }],
    GetMenuStringA: [5, (h, id, buf, n, fl) => { const r = findItem(U.menus.get(h), id, fl); if (!r) return 0; return buf ? rt.putStr(buf, r.it.text, n) : r.it.text.length; }],
    CheckMenuItem: [3, (h, id, fl) => { const r = findItem(U.menus.get(h), id, fl); if (!r) return -1; const o = r.it.flags & 8; r.it.flags = (r.it.flags & ~8) | (fl & 8); return o; }],
    EnableMenuItem: [3, (h, id, fl) => { const r = findItem(U.menus.get(h), id, fl); if (!r) return -1; const o = r.it.flags & 3; r.it.flags = (r.it.flags & ~3) | (fl & 3); return o; }],
    ModifyMenuA: [5, (h, pos, fl, id, p) => { const r = findItem(U.menus.get(h), pos, fl); if (!r) return 0; r.it.flags = fl & ~0x400; if (fl & 0x10) r.it.sub = U.menus.get(id) || null; else { r.it.id = id & 0xffff; r.it.sub = null; } if (!(fl & 0x904) && p) r.it.text = rt.str(p); return 1; }],
    InsertMenuA: [5, (h, pos, fl, id, p) => { const mnu = U.menus.get(h); if (!mnu) return 0; const it = { id: (fl & 0x10) ? 0 : id & 0xffff, text: !(fl & 0x904) && p ? rt.str(p) : '', flags: fl & ~0x400, sub: (fl & 0x10) ? U.menus.get(id) || null : null }; let i = mnu.items.length; if (pos !== -1) { const r = findItem(mnu, pos, fl); if (r && r.mnu === mnu) i = r.i; } mnu.items.splice(i, 0, it); return 1; }],
    DeleteMenu: [3, (h, pos, fl) => { const r = findItem(U.menus.get(h), pos, fl); if (!r) return 0; r.mnu.items.splice(r.i, 1); return 1; }], RemoveMenu: [3, (h, pos, fl) => A.DeleteMenu[1](h, pos, fl)],
    GetMenuCheckMarkDimensions: [0, () => MAKELONG(13, 13)], SetMenuItemBitmaps: [5, () => 1],
    // dialogs
    CreateDialogIndirectParamA: [5, createDialog],
    EndDialog: [2, (h, r) => { const w = win(h); if (!w) return 0; w.dlgResult = r; showWindow(w, 0); return 1; }],
    GetDlgItem: [2, (h, id) => { const w = win(h); if (!w) return 0; const c = w.children.find(x => x.id === (id & 0xffff)); return c ? c.hwnd : 0; }],
    GetDlgCtrlID: [1, h => { const w = win(h); return w ? w.id : 0; }],
    SendDlgItemMessageA: [5, (h, id, msg, wp, lp) => { const c = win(A.GetDlgItem[1](h, id)); return c ? send(c, msg, wp, lp) : 0; }],
    SetDlgItemTextA: [3, (h, id, p) => { const c = win(A.GetDlgItem[1](h, id)); return c ? send(c, WM.SETTEXT, 0, p) : 0; }],
    GetDlgItemTextA: [4, (h, id, buf, n) => { const c = win(A.GetDlgItem[1](h, id)); if (!c) { if (n) m8[buf] = 0; return 0; } return send(c, WM.GETTEXT, n, buf); }],
    GetNextDlgTabItem: [3, (h, hc, prev) => { const w = win(h); if (!w) return 0; const t = tabStops(w); if (!t.length) return 0; const i = t.indexOf(win(hc)); return t[(i + (prev ? -1 : 1) + t.length) % t.length].hwnd; }],
    IsDialogMessageA: [2, (h, p) => {
      const w = win(h), msg = u32(p + 4), wp = u32(p + 8), target = win(u32(p)); if (!w || !target || !isDescendant(target, w)) return 0;
      if (msg === WM.KEYDOWN) {
        const code = send(target, WM.GETDLGCODE, 0, 0);
        if (wp === 9) { const nx = win(A.GetNextDlgTabItem[1](h, target.hwnd, (U.keys[16] & 0x80) ? 1 : 0)); if (nx) setFocus(nx); return 1; }
        if (wp === 13 && !(code & 4)) { const id = target.cls.builtin === 'button' && (target.style & 15) <= 1 ? target.id : (w.defId || 1); const b = w.children.find(c => c.id === id); if (!b || b.enabled) send(w, WM.COMMAND, MAKELONG(id, 0), b ? b.hwnd : 0); return 1; }
        if (wp === 27) { send(w, WM.COMMAND, 2, 0); return 1; }
      }
      A.TranslateMessage[1](p); A.DispatchMessageA[1](p); return 1;
    }],
    MessageBoxA: [4, (h, text, cap, type) => { const t = rt.str(text) || '', c = cap ? rt.str(cap) : 'Error'; if (host().messageBox) return host().messageBox(t, c, type); console.log('MessageBox [' + c + '] ' + t); const k = type & 15; return k === 4 || k === 3 ? 6 : 1; }],
    // misc
    CharUpperA: [1, p => { if ((p >>> 0) < 0x10000) return rt.upper(p & 255); for (let a = p; m8[a]; a++) m8[a] = rt.upper(m8[a]); return p; }],
    wsprintfA: [-1, sp => { const s = rt.sprintf(u32(sp + 4), sp + 8); rt.putStr(u32(sp), s); return s.length; }],
    OpenClipboard: [1, () => 0], CloseClipboard: [0, () => 1], EmptyClipboard: [0, () => 1], GetClipboardData: [1, () => 0], SetClipboardData: [2, () => 0], IsClipboardFormatAvailable: [1, () => 0],
    WinHelpA: [4, () => 1], ExitWindowsEx: [2, () => 0], GetScrollInfo: [3, () => 0], SetScrollPos: [4, () => 0], SetScrollRange: [5, () => 1],
    ReuseDDElParam: [5, (lp) => lp], UnpackDDElParam: [4, () => 0],
  };
  rt.registerApis({ USER32: A });
  const builtin = (name, thunk, extra, kind, bg) => addClass({ name, style: 0, proc: procThunk(thunk), clsExtra: 0, wndExtra: extra, hinst: 0, icon: 0, cursor: 0, background: bg || 0, menuName: 0, builtin: kind });
  builtin('#32770', '__DefDlgProc', 30, 'dialog'); builtin('BUTTON', '__ButtonProc', 0, 'button'); builtin('STATIC', '__StaticProc', 0, 'static');
  builtin('EDIT', '__EditProc', 0, 'edit'); builtin('LISTBOX', '__ListProc', 0, 'listbox'); builtin('COMBOBOX', '__ComboProc', 0, 'combobox'); builtin('SCROLLBAR', 'DefWindowProcA', 0, 'scrollbar');
}
if (typeof module !== 'undefined') module.exports = install; else globalThis.TFF_USER32 = install;
})();
