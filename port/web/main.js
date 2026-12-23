// Page side: shows the emulated screen, forwards input, renders the menu bar and message boxes.
'use strict';
const canvas = document.getElementById('screen'), ctx = canvas.getContext('2d');
const statusEl = document.getElementById('status'), menubar = document.getElementById('menubar');
if (!self.crossOriginIsolated) statusEl.textContent = 'This page needs cross-origin isolation (open it through serve.py).';

// shared event ring: [0] = number of events written, [4]/[5] = reply sequence/value, events from index 16 (4 ints each)
const ring = new Int32Array(new SharedArrayBuffer(4 * 4096));
function emit(type, a, b, c) {
  const n = Atomics.load(ring, 0), o = 16 + (n % 1000) * 4;
  ring[o] = type; ring[o + 1] = a | 0; ring[o + 2] = b | 0; ring[o + 3] = c | 0;
  Atomics.store(ring, 0, n + 1); Atomics.notify(ring, 0);
}
function reply(v) { ring[5] = v; Atomics.add(ring, 4, 1); Atomics.notify(ring, 4); }

let hdBytes = null;
let screenBytes = null, palette = null, image = null, out32 = null, W = 640, H = 480;
function frame() {
  if (screenBytes) {
    for (let i = 0, n = W * H; i < n; i++) out32[i] = palette[screenBytes[i]];
    ctx.putImageData(image, 0, 0);
    if (HD.on) HD.draw(hdBytes || (hdBytes = new Uint8Array(image.data.buffer)), W, H);
  }
  requestAnimationFrame(frame);
}
function fit() {
  const frame = document.getElementById('frame'), extra = frame.offsetHeight - canvas.offsetHeight;      // menu bar and anything else around the picture
  const s = Math.max(0.3, Math.min(innerWidth / W, (innerHeight - Math.max(0, extra)) / H));              // as large as fits, keeping 4:3
  canvas.style.width = Math.floor(W * s) + 'px'; canvas.style.height = Math.floor(H * s) + 'px';
  HD.resize(Math.floor(W * s), Math.floor(H * s));
  document.getElementById('login').style.transform = 'scale(' + Math.floor(W * s) / W + ')';
}
addEventListener('resize', fit);
// mouse pointer: a CSS keyword for Windows system cursors, or the game's own cursor image scaled like the canvas
let curMsg = null; const curCache = new Map();
function applyCursor() {
  const d = curMsg; if (!d) return;
  if (!d.image) { canvas.style.cursor = d.css; return; }
  const im = d.image, s = Math.max(1, Math.min(Math.round(parseInt(canvas.style.width) / W) || 1, Math.floor(128 / Math.max(im.w, im.h)))), key = im.key + '@' + s;
  let css = curCache.get(key);
  if (!css) {
    const a = document.createElement('canvas'); a.width = im.w; a.height = im.h; a.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(im.rgba), im.w, im.h), 0, 0);
    const b = document.createElement('canvas'); b.width = im.w * s; b.height = im.h * s; const c = b.getContext('2d'); c.imageSmoothingEnabled = false; c.drawImage(a, 0, 0, b.width, b.height);
    css = 'url(' + b.toDataURL('image/png') + ') ' + im.hotX * s + ' ' + im.hotY * s + ', ' + d.css; curCache.set(key, css);
  }
  canvas.style.cursor = css;
}
addEventListener('resize', applyCursor);

const worker = new Worker('worker.js');
worker.onmessage = e => {
  const d = e.data;
  if (d.type === 'ready') {
    W = d.W; H = d.H; canvas.width = W; canvas.height = H; fit();
    screenBytes = new Uint8Array(d.buffer, d.screenBase, W * H); palette = new Uint32Array(d.buffer, d.palBase, 256);
    image = ctx.createImageData(W, H); out32 = new Uint32Array(image.data.buffer);
    statusEl.textContent = ''; focusGame(); requestAnimationFrame(frame);
  } else if (d.type === 'status') statusEl.textContent = d.text;
  else if (d.type === 'title') { onTitle(d.text); }
  else if (d.type === 'menu') renderMenu(d.menu);
  else if (d.type === 'messagebox') showBox(d);
  else if (d.type === 'cursor') { curMsg = d; applyCursor(); }
  else if (d.type === 'exit') statusEl.textContent = 'The game has closed. Reload the page to start again.';
  else if (d.type === 'error') { statusEl.textContent = 'Stopped: ' + d.message; console.error(d.message, d.detail); }
  else if (d.type === 'log') console.log(d.text);
  else if (d.type === 'font') { const f = new FontFace('tff-' + d.full, d.data.buffer); f.load().then(() => document.fonts.add(f), () => { }); }
  else if (d.type === 'file') saveFile(d.path, d.data);
  else if (d.type === 'audio') audioMsg(d);
};
worker.onerror = e => { statusEl.textContent = 'Worker error: ' + e.message; };
// files the game writes are kept in this browser's IndexedDB so scores survive a reload
let db = null;
const dbReady = new Promise(res => { const r = indexedDB.open('tff-files', 1); r.onupgradeneeded = () => r.result.createObjectStore('files'); r.onsuccess = () => { db = r.result; res(); }; r.onerror = () => res(); });
function saveFile(path, data) { if (!db) return; const st = db.transaction('files', 'readwrite').objectStore('files'); if (data) st.put(data, path); else st.delete(path); }
// ---- accounts: the log-in boxes sit on the game's own "Enter your name." screen
const $ = id => document.getElementById(id);
let account = null, atLogin = false, named = false, gameKeys = false, startGame;   // gameKeys: keyboard reaches the game only after login
const started = new Promise(res => { startGame = res; });
// Starts by itself. Browsers keep sound off until the first click or key press, so sound joins in from then on.
addEventListener('load', () => { $('start').style.display = 'none'; initAudio(); focusGame(); startGame(); });
// phones (iPhone above all) only let sound start from inside a tap, and stop it again after a call or app switch ("interrupted")
for (const ev of ['pointerdown', 'keydown', 'touchend', 'click']) addEventListener(ev, () => {
  if (!actx || actx.state === 'running') return;
  actx.resume();
  try { const s = actx.createBufferSource(); s.buffer = actx.createBuffer(1, 1, 22050); s.connect(actx.destination); s.start(0); } catch (e) { }
}, true);
async function api(path, body) {
  try {
    const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let j = {}; try { j = await r.json(); } catch (e) { }
    return { status: r.status, j };
  } catch (e) { return { status: 0, j: { message: 'Cannot reach the server.' } }; }
}
const loginShown = () => $('login').style.display === 'block' && !$('login').classList.contains('known');
function say(text, kind) { const el = $('err'); el.textContent = text || ''; el.className = kind || ''; }
function busy(on) { $('login').classList.toggle('busy', on); $('user').readOnly = $('pass').readOnly = on; }
function showBoxes(message) {          // name + password boxes over the game's panel
  busy(false); $('login').classList.remove('known'); $('login').style.display = 'block';
  say(message); $('user').value = ''; $('pass').value = '';
  $('user').focus({ preventScroll: true });
}
function showKnown(message) {          // logged in: a welcome line and a small "switch player" link under the game's own box
  busy(false); $('login').classList.add('known'); $('login').style.display = 'block'; say(message, 'ok');
}
function hideLogin() { $('login').style.display = 'none'; }
let loggingIn = false;
$('login').onsubmit = async e => {
  e.preventDefault();
  if (loggingIn || account) return;
  if (!$('user').value.trim()) { say('Type a name first.'); return $('user').focus(); }
  if (!$('pass').value) { say('Now pick a password.'); return $('pass').focus(); }
  loggingIn = true; busy(true); say('Checking with the server', 'wait');
  const [{ status, j }] = await Promise.all([api('/api/login', { username: $('user').value, password: $('pass').value }), new Promise(r => setTimeout(r, 400))]);
  loggingIn = false;
  if (status === 200) {
    account = j.username; emit(6, 0, 0, 0);
    if (window.posthog && posthog.capture) posthog.capture(j.created ? 'account_created' : 'logged_in');      // no name is sent
    showKnown(j.created ? 'Account created. Welcome, ' + account + '!' : 'Welcome back, ' + account + '!');
    typeName(); focusGame();
  } else { busy(false); say(j.message || 'Could not log in.'); $('pass').focus(); $('pass').select(); }
};
$('user').addEventListener('keydown', e => { if (e.key === 'Enter' && !$('pass').value) { e.preventDefault(); $('pass').focus(); } });
$('other').onclick = async () => { gameKeys = false; await api('/api/logout', {}); account = null; named = false; clearName(); showBoxes(); };
api('/api/session').then(({ j }) => { if (!account) account = j.username || null; if (atLogin && !named && account) onLoginScreen(); });

const tap = (x, y) => { emit(1, 0, x, y); emit(1, 1, x, y); emit(1, 2, x, y); };
const VK = { '.': 190, '-': 189, '_': 189, ',': 188, ';': 186, "'": 222, '/': 191 };
const vkOf = c => /[a-z]/.test(c) ? c.charCodeAt(0) - 32 : VK[c] || c.charCodeAt(0);
function sendChar(c) { const code = c.charCodeAt(0); if (code > 255) return; emit(2, 1, vkOf(c), code); emit(2, 0, vkOf(c), 0); }
function sendKey(vk, ch) { emit(2, 1, vk, ch || 0); emit(2, 0, vk, 0); }
// type the account name into the game's own name box and press Enter there, as a player would have
function typeName() {
  if (!account) return;
  named = true; gameKeys = false; $('login').classList.add('typing'); tap(168, 187);
  setTimeout(() => { for (let i = 0; i < 16; i++) sendKey(8, 8); for (const c of account) sendChar(c); }, 300);
  setTimeout(() => sendKey(13, 13), 700);
  setTimeout(() => { $('login').classList.remove('typing'); if (atLogin && account) say($('err').textContent.replace(/ Click .*$/, '') + ' Click Ready for Liftoff.', 'ok'); }, 1000);
}
function clearName() { tap(168, 187); setTimeout(() => { for (let i = 0; i < 16; i++) sendKey(8, 8); }, 300); }
function onLoginScreen() {
  if (account) { showKnown('Welcome back, ' + account + '!'); setTimeout(() => { if (atLogin && account && !named) typeName(); }, 1000); }
  else showBoxes();
}
function onTitle(text) {
  const was = atLogin; atLogin = / - Log in$/.test(text);
  if (!atLogin) { hideLogin(); gameKeys = !!account; return; }     // keys reach the game only past the log-in screen, logged in
  if (was) return;
  gameKeys = false;                                                // the boxes appear at once; nothing reaches the game's own name box
  if (named) { named = false; account = null; showBoxes(); api('/api/logout', {}); }   // the game's "Next User" button
  else onLoginScreen();
}

// ---- phones: an invisible text box brings up the on-screen keyboard; what is typed there goes to the game
const keys = $('keys'), coarse = matchMedia('(pointer: coarse)').matches;
function focusGame() { if (coarse) { keys.focus({ preventScroll: true }); } else canvas.focus(); }
let prevKeys = ' ', lastEnter = 0; keys.value = ' ';
function enterOnce() { const t = performance.now(); if (t - lastEnter > 80) { lastEnter = t; sendKey(13, 13); } }
keys.addEventListener('keydown', e => {
  if (!gameKeys) return;
  if (e.key === 'Enter') { enterOnce(); e.preventDefault(); }
  else if (e.key === 'Escape') { sendKey(27, 27); e.preventDefault(); }
  else if (/^Arrow/.test(e.key)) { sendKey(e.keyCode); e.preventDefault(); }
});
keys.addEventListener('beforeinput', e => { if (gameKeys && (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph')) { enterOnce(); e.preventDefault(); } });
keys.addEventListener('input', e => {
  if (!gameKeys) { keys.value = ' '; prevKeys = ' '; return; }
  const v = keys.value; let n = 0; while (n < v.length && n < prevKeys.length && v[n] === prevKeys[n]) n++;
  for (let i = prevKeys.length; i > n; i--) sendKey(8, 8);          // predictive keyboards rewrite the word: undo, then retype
  for (const c of v.slice(n)) sendChar(c);
  prevKeys = v;
  if (!e.isComposing && (v.length === 0 || v.length > 24)) { keys.value = ' '; prevKeys = ' '; }
});
keys.addEventListener('compositionend', () => { keys.value = ' '; prevKeys = ' '; });
canvas.addEventListener('touchend', () => { if (coarse) keys.focus({ preventScroll: true }); });
Promise.all([dbReady, started]).then(() => {
  if (!db) return worker.postMessage({ type: 'start', ring: ring.buffer, saved: [] });
  const saved = [], cur = db.transaction('files').objectStore('files').openCursor();
  cur.onsuccess = () => { const c = cur.result; if (c) { saved.push({ path: c.key, data: c.value }); c.continue(); } else worker.postMessage({ type: 'start', ring: ring.buffer, saved }); };
  cur.onerror = () => worker.postMessage({ type: 'start', ring: ring.buffer, saved: [] });
});

// ---- input
const pos = e => { const r = canvas.getBoundingClientRect(); return [Math.floor((e.clientX - r.left) * W / r.width), Math.floor((e.clientY - r.top) * H / r.height)]; };
canvas.addEventListener('mousemove', e => { const [x, y] = pos(e); emit(1, 0, x, y); });
canvas.addEventListener('mousedown', e => { focusGame(); closeMenu(); const [x, y] = pos(e); emit(1, e.button === 2 ? 3 : 1, x, y); e.preventDefault(); });
addEventListener('mouseup', e => { const [x, y] = pos(e); emit(1, e.button === 2 ? 4 : 2, x, y); });
canvas.addEventListener('dblclick', e => { const [x, y] = pos(e); emit(1, 5, x, y); });
canvas.addEventListener('contextmenu', e => e.preventDefault());
const SPECIAL = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27 };
canvas.addEventListener('keydown', e => {
  if (!gameKeys) { e.preventDefault(); if (loginShown()) $('user').focus(); return; }     // nothing is typed into the game before logging in
  let ch = 0;
  if (!e.ctrlKey && !e.altKey && !e.metaKey) { if (e.key.length === 1) ch = e.key.charCodeAt(0); else ch = SPECIAL[e.key] || 0; if (ch > 255) ch = 0; }
  emit(2, 1, e.keyCode, ch);
  if (!(e.ctrlKey && (e.key === 'r' || e.key === 'R')) && e.key !== 'F5' && e.key !== 'F11' && e.key !== 'F12') e.preventDefault();
});
canvas.addEventListener('keyup', e => { if (gameKeys) emit(2, 0, e.keyCode, 0); e.preventDefault(); });

// ---- menu bar (the game's own menu resource, kept in sync by the worker)
let menu = [], openIndex = -1;
function closeMenu() { if (openIndex >= 0) { openIndex = -1; renderMenu(menu); } }
function renderMenu(m) {
  menu = m; menubar.textContent = '';
  const label = t => t.replace(/&(.)/g, '$1').split('\t');
  m.forEach((top, i) => {
    const el = document.createElement('div'); el.className = 'top' + (i === openIndex ? ' open' : ''); el.textContent = label(top.text)[0];
    el.onmousedown = ev => { ev.preventDefault(); if (openIndex === i) { closeMenu(); return; } openIndex = i; if (top.sub) emit(4, i, 0, 0); else { emit(3, top.id, 0, 0); openIndex = -1; } renderMenu(menu); };
    el.onmouseenter = () => { if (openIndex >= 0 && openIndex !== i && top.sub) { openIndex = i; emit(4, i, 0, 0); renderMenu(menu); } };
    menubar.appendChild(el);
    if (i === openIndex && top.sub) {
      const pop = document.createElement('div'); pop.className = 'popup'; pop.style.left = el.offsetLeft + 'px';
      for (const it of top.sub) {
        if (it.separator) { const s = document.createElement('div'); s.className = 'sep'; pop.appendChild(s); continue; }
        const d = document.createElement('div'); d.className = 'item' + (it.grayed ? ' grayed' : '') + (it.checked ? ' checked' : '');
        const parts = label(it.text); d.textContent = parts[0] + (parts[1] ? '    ' + parts[1] : '') + (it.sub ? '  \u25B8' : '');
        d.onmousedown = ev => { ev.preventDefault(); if (it.sub) return; openIndex = -1; renderMenu(menu); emit(3, it.id, 0, 0); focusGame(); };
        pop.appendChild(d);
      }
      menubar.appendChild(pop);
    }
  });
}
addEventListener('mousedown', e => { if (!menubar.contains(e.target)) closeMenu(); });

// ---- message boxes (the worker is blocked until reply() is called)
const modal = document.getElementById('modal');
function showBox(d) {
  document.getElementById('boxTitle').textContent = d.caption; document.getElementById('boxText').textContent = d.text;
  const kinds = { 0: [['OK', 1]], 1: [['OK', 1], ['Cancel', 2]], 2: [['Abort', 3], ['Retry', 4], ['Ignore', 5]], 3: [['Yes', 6], ['No', 7], ['Cancel', 2]], 4: [['Yes', 6], ['No', 7]], 5: [['Retry', 4], ['Cancel', 2]] };
  const bb = document.getElementById('boxButtons'); bb.textContent = '';
  for (const [text, id] of kinds[d.kind & 15] || kinds[0]) { const b = document.createElement('button'); b.textContent = text; b.onclick = () => { modal.style.display = 'none'; reply(id); focusGame(); }; bb.appendChild(b); }
  modal.style.display = 'flex'; bb.firstChild.focus();
}

// ---- sound: the game's waveOut devices, played through Web Audio
let actx = null, masterVol = 1; const adevs = new Map();
// mute button (top right). Remembered per browser; "?mute=1" in the address starts muted (used for automated tests)
let muted = new URLSearchParams(location.search).get('mute') === '1' || localStorage.getItem('tff-muted') === '1', master = null;
let volume = Math.min(100, Math.max(1, parseInt(localStorage.getItem('tff-vol') ?? '100', 10) || 100));   // 1..100, remembered
// picture smoothing, left of the mute button: each click steps Off -> Soft -> Edges -> Edges+; off until chosen, and remembered
{
  const b = document.getElementById('hd-btn');
  const NAMES = { off: ['', 'Original pixels'], soft: ['S', 'Soft: smooth and sharpened'], edges: ['E', 'Edges: diagonals redrawn'], 'edges+': ['E+', 'Edges+: all slopes and curves redrawn'] };
  if (HD.init(canvas)) {
    const show = () => { b.setAttribute('aria-pressed', HD.on); b.dataset.mode = NAMES[HD.mode][0]; b.title = 'Picture: ' + NAMES[HD.mode][1] + ' (click for the next look)'; };
    const saved = localStorage.getItem('tff-hd'); HD.set(saved === '1' ? 'edges+' : saved || 'off'); show(); b.hidden = false;
    b.onclick = e => { e.stopPropagation(); localStorage.setItem('tff-hd', HD.next()); show(); focusGame(); };
  }
}
function showMute() { const b = document.getElementById('mute'); b.textContent = muted ? '\u{1F507}' : '\u{1F50A}'; b.title = muted ? 'Sound is off (click to turn on)' : 'Sound is on (click to mute)'; b.setAttribute('aria-pressed', muted); if (master) master.gain.value = muted ? 0 : (volume / 100) ** 2;
  const s = document.getElementById('vol'); s.value = muted ? 0 : volume; document.getElementById('vol-num').textContent = (muted ? 0 : volume) + '%'; }
// first click on the speaker opens a volume slider under it; clicking the speaker again while it is open mutes / unmutes.
// The slider at 0 counts as muted. Anything clicked elsewhere closes it and hands the keyboard back to the game.
{
  const b = document.getElementById('mute'), pop = document.getElementById('vol-pop'), s = document.getElementById('vol');
  const back = () => { if (document.getElementById('start').style.display === 'none') focusGame(); };
  const save = () => { localStorage.setItem('tff-muted', muted ? '1' : '0'); localStorage.setItem('tff-vol', volume); showMute(); };
  b.onclick = e => { e.stopPropagation(); if (pop.hidden) pop.hidden = false; else { muted = !muted; if (!muted && volume < 5) volume = 100; save(); } back(); };
  s.oninput = () => { const v = +s.value; muted = v === 0; if (v > 0) volume = v; save(); };
  s.onchange = back;
  for (const ev of ['pointerdown', 'keydown', 'touchend', 'click']) pop.addEventListener(ev, e => e.stopPropagation());
  addEventListener('pointerdown', e => { if (!pop.hidden && e.target !== b && !pop.contains(e.target)) { pop.hidden = true; back(); } }, true);
}
showMute();
function initAudio() { try {
  // iPhone: count as media playback, so the ring/silent switch on the side does not silence the game
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { }
  actx = new (window.AudioContext || window.webkitAudioContext)(); master = actx.createGain(); master.connect(actx.destination); showMute(); } catch (e) { console.log('no audio', e); } }
function schedule(d, item, offset) {
  const src = actx.createBufferSource(); src.buffer = item.buffer; src.connect(d.gain);
  const at = Math.max(actx.currentTime + 0.03, d.next); src.start(at, offset || 0);
  item.src = src; item.at = at - (offset || 0); d.next = item.at + item.buffer.duration;
  src.onended = () => { const i = d.items.indexOf(item); if (i >= 0 && item.src === src) d.items.splice(i, 1); };
}
function stopAll(d) { for (const it of d.items) { const s = it.src; it.src = null; try { s.stop(); } catch (e) { } } }
function audioMsg(m) {
  if (!actx) return;
  if (m.op === 'open') { const gain = actx.createGain(); gain.gain.value = masterVol; gain.connect(master); adevs.set(m.dev, { rate: m.rate, channels: m.channels, bits: m.bits, gain, next: 0, items: [], pausedAt: -1 }); return; }
  if (m.op === 'volume' && !m.dev) { masterVol = (m.left + m.right) / 2; for (const d of adevs.values()) d.gain.gain.value = (m.left + m.right) / 2; return; }
  const d = adevs.get(m.dev); if (!d) return;
  if (m.op === 'write') {
    const bps = d.bits >> 3, frames = Math.floor(m.data.length / (bps * d.channels)); if (!frames) return;
    const v = new DataView(m.data.buffer, m.data.byteOffset, m.data.byteLength);
    let buffer, up = 1;                           // some phone browsers refuse slow sample rates: repeat each sample to double or quadruple the rate
    for (; ; up *= 2) { try { buffer = actx.createBuffer(d.channels, frames * m.loops * up, d.rate * up); break; } catch (e) { if (up >= 4) return; } }
    for (let c = 0; c < d.channels; c++) { const out = buffer.getChannelData(c); for (let l = 0; l < m.loops; l++) for (let i = 0; i < frames; i++) { const o = (i * d.channels + c) * bps, s = bps === 1 ? (m.data[o] - 128) / 128 : v.getInt16(o, true) / 32768; for (let u = 0; u < up; u++) out[(l * frames + i) * up + u] = s; } }
    if (actx.state !== 'running') return;        // not allowed to play yet: skip, so nothing piles up and bursts out later
    const item = { buffer, src: null, at: -1 };   // at < 0: written while paused, never scheduled
    if (d.pausedAt < 0 && d.items.length > 8) d.items = d.items.filter(it => it.at < 0 || it.at + it.buffer.duration > actx.currentTime);   // forget what has finished playing
    d.items.push(item);
    if (d.pausedAt < 0) schedule(d, item, 0);
  } else if (m.op === 'reset') { stopAll(d); d.items = []; d.next = 0; d.pausedAt = -1; }
  else if (m.op === 'pause') { if (d.pausedAt < 0) { d.pausedAt = actx.currentTime; stopAll(d); } }
  else if (m.op === 'resume') {
    if (d.pausedAt >= 0) { const t = d.pausedAt; d.pausedAt = -1; d.next = 0; const items = d.items.filter(it => it.at < 0 || it.at + it.buffer.duration > t); d.items = items; for (const it of items) schedule(d, it, it.at >= 0 && it.at < t ? t - it.at : 0); }
  } else if (m.op === 'volume') d.gain.gain.value = (m.left + m.right) / 2;
  else if (m.op === 'close') { stopAll(d); d.gain.disconnect(); adevs.delete(m.dev); }
}
