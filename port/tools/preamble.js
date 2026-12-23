// Shared state and helpers for translated code. Included verbatim at the top of the generated file.
const R = rt.R, R16 = rt.R16, R8 = rt.R8, m = rt.dv, M8 = rt.m8, F = rt.F, TEB = rt.TEB;
let cf = false, zf = false, sf = false, of = false, pf = false, df = false;
const ST = new Float64Array(8); let ftop = 0, fsw = 0, fcw = 0x27f;
const PT = new Array(256); for (let i = 0; i < 256; i++) { let b = i, n = 0; while (b) { n ^= b & 1; b >>= 1; } PT[i] = n === 0; }
function CALLP(a) { a >>>= 0; const f = F.get(a); if (f === undefined) return rt.nofunc(a); return f(); }
function TRAP(a) { throw new Error('trap at ' + a.toString(16)); }
function UD(a, t) { throw new Error('untranslated instruction at ' + a.toString(16) + ': ' + t); }
function GETFL() { return (cf ? 1 : 0) | 2 | (pf ? 4 : 0) | (zf ? 64 : 0) | (sf ? 128 : 0) | 0x200 | (df ? 0x400 : 0) | (of ? 0x800 : 0); }
function SETFL(x) { cf = (x & 1) !== 0; pf = (x & 4) !== 0; zf = (x & 64) !== 0; sf = (x & 128) !== 0; df = (x & 0x400) !== 0; of = (x & 0x800) !== 0; }

// ---- multiply / divide
function MUL(s, v) {
  if (s === 4) { const p = BigInt(R[0] >>> 0) * BigInt(v >>> 0); R[0] = Number(p & 0xffffffffn); R[2] = Number(p >> 32n); cf = of = R[2] !== 0; }
  else if (s === 2) { const p = R16[0] * v; R16[0] = p; R16[4] = p >>> 16; cf = of = (p >>> 16) !== 0; }
  else { const p = R8[0] * v; R16[0] = p; cf = of = (p >> 8) !== 0; }
}
function IMUL1(s, v) {
  if (s === 4) { const p = BigInt(R[0]) * BigInt(v); R[0] = Number(BigInt.asIntN(32, p)); R[2] = Number(BigInt.asIntN(32, p >> 32n)); cf = of = BigInt(R[0]) !== p; }
  else if (s === 2) { const p = ((R16[0] << 16) >> 16) * ((v << 16) >> 16); R16[0] = p; R16[4] = p >> 16; cf = of = ((p << 16) >> 16) !== p; }
  else { const p = ((R8[0] << 24) >> 24) * ((v << 24) >> 24); R16[0] = p; cf = of = ((p << 24) >> 24) !== p; }
}
function DIV(s, v) {
  if (s === 4) {
    v >>>= 0; if (v === 0) throw new Error('divide by zero');
    if (R[2] === 0) { const a = R[0] >>> 0; R[0] = Math.floor(a / v); R[2] = a % v; }
    else { const a = (BigInt(R[2] >>> 0) << 32n) | BigInt(R[0] >>> 0), d = BigInt(v); R[0] = Number((a / d) & 0xffffffffn); R[2] = Number(a % d); }
  } else if (s === 2) { if (v === 0) throw new Error('divide by zero'); const a = (R16[4] * 65536 + R16[0]); R16[0] = Math.floor(a / v); R16[4] = a % v; }
  else { if (v === 0) throw new Error('divide by zero'); const a = R16[0]; R8[0] = Math.floor(a / v); R8[1] = a % v; }
}
function IDIV(s, v) {
  if (v === 0) throw new Error('divide by zero');
  if (s === 4) {
    if (R[2] === (R[0] >> 31)) { const a = R[0]; R[0] = Math.trunc(a / v); R[2] = a % v; }
    else { const a = (BigInt(R[2]) << 32n) | BigInt(R[0] >>> 0), d = BigInt(v); R[0] = Number(BigInt.asIntN(32, a / d)); R[2] = Number(BigInt.asIntN(32, a % d)); }
  } else if (s === 2) { v = (v << 16) >> 16; const a = (R16[4] << 16) | R16[0]; R16[0] = Math.trunc(a / v); R16[4] = a % v; }
  else { v = (v << 24) >> 24; const a = (R16[0] << 16) >> 16; R8[0] = Math.trunc(a / v); R8[1] = a % v; }
}

// ---- rotates and double shifts (value in, value out; a is the canonical operand value)
function ROL(a, c, n) { c &= 31; if (c === 0) return a; c %= n; const u = n === 32 ? a >>> 0 : a; let r = n === 32 ? ((u << c) | (u >>> (32 - c))) : ((u << c) | (u >>> (n - c))) & ((1 << n) - 1); if (c === 0) r = a; cf = (r & 1) !== 0; of = (((r >>> (n - 1)) & 1) !== 0) !== cf; return r; }
function ROR(a, c, n) { c &= 31; if (c === 0) return a; c %= n; const u = n === 32 ? a >>> 0 : a; let r = n === 32 ? ((u >>> c) | (u << (32 - c))) : ((u >>> c) | (u << (n - c))) & ((1 << n) - 1); if (c === 0) r = a; cf = ((r >>> (n - 1)) & 1) !== 0; of = (((r >>> (n - 1)) ^ (r >>> (n - 2))) & 1) !== 0; return r; }
function RCL(a, c, n) { c = (c & 31) % (n + 1); let u = BigInt.asUintN(n, BigInt(a)), k = cf ? 1n : 0n; for (let i = 0; i < c; i++) { const t = (u >> BigInt(n - 1)) & 1n; u = BigInt.asUintN(n, (u << 1n) | k); k = t; } cf = k === 1n; const r = Number(u); of = (((r >>> (n - 1)) & 1) !== 0) !== cf; return n === 32 ? r | 0 : r; }
function RCR(a, c, n) { c = (c & 31) % (n + 1); let u = BigInt.asUintN(n, BigInt(a)), k = cf ? 1n : 0n; for (let i = 0; i < c; i++) { const t = u & 1n; u = (u >> 1n) | (k << BigInt(n - 1)); k = t; } cf = k === 1n; const r = Number(u); return n === 32 ? r | 0 : r; }
function SHLD(a, b, c) { c &= 31; if (c === 0) return a; const r = (a << c) | (b >>> (32 - c)); cf = ((a >>> (32 - c)) & 1) !== 0; zf = r === 0; sf = r < 0; pf = PT[r & 255]; of = ((a ^ r) < 0); return r; }
function SHRD(a, b, c) { c &= 31; if (c === 0) return a; const r = (a >>> c) | (b << (32 - c)); cf = ((a >>> (c - 1)) & 1) !== 0; zf = r === 0; sf = r < 0; pf = PT[r & 255]; of = ((a ^ r) < 0); return r; }

// ---- string instructions (s = element size, rep: 0 none, 1 rep/repe, 2 repne)
function RDS(a, s) { return s === 1 ? M8[a] : s === 2 ? m.getUint16(a, true) : m.getInt32(a, true); }
function MOVS(s, rep) {
  let n = rep ? R[1] >>> 0 : 1; if (n === 0) return;
  const src = R[6] >>> 0, dst = R[7] >>> 0, len = n * s;
  if (!df) {
    if (dst <= src || dst >= src + len) M8.copyWithin(dst, src, src + len);
    else for (let i = 0; i < len; i++) M8[dst + i] = M8[src + i];
    R[6] = src + len; R[7] = dst + len;
  } else {
    for (let k = 0; k < n; k++) for (let i = 0; i < s; i++) M8[dst - k * s + i] = M8[src - k * s + i];
    R[6] = src - len; R[7] = dst - len;
  }
  if (rep) R[1] = 0;
}
function STOS(s, rep) {
  let n = rep ? R[1] >>> 0 : 1; if (n === 0) return;
  let dst = R[7] >>> 0; const d = df ? -s : s;
  if (s === 1 && !df) { M8.fill(R8[0], dst, dst + n); dst += n; }
  else for (let k = 0; k < n; k++, dst += d) { if (s === 1) M8[dst] = R8[0]; else if (s === 2) m.setUint16(dst, R16[0], true); else m.setInt32(dst, R[0], true); }
  R[7] = dst; if (rep) R[1] = 0;
}
function LODS(s, rep) {
  let n = rep ? R[1] >>> 0 : 1; const d = df ? -s : s;
  for (let k = 0; k < n; k++) { const a = R[6] >>> 0; if (s === 1) R8[0] = M8[a]; else if (s === 2) R16[0] = m.getUint16(a, true); else R[0] = m.getInt32(a, true); R[6] += d; }
  if (rep) R[1] = 0;
}
function CMPF(a, b, s) {
  const sh = 32 - 8 * s, x = (a << sh) >> sh, y = (b << sh) >> sh, r = ((x - y) << sh) >> sh;
  cf = (s === 4 ? (a >>> 0) < (b >>> 0) : a < b); zf = r === 0; sf = r < 0; pf = PT[r & 255]; of = ((x ^ y) & (x ^ r)) < 0;
}
function CMPS(s, rep) {
  const d = df ? -s : s;
  for (;;) {
    if (rep && R[1] === 0) return;
    CMPF(RDS(R[6] >>> 0, s), RDS(R[7] >>> 0, s), s); R[6] += d; R[7] += d;
    if (!rep) return;
    R[1] = R[1] - 1; if (rep === 1 ? !zf : zf) return;
  }
}
function SCAS(s, rep) {
  const d = df ? -s : s, acc = s === 1 ? R8[0] : s === 2 ? R16[0] : R[0];
  for (;;) {
    if (rep && R[1] === 0) return;
    CMPF(acc, RDS(R[7] >>> 0, s), s); R[7] += d;
    if (!rep) return;
    R[1] = R[1] - 1; if (rep === 1 ? !zf : zf) return;
  }
}

// ---- x87
function FPUSH(v) { ftop = (ftop - 1) & 7; ST[ftop] = v; }
function FPOP() { const v = ST[ftop]; ftop = (ftop + 1) & 7; return v; }
function FCOM(a, b) { fsw = (fsw & ~0x4700) | ((a !== a || b !== b) ? 0x4500 : a > b ? 0 : a < b ? 0x100 : 0x4000); }
function FRNE(v) { const r = Math.round(v); return (Math.abs(v % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r; }
function FRND(v) { switch ((fcw >> 10) & 3) { case 0: return FRNE(v); case 1: return Math.floor(v); case 2: return Math.ceil(v); default: return Math.trunc(v); } }
function FI64(v) { v = FRND(v); return (v !== v || v === Infinity || v === -Infinity) ? -0x8000000000000000n : BigInt.asIntN(64, BigInt(v)); }
function FXAM() { const v = ST[ftop]; let c = (v < 0 || Object.is(v, -0)) ? 0x200 : 0; if (v !== v) c |= 0x100; else if (v === Infinity || v === -Infinity) c |= 0x500; else if (v === 0) c |= 0x4000; else c |= 0x400; fsw = (fsw & ~0x4700) | c; }
const _f64 = new DataView(new ArrayBuffer(8));
function LD80(a) {
  const mant = m.getBigUint64(a, true), se = m.getUint16(a + 8, true), neg = (se & 0x8000) !== 0, e = se & 0x7fff;
  if (e === 0 && mant === 0n) return neg ? -0 : 0;
  if (e === 0x7fff) return (mant << 1n) === 0n ? (neg ? -Infinity : Infinity) : NaN;
  const v = Number(mant) * Math.pow(2, e - 16383 - 63);
  return neg ? -v : v;
}
function SD80(a, v) {
  _f64.setFloat64(0, v); const bits = _f64.getBigUint64(0), neg = bits >> 63n, e = Number((bits >> 52n) & 0x7ffn), frac = bits & 0xfffffffffffffn;
  let mant, ex;
  if (e === 0 && frac === 0n) { mant = 0n; ex = 0; }
  else if (e === 0x7ff) { mant = (1n << 63n) | (frac << 11n); ex = 0x7fff; }
  else if (e === 0) { let f = frac, sh = 0; while (!(f & (1n << 52n))) { f <<= 1n; sh++; } mant = f << 11n; ex = 1 - 1023 - sh + 16383; }
  else { mant = ((1n << 52n) | frac) << 11n; ex = e - 1023 + 16383; }
  m.setBigUint64(a, mant, true); m.setUint16(a + 8, ex | (Number(neg) << 15), true);
}
