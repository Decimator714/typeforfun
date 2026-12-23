// Development harness: runs the translated game under Node to exercise the Windows layer.
const fs = require('fs'), path = require('path');
const GAME = path.resolve(__dirname, '../native/tff');
const RT = process.env.TFF_RT || path.join(__dirname, 'rt'); const NOSND = !!process.env.TFF_NOSND;
const { createRuntime } = require(path.join(RT, 'core.js'));
const rt = createRuntime({ traceApi: process.argv.includes('--trace'), autoStub: process.argv.includes('--stub'), nargs: require(path.join(RT, 'nargs.js')), onStdout: s => process.stdout.write(s) });
// virtual clock: waiting advances time instantly so runs are fast and repeatable
let clock = 1000; rt.ticks = () => clock;
const LIMIT = +(process.argv.find(a => a.startsWith('--ms=')) || '--ms=5000').slice(5);
class Stop extends Error {}
const script = [];   // [timeMs, event]
for (const a of process.argv) { let mm; if ((mm = /^--key=(\d+)@(\d+)$/.exec(a))) { script.push([+mm[2], { type: 'key', down: true, vk: +mm[1], ch: +mm[1] }], [+mm[2] + 50, { type: 'key', down: false, vk: +mm[1] }]); } if ((mm = /^--click=(\d+),(\d+)@(\d+)$/.exec(a))) { script.push([+mm[3], { type: 'mouse', kind: 'move', x: +mm[1], y: +mm[2] }], [+mm[3] + 10, { type: 'mouse', kind: 'down', button: 0, x: +mm[1], y: +mm[2] }], [+mm[3] + 60, { type: 'mouse', kind: 'up', button: 0, x: +mm[1], y: +mm[2] }]); } }
for (const a of process.argv) { let mm; if ((mm = /^--type=(.*)@(\d+)$/.exec(a))) { let t = +mm[2]; for (const c of mm[1]) { const ch = c.charCodeAt(0), vk = c.toUpperCase().charCodeAt(0); script.push([t, { type: 'key', down: true, vk, ch }], [t + 40, { type: 'key', down: false, vk }]); t += 120; } } }
script.sort((a, b) => a[0] - b[0]);
rt.host = {
  pollEvents() { const out = []; while (script.length && script[0][0] <= clock) out.push(script.shift()[1]); return out; },
  wait(ms) { if (curWord && clock > curAt + 50) flushWord(); clock += Math.max(1, ms); if (clock > LIMIT) throw new Stop('time limit'); },
  yield() { if (curWord && clock > curAt + 50) flushWord(); clock += 1; if (clock > LIMIT) throw new Stop('time limit'); },
  setTitle(t) { console.log('title:', t); }, setMenu(m) { rt.host.menu = m; },
};

// ---- score research additions (run-scores.js) ----
// auto-player: words to type are drawn one letter at a time with TextOutA at y=0, x=1+10*i
const AUTOTYPE = +(process.argv.find(a => a.startsWith('--autotype=')) || '--autotype=0').slice(11); let typedWords = 0, curWord = '', curAt = -1, okDone = 0;
const OKS = +(process.argv.find(a => a.startsWith('--oks=')) || '--oks=1').slice(6);
const pushKeys = (text, t) => { for (const c of text) { const ch = c.charCodeAt(0), vk = c.toUpperCase().charCodeAt(0); script.push([t, { type: 'key', down: true, vk, ch }], [t + 40, { type: 'key', down: false, vk }]); t += 110; } script.sort((a, b) => a[0] - b[0]); };
const pushClick = (x, y, t) => { script.push([t, { type: 'mouse', kind: 'move', x, y }], [t + 10, { type: 'mouse', kind: 'down', button: 0, x, y }], [t + 60, { type: 'mouse', kind: 'up', button: 0, x, y }]); script.sort((a, b) => a[0] - b[0]); };
const flushWord = () => { if (curWord && typedWords < AUTOTYPE) { typedWords++; flog('AUTOTYPE "' + curWord + '"'); pushKeys(curWord + (process.argv.includes('--space') ? ' ' : ''), clock + 600); } curWord = ''; };
const onText = (x, y, str) => { if (!AUTOTYPE) return; if (y === 0 && str.length === 1 && str !== '|') { if (x === 1) { flushWord(); curWord = str; curAt = clock; } else if (x === 1 + 10 * curWord.length) curWord += str; } };
const onDraw = str => { if (/Your score is/.test(str) && okDone < OKS * 2) { okDone++; if (okDone % 2 === 1) { flog('SCORE DIALOG: ' + JSON.stringify(str)); pushClick(442, 128, clock + 4000); } } };

const OUTDIR = (process.argv.find(a => a.startsWith('--out=')) || '--out=').slice(6);
const FLOG = [];
const flog = s => { const l = '[' + String(clock).padStart(6) + '] ' + s; FLOG.push(l); if (process.argv.includes('--flog')) console.log(l); };
{
  const orig = rt.registerApis;
  const names = { KERNEL32: ['CreateFileA','OpenFile','DeleteFileA','MoveFileA','FindFirstFileA','GetFileAttributesA','LockFile','UnlockFile','GetPrivateProfileStringA','GetPrivateProfileIntA','WritePrivateProfileStringA','CloseHandle','_lclose','ReadFile','WriteFile','_lread','_lwrite','_hread','_hwrite','SetFilePointer','_llseek','GetTempFileNameA','SetEndOfFile','GetProfileStringA','GetProfileIntA','WriteProfileStringA'], ADVAPI32: null };
  for (const a of process.argv) { const mm = /^--apis=(\w+):(.*)$/.exec(a); if (mm) names[mm[1]] = (names[mm[1]] || []).concat(mm[2].split(',')); }
  const S = p => (p >>> 0) < 0x10000 ? '#' + p : JSON.stringify(rt.str(p, 300));
  const hname = new Map();
  rt.registerApis = table => {
    for (const dll in table) {
      const want = names[dll.toUpperCase()]; if (want === undefined) continue;
      for (const n of Object.keys(table[dll])) {
        if (want && !want.includes(n)) continue;
        const [na, fn] = table[dll][n];
        table[dll][n] = [na, (...a) => {
          const r = fn(...a); let d;
          const ca = () => (rt.u32(rt.R[4]) >>> 0).toString(16);
          switch (n) {
            case 'CreateFileA': d = S(a[0]) + ' access=' + (a[1] >>> 0).toString(16) + ' share=' + a[2] + ' disp=' + a[4] + ' flags=' + (a[5]>>>0).toString(16); if (r !== -1) hname.set(r, rt.str(a[0])); break;
            case 'OpenFile': d = S(a[0]) + ' style=' + (a[2] >>> 0).toString(16); if (r !== -1) hname.set(r, rt.str(a[0])); break;
            case 'DeleteFileA': case 'FindFirstFileA': case 'GetFileAttributesA': d = S(a[0]); break;
            case 'MoveFileA': d = S(a[0]) + ' -> ' + S(a[1]); break;
            case 'LockFile': case 'UnlockFile': d = 'h=' + a[0] + '(' + hname.get(a[0]) + ') off=' + a[1] + ' len=' + a[3]; break;
            case 'GetPrivateProfileStringA': d = [a[0] ? S(a[0]) : null, a[1] ? S(a[1]) : null, a[2] ? S(a[2]) : null, S(a[5])].join(',') + ' => ' + JSON.stringify(rt.str(a[3], 200)); break;
            case 'GetPrivateProfileIntA': d = [S(a[0]), S(a[1]), a[2], S(a[3])].join(','); break;
            case 'WritePrivateProfileStringA': d = [a[0] ? S(a[0]) : null, a[1] ? S(a[1]) : null, a[2] ? S(a[2]) : null, S(a[3])].join(','); break;
            case 'CloseHandle': case '_lclose': if (!hname.has(a[0])) return r; d = 'h=' + a[0] + '(' + hname.get(a[0]) + ')'; hname.delete(a[0]); break;
            case 'ReadFile': case '_lread': case '_hread': case 'WriteFile': case '_lwrite': case '_hwrite': if (!hname.has(a[0]) || !process.argv.includes('--rw')) return r; d = 'h=' + a[0] + '(' + hname.get(a[0]) + ') n=' + a[2]; break;
            case 'SetFilePointer': case '_llseek': if (!hname.has(a[0]) || !process.argv.includes('--rw')) return r; d = 'h=' + a[0] + ' off=' + a[1]; break;
            case 'DrawTextA': onDraw(rt.str(a[1], 300)); d = S(a[1]) + ' fmt=' + a[4].toString(16) + ' rect=' + [0,4,8,12].map(o => rt.i32(a[3] + o)).join(','); break;
            case 'TextOutA': onText(a[1], a[2], rt.str(a[3], a[4])); if (rt.str(a[3], a[4]) === '|' || a[2] === 0) return r; d = a[1] + ',' + a[2] + ' ' + JSON.stringify(rt.str(a[3], a[4])); break;
            default: d = a.map(x => (x >>> 0).toString(16)).join(',');
          }
          flog(n + ' ' + d + ' -> ' + (r === undefined ? '' : (typeof r === 'number' ? (r | 0) : r)) + '  @' + ca());
          return r;
        }];
      }
    }
    if (table.USER32 && table.USER32.PeekMessageA && !process.argv.includes('--noidle')) { const [na, fn] = table.USER32.PeekMessageA; let c = 0; table.USER32.PeekMessageA = [na, (p, h, lo, hi, fl) => { if (!(fl & 1) && (++c % 5) === 0) return 0; return fn(p, h, lo, hi, fl); }]; }
    orig(table);
  };
}
require(path.join(RT, 'kernel32.js'))(rt);
for (const f of ['gdi32', 'user32', 'misc', 'winmm']) { if (NOSND && f === 'winmm') continue; const p = path.join(RT, f + '.js'); if (fs.existsSync(p)) require(p)(rt); }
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
// --ini=KEY=VALUE adds/overrides a [SUNPATHS] key; --add=<guest path>=<host file> preloads a file; --rm=<guest path>
{ let ini2 = ini; for (const a of process.argv) { let mm; if ((mm = /^--ini=([^=]+)=(.*)$/.exec(a))) { const re = new RegExp('^' + mm[1] + '=.*\\r\\n', 'm'); ini2 = re.test(ini2) ? ini2.replace(re, mm[1] + '=' + mm[2] + '\r\n') : ini2 + mm[1] + '=' + mm[2] + '\r\n'; } }
  if (ini2 !== ini) for (const n of ['TFF.INI', 'TFF32.INI']) { rt.vfsAdd('C:\\WINDOWS\\' + n, rt.fromLatin1(ini2)); rt.vfsAdd(P + n, rt.fromLatin1(ini2)); }
  for (const a of process.argv) { let mm; if ((mm = /^--add=([^=]+)=(.*)$/.exec(a))) rt.vfsAdd(mm[1], new Uint8Array(fs.readFileSync(mm[2]))); if ((mm = /^--rm=(.*)$/.exec(a))) rt.vfs.delete(mm[1].toUpperCase()); } }
rt.onFileChange = (n, d) => flog('onFileChange ' + n + ' ' + (d ? d.length + ' bytes' : 'DELETED'));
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
if (OUTDIR) { fs.mkdirSync(OUTDIR, { recursive: true }); fs.writeFileSync(path.join(OUTDIR, 'files.log'), FLOG.join('\n'));
  for (const k of rt.vfsDirty) { const e = rt.vfs.get(k); if (e && e.data) fs.writeFileSync(path.join(OUTDIR, k.replace(/[:\\]/g, '_')), e.data); }
  console.log('dirty files:', [...rt.vfsDirty].map(k => k + (rt.vfs.get(k) ? ' (' + rt.vfs.get(k).data.length + ')' : ' (deleted)')).join(', ')); }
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
