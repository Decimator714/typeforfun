// Development harness: runs the translated game under Node to exercise the Windows layer.
const fs = require('fs'), path = require('path');
const GAME = path.resolve(__dirname, '../native/tff');
const { createRuntime } = require('./rt/core.js');
const rt = createRuntime({ traceAudio: process.argv.includes('--audio'), traceApi: process.argv.includes('--trace'), autoStub: process.argv.includes('--stub'), nargs: require('./rt/nargs.js'), onStdout: s => process.stdout.write(s) });
// virtual clock: waiting advances time instantly so runs are fast and repeatable
let clock = 1000; rt.ticks = () => { clock += 0.02; if (clock > LIMIT) throw new Stop('time limit'); return Math.floor(clock); };   // creeps forward so busy-waits on the tick counter end
const LIMIT = +(process.argv.find(a => a.startsWith('--ms=')) || '--ms=5000').slice(5);
class Stop extends Error {}
const script = [];   // [timeMs, event]
for (const a of process.argv) { let mm; if ((mm = /^--key=(\d+)@(\d+)$/.exec(a))) { script.push([+mm[2], { type: 'key', down: true, vk: +mm[1], ch: +mm[1] }], [+mm[2] + 50, { type: 'key', down: false, vk: +mm[1] }]); } if ((mm = /^--click=(\d+),(\d+)@(\d+)$/.exec(a))) { script.push([+mm[3], { type: 'mouse', kind: 'move', x: +mm[1], y: +mm[2] }], [+mm[3] + 10, { type: 'mouse', kind: 'down', button: 0, x: +mm[1], y: +mm[2] }], [+mm[3] + 60, { type: 'mouse', kind: 'up', button: 0, x: +mm[1], y: +mm[2] }]); } }
script.sort((a, b) => a[0] - b[0]);
rt.host = {
  pollEvents() { const out = []; while (script.length && script[0][0] <= clock) out.push(script.shift()[1]); return out; },
  wait(ms) { clock += Math.max(1, ms); if (clock > LIMIT) throw new Stop('time limit'); },
  yield() { clock += 1; if (clock > LIMIT) throw new Stop('time limit'); },
  setTitle(t) { console.log('title:', t); }, setMenu(m) { rt.host.menu = m; },
};
require('./rt/kernel32.js')(rt);
for (const f of ['gdi32', 'user32', 'misc', 'winmm']) { const p = path.join(__dirname, 'rt', f + '.js'); if (fs.existsSync(p)) require(p)(rt); }
(function walk(dir, guest) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name), g = guest + '\\' + e.name;
    if (e.isDirectory()) walk(p, g); else rt.vfsAdd(g, () => new Uint8Array(fs.readFileSync(p)));
  }
})(GAME, 'C:\\TFF');
const P = 'C:\\TFF\\';
const ini = `[SUNPATHS]\r\nINDEP=1\r\nINSTPATH=${P}\r\nGAMEFILES=${P}GAMEFLS\\\r\nINSTALLED=1\r\nDLLPATH=${P}RES\\DLL32\\\r\nFASTDLLPATH=${P}RES\\FDLL32\\\r\nXWVPATH=${P}RES\\XWV\\\r\n`;
for (const n of ['TFF.INI', 'TFF32.INI']) { rt.vfsAdd('C:\\WINDOWS\\' + n, rt.fromLatin1(ini)); rt.vfsAdd(P + n, rt.fromLatin1(ini)); }
rt.vfsAdd('C:\\WINDOWS\\SYSTEM32\\WING32.DLL', new Uint8Array(16));
rt.exe = rt.mapImage(new Uint8Array(fs.readFileSync(path.join(GAME, 'TFF32.EXE'))), 'C:\\TFF\\TFF32.EXE', true);
rt.bindImports(rt.exe);
const FT = process.argv.includes('--ftrace'); const ftrace = []; rt.trace = a => { ftrace.push(a); if (ftrace.length > 2000000) ftrace.splice(0, 1000000); };
const code = require(FT ? './build/tff32.trace.js' : './build/tff32.code.js')(rt);
rt.code = code;
rt.initCpu();
try { rt.call(code.entry); console.log('entry returned', rt.R[0]); }
catch (e) {
  if (e instanceof rt.ExitProcess) console.log('ExitProcess', e.code);
  else if (e instanceof Stop) console.log('stopped at virtual time', clock, 'ms');
  else {
    console.log('STOPPED:', e.message);
    console.log('regs:', ['eax','ecx','edx','ebx','esp','ebp','esi','edi'].map((n, i) => n + '=' + (rt.R[i] >>> 0).toString(16)).join(' '));
    console.log('last APIs:', rt.apiLog.slice(-12).join('\n  '));
    const frames = (e.stack || '').split('\n').filter(l => /f_[0-9A-F]+/.test(l)).slice(0, 14).map(l => /f_([0-9A-F]+)/.exec(l)[1]);
    console.log('guest stack:', frames.join(' < '));
  }
}
if (rt.unimplemented.size) console.log('unimplemented:', [...rt.unimplemented].map(([k, n]) => k.split('!')[1] + (n > 1 ? 'x' + n : '')).join(' '));
if (rt.mismatches) console.log('RET MISMATCHES:\n ' + rt.mismatches.join('\n '));
if (FT) fs.writeFileSync(path.join(__dirname, 'build/ftrace.txt'), ftrace.map(a => a.toString(16)).join('\n'));
// dump the emulated screen as a PNG
(function () {
  const G = rt.gdi; if (!G) return; const zlib = require('zlib'), W = G.W, H = G.H, raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = rt.m8[G.screen.base + y * W + x], o = y * (W * 4 + 1) + 1 + 4 * x, c = G.sysPal[i]; raw[o] = c & 255; raw[o + 1] = (c >> 8) & 255; raw[o + 2] = (c >> 16) & 255; raw[o + 3] = 255; }
  const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  const out = process.argv.find(a => a.startsWith('--png=')); const file = out ? out.slice(6) : path.join(__dirname, 'build/screen.png');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  console.log('windows:', [...rt.user.wins.values()].map(w => w.cls.name + (w.visible ? '' : '(hidden)') + ' ' + w.w + 'x' + w.hh + (w.text ? ' "' + w.text + '"' : '')).join(' | '));
})();
