"""Static x86 -> JavaScript translator for a 32-bit Windows EXE.

Reads the EXE the user supplies, disassembles it with Microsoft's dumpbin, follows every
reachable code path, and writes one JavaScript function per original function.  The output
contains no data: the runtime loads the EXE image itself.

    python -I translate.py <exe> <out.js>
"""
import re, struct, subprocess, sys, os, collections

DUMPBIN = r"C:\Program Files\Microsoft Visual Studio\18\Community\VC\Tools\MSVC\14.52.37025\bin\Hostx64\x86\dumpbin.exe"
EXE, OUT = sys.argv[1], sys.argv[2]
EXTRA_ROOTS = [int(x, 16) for x in sys.argv[3:]]
TRACE = bool(os.environ.get('TFF_TRACE'))

# ---------------------------------------------------------------- PE
data = open(EXE, 'rb').read()
pe = struct.unpack_from('<I', data, 0x3c)[0]
opt = pe + 24
nsec = struct.unpack_from('<H', data, pe + 6)[0]
optsz = struct.unpack_from('<H', data, pe + 20)[0]
BASE = struct.unpack_from('<I', data, opt + 28)[0]
ENTRY = BASE + struct.unpack_from('<I', data, opt + 16)[0]
SECS = []
for i in range(nsec):
    n, vs, va, rs, ro = struct.unpack_from('<8sIIII', data, opt + optsz + 40 * i)
    SECS.append((n.rstrip(b'\0').decode(), BASE + va, vs, rs, ro))
TEXT = next(s for s in SECS if s[0] == '.text')
T0, T1 = TEXT[1], TEXT[1] + TEXT[2]

def off(va):
    for n, a, vs, rs, ro in SECS:
        if a <= va < a + max(vs, rs):
            return va - a + ro
    return None

def u32(va):
    o = off(va)
    return struct.unpack_from('<I', data, o)[0] if o is not None and o + 4 <= len(data) else None

def in_text(va):
    return T0 <= va < T1

# relocations: every absolute address in the image
RELOCS = set()
rrva, rsz = struct.unpack_from('<II', data, opt + 96 + 8 * 5)
o = off(BASE + rrva); end = o + rsz
while o < end:
    page, bsz = struct.unpack_from('<II', data, o)
    if not bsz: break
    for j in range((bsz - 8) // 2):
        e = struct.unpack_from('<H', data, o + 8 + 2 * j)[0]
        if e >> 12 == 3: RELOCS.add(BASE + page + (e & 0xfff))
    o += bsz
ROOTS = {ENTRY} | set(EXTRA_ROOTS)
for r in RELOCS:
    v = u32(r)
    if v is not None and in_text(v): ROOTS.add(v)

# ---------------------------------------------------------------- disassembly
INS = {}   # addr -> (length, mnemonic, [operand strings])
LINE = re.compile(r'^  ([0-9A-F]{8}): ((?:[0-9A-F]{2} ?)+)\s*(.*)$')
CONT = re.compile(r'^ {12}((?:[0-9A-F]{2} ?)+)\s*$')

def parse_listing(text, stop_at_known=False):
    cur = None; out = []
    for l in text.splitlines():
        m = LINE.match(l)
        if m:
            addr = int(m.group(1), 16)
            nb = len(m.group(2).split())
            t = m.group(3).strip()
            if len(t) > 12 and t[11] == ' ' and not t.startswith('rep'):
                mn, ops = t[:12].strip(), t[12:].strip()
            else:
                parts = t.split(None, 2 if t.startswith('rep') else 1)
                if t.startswith('rep') and len(parts) >= 2:
                    mn, ops = parts[0] + ' ' + parts[1], parts[2] if len(parts) > 2 else ''
                else:
                    mn, ops = parts[0] if parts else '??', parts[1] if len(parts) > 1 else ''
            cur = [addr, nb, mn, [x.strip() for x in ops.split(',')] if ops else []]
            out.append(cur)
        else:
            m = CONT.match(l)
            if m and cur: cur[1] += len(m.group(1).split())
    return out

def run_dumpbin(*args):
    return subprocess.run([DUMPBIN, '/nologo', '/disasm'] + list(args) + [EXE], capture_output=True, text=True, errors='replace').stdout

for a, n, mn, ops in parse_listing(run_dumpbin()):
    INS[a] = (n, mn, ops)
REDECODES = 0

def get(addr):
    global REDECODES
    if addr in INS: return INS[addr]
    if not in_text(addr): return None
    REDECODES += 1
    first = True
    for a, n, mn, ops in parse_listing(run_dumpbin('/range:0x%X,0x%X' % (addr, min(addr + 0x300, T1 - 1)))):
        if a in INS and not first: break
        if a not in INS: INS[a] = (n, mn, ops)
        first = False
    return INS.get(addr)

JCC = {'je': 'e', 'jne': 'ne', 'jl': 'l', 'jge': 'ge', 'jle': 'le', 'jg': 'g', 'jb': 'b', 'jae': 'ae', 'jbe': 'be',
       'ja': 'a', 'js': 's', 'jns': 'ns', 'jo': 'o', 'jno': 'no', 'jp': 'p', 'jnp': 'np'}
LOOPS = ('loop', 'loope', 'loopne', 'jecxz')
TERM = ('ret', 'int', 'hlt', 'iretd', 'retf', 'int1', '??')
HEX8 = re.compile(r'^[0-9A-F]{8}$')

def jump_table(ops):
    """targets of `jmp dword ptr [reg*4+TABLE]`"""
    m = re.match(r'dword ptr \[\w+\*4\+([0-9A-F]+)h\]$', ops[0]) if ops else None
    if not m: return None
    t = int(m.group(1), 16); out = []
    while t in RELOCS:
        v = u32(t)
        if v is None or not in_text(v): break
        out.append(v); t += 4
    return out

def flow(addr):
    """-> (ins, fallthrough?, [jump targets], call target or None)"""
    ins = get(addr)
    if ins is None: return None, False, [], None
    n, mn, ops = ins
    if mn in JCC or mn in LOOPS:
        return ins, True, [int(ops[0], 16)] if HEX8.match(ops[0]) else [], None
    if mn == 'jmp':
        if ops and HEX8.match(ops[0]): return ins, False, [int(ops[0], 16)], None
        return ins, False, jump_table(ops) or [], None
    if mn == 'call':
        return ins, True, [], int(ops[0], 16) if ops and HEX8.match(ops[0]) else None
    if mn in TERM: return ins, False, [], None
    return ins, True, [], None

# phase 1: find everything reachable and every direct call target
CALLT = set(); seen = set(); work = list(ROOTS)
while work:
    a = work.pop()
    while a not in seen and in_text(a):
        seen.add(a)
        ins, ft, jt, ct = flow(a)
        if ins is None: break
        work.extend(t for t in jt if t not in seen)
        if ct is not None and in_text(ct):
            CALLT.add(ct)
            if ct not in seen: work.append(ct)
        if not ft: break
        a += ins[0]
FUNCS = sorted(ROOTS | CALLT)
FUNCSET = set(FUNCS)

# ---------------------------------------------------------------- operands
R32 = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi']
R16 = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di']
R8 = {'al': 0, 'cl': 4, 'dl': 8, 'bl': 12, 'ah': 1, 'ch': 5, 'dh': 9, 'bh': 13}
PTR = {'byte': 1, 'word': 2, 'dword': 4, 'qword': 8, 'tbyte': 10, 'fword': 6}
MEM = re.compile(r'^(?:(\w+) ptr )?(?:(\w\w):)?\[(.*)\]$')
MK = {1: 0xff, 2: 0xffff}; SM = {1: 0x80, 2: 0x8000}

class Unsupported(Exception): pass

def num(s):
    return int(s[:-1], 16) if s.endswith('h') else int(s)

def s32(v):
    v &= 0xffffffff
    return v - (1 << 32) if v & 0x80000000 else v

def parse(s):
    if s in R32: return ('r', 4, 'R[%d]' % R32.index(s))
    if s in R16: return ('r', 2, 'R16[%d]' % (R16.index(s) * 2))
    if s in R8: return ('r', 1, 'R8[%d]' % R8[s])
    if s == 'st': return ('st', 0)
    m = re.match(r'st\((\d)\)$', s)
    if m: return ('st', int(m.group(1)))
    m = MEM.match(s)
    if m:
        size = PTR.get(m.group(1)) if m.group(1) else None
        terms = []; disp = 0
        for sg, t in re.findall(r'([+-]?)([^+-]+)', m.group(3)):
            t = t.strip()
            if '*' in t:
                r, sc = t.split('*')
                terms.append('(R[%d]<<%d)' % (R32.index(r), {'1': 0, '2': 1, '4': 2, '8': 3}[sc]))
            elif t in R32: terms.append('R[%d]' % R32.index(t))
            else: disp += -num(t) if sg == '-' else num(t)
        if m.group(2) == 'fs': return ('m', size, '(TEB+%d)' % disp)
        if not terms: return ('m', size, str(disp & 0xffffffff))
        e = '+'.join(terms)
        if disp: e += ('+%d' % s32(disp)) if s32(disp) > 0 else str(s32(disp))
        return ('m', size, '(%s)>>>0' % e)
    try: return ('i', num(s))
    except ValueError: raise Unsupported('operand ' + s)

def rd(op, size=None):
    k = op[0]
    if k == 'r': return op[2]
    if k == 'i':
        return str(s32(op[1])) if size == 4 else str(op[1] & MK[size])
    if k == 'm':
        sz = op[1] or size
        return {1: 'M8[%s]', 2: 'm.getUint16(%s,true)', 4: 'm.getInt32(%s,true)'}[sz] % op[2]
    raise Unsupported('read ' + repr(op))

def wr(op, expr):
    if op[0] == 'r': return '%s=%s;' % (op[2], expr)
    if op[0] == 'm':
        return {1: 'M8[%s]=%s;', 2: 'm.setUint16(%s,%s,true);', 4: 'm.setInt32(%s,%s,true);'}[op[1]] % (op[2], expr)
    raise Unsupported('write ' + repr(op))

def bind(op):
    """evaluate a memory operand's address once"""
    if op[0] == 'm': return 'const A=%s;' % op[2], ('m', op[1], 'A')
    return '', op

def size_of(*ops):
    for o in ops:
        if o[0] in 'rm' and o[1]: return o[1]
    raise Unsupported('no operand size')

def sign(x, size):
    return '%s<0' % x if size == 4 else '(%s&%d)!==0' % (x, SM[size])

COND = {'e': ('zf', 'z'), 'ne': ('!zf', 'z'), 'l': ('sf!==of', 'so'), 'ge': ('sf===of', 'so'),
        'le': ('(zf||sf!==of)', 'zso'), 'g': ('(!zf&&sf===of)', 'zso'), 'b': ('cf', 'c'), 'ae': ('!cf', 'c'),
        'be': ('(cf||zf)', 'cz'), 'a': ('(!cf&&!zf)', 'cz'), 's': ('sf', 's'), 'ns': ('!sf', 's'),
        'o': ('of', 'o'), 'no': ('!of', 'o'), 'p': ('pf', 'p'), 'np': ('!pf', 'p')}
ALL = set('czsop')
ARITH = ('add', 'sub', 'and', 'or', 'xor', 'adc', 'sbb', 'cmp', 'test')
SHIFT = ('shl', 'sal', 'shr', 'sar')
ROT = ('rol', 'ror', 'rcl', 'rcr')

def flag_io(mn, ops):
    """-> (uses, defs, kills)"""
    e = set()
    if mn in JCC: return set(COND[JCC[mn]][1]), e, e
    if mn.startswith('set') and mn[3:] in COND: return set(COND[mn[3:]][1]), e, e
    if mn.startswith('cmov') and mn[4:] in COND: return set(COND[mn[4:]][1]), e, e
    if mn in ('loope', 'loopne'): return {'z'}, e, e
    if mn in ARITH or mn == 'neg':
        return ({'c'} if mn in ('adc', 'sbb') else e), ALL, ALL
    if mn in ('inc', 'dec'): return e, set('zsop'), set('zsop')
    if mn in SHIFT or mn in ('shld', 'shrd'):
        const = ops[-1][:1].isdigit() and num(ops[-1]) & 31
        return e, ALL, (ALL if const else e)
    if mn in ROT: return ({'c'} if mn in ('rcl', 'rcr') else e), set('co'), e
    if mn in ('imul', 'mul', 'div', 'idiv'): return e, set('co'), ALL
    if mn in ('bt', 'bts', 'btr', 'btc'): return e, {'c'}, {'c'}
    if mn == 'sahf': return e, set('czsp'), set('czsp')
    if mn in ('lahf', 'pushfd'): return ALL, e, e
    if mn == 'popfd': return e, ALL, ALL
    if mn.split()[-1] in ('cmps', 'scas'):
        return e, ALL, (e if mn.startswith('rep') else ALL)
    if mn == 'call': return e, e, ALL
    return e, e, e

def flags(kind, size, need):
    if not need: return ''
    o = []
    if kind in ('add', 'adc'):
        if 'o' in need: o.append('of=' + sign('((a^r)&(b^r))', size) + ';')
    elif kind in ('sub', 'sbb', 'cmp'):
        if 'o' in need: o.append('of=' + sign('((a^b)&(a^r))', size) + ';')
    elif kind in ('and', 'or', 'xor', 'test'):
        if 'c' in need: o.append('cf=false;')
        if 'o' in need: o.append('of=false;')
    if kind == 'add' and 'c' in need:
        o.append('cf=(r>>>0)<(a>>>0);' if size == 4 else 'cf=a+b>%d;' % MK[size])
    if kind in ('sub', 'cmp') and 'c' in need:
        o.append('cf=(a>>>0)<(b>>>0);' if size == 4 else 'cf=a<b;')
    if 'z' in need: o.append('zf=r===0;')
    if 's' in need: o.append('sf=' + sign('r', size) + ';')
    if 'p' in need: o.append('pf=PT[r&255];')
    return ''.join(o)

def trunc(expr, size):
    return '(%s)|0' % expr if size == 4 else '(%s)&%d' % (expr, MK[size])

FBIN = {'fadd': '{D}+{S}', 'fsub': '{D}-{S}', 'fsubr': '{S}-{D}', 'fmul': '{D}*{S}', 'fdiv': '{D}/{S}', 'fdivr': '{S}/{D}'}

def fmem(op):
    if op[1] == 4: return 'm.getFloat32(%s,true)' % op[2]
    if op[1] == 8: return 'm.getFloat64(%s,true)' % op[2]
    if op[1] == 10: return 'LD80(%s)' % op[2]
    raise Unsupported('float size')

def imem(op):
    return {2: 'm.getInt16(%s,true)', 4: 'm.getInt32(%s,true)', 8: 'Number(m.getBigInt64(%s,true))'}[op[1]] % op[2]

def st(i): return 'ST[(ftop+%d)&7]' % i if i else 'ST[ftop]'

def lift_fpu(mn, o):
    if mn == 'fld':
        if o[0][0] == 'st': return '{const v=%s;FPUSH(v);}' % st(o[0][1])
        return 'FPUSH(%s);' % fmem(o[0])
    if mn == 'fild': return 'FPUSH(%s);' % imem(o[0])
    if mn in ('fst', 'fstp'):
        pop = 'FPOP();' if mn == 'fstp' else ''
        if o[0][0] == 'st': return '%s=ST[ftop];%s' % (st(o[0][1]), pop)
        if o[0][1] == 10: return 'SD80(%s,ST[ftop]);%s' % (o[0][2], pop)
        return 'm.setFloat%d(%s,ST[ftop],true);%s' % (o[0][1] * 8, o[0][2], pop)
    if mn in ('fist', 'fistp'):
        pop = 'FPOP();' if mn == 'fistp' else ''
        if o[0][1] == 8: return 'm.setBigInt64(%s,FI64(ST[ftop]),true);%s' % (o[0][2], pop)
        return 'm.setInt%d(%s,FRND(ST[ftop]),true);%s' % (o[0][1] * 8, o[0][2], pop)
    base = mn[:-1] if mn.endswith('p') and mn[:-1] in FBIN else mn
    if base in FBIN:
        pop = 'FPOP();' if base != mn else ''
        if not o: d, s = st(1), st(0); pop = 'FPOP();'
        elif o[0][0] == 'm': d, s = st(0), fmem(o[0])
        elif len(o) == 1: d, s = st(0), st(o[0][1])
        else: d, s = st(o[0][1]), st(o[1][1])
        return '%s=%s;%s' % (d, FBIN[base].format(D=d, S=s), pop)
    if mn[:2] == 'fi' and 'f' + mn[2:] in FBIN:
        return 'ST[ftop]=%s;' % FBIN['f' + mn[2:]].format(D='ST[ftop]', S=imem(o[0]))
    if mn in ('fcom', 'fcomp', 'fucom', 'fucomp'):
        s = st(1) if not o else (fmem(o[0]) if o[0][0] == 'm' else st(o[0][1]))
        return 'FCOM(ST[ftop],%s);%s' % (s, 'FPOP();' if mn.endswith('p') else '')
    if mn in ('ficom', 'ficomp'):
        return 'FCOM(ST[ftop],%s);%s' % (imem(o[0]), 'FPOP();' if mn.endswith('p') else '')
    if mn in ('fcompp', 'fucompp'): return 'FCOM(ST[ftop],%s);FPOP();FPOP();' % st(1)
    if mn == 'fxch':
        i = o[0][1] if o else 1
        return '{const t=ST[ftop];ST[ftop]=%s;%s=t;}' % (st(i), st(i))
    if mn == 'fnstsw': return wr(o[0] if o[0][0] == 'r' else ('m', 2, o[0][2]), 'fsw|(ftop<<11)')
    if mn == 'fnstcw': return 'm.setUint16(%s,fcw,true);' % o[0][2]
    if mn == 'fldcw': return 'fcw=m.getUint16(%s,true);' % o[0][2]
    simple = {'fldz': 'FPUSH(0);', 'fld1': 'FPUSH(1);', 'fldpi': 'FPUSH(Math.PI);', 'fldl2e': 'FPUSH(Math.LOG2E);',
              'fldln2': 'FPUSH(Math.LN2);', 'fldlg2': 'FPUSH(Math.log10(2));', 'fldl2t': 'FPUSH(Math.log2(10));',
              'fchs': 'ST[ftop]=-ST[ftop];', 'fabs': 'ST[ftop]=Math.abs(ST[ftop]);',
              'fsqrt': 'ST[ftop]=Math.sqrt(ST[ftop]);', 'fsin': 'ST[ftop]=Math.sin(ST[ftop]);fsw&=~0x400;',
              'fcos': 'ST[ftop]=Math.cos(ST[ftop]);fsw&=~0x400;', 'frndint': 'ST[ftop]=FRND(ST[ftop]);',
              'ftst': 'FCOM(ST[ftop],0);', 'fxam': 'FXAM();', 'fnclex': 'fsw&=0x7f00;', 'fninit': 'ftop=0;fsw=0;fcw=0x37f;',
              'fptan': 'ST[ftop]=Math.tan(ST[ftop]);FPUSH(1);fsw&=~0x400;',
              'fpatan': '{const x=FPOP();ST[ftop]=Math.atan2(ST[ftop],x);}',
              'fyl2x': '{const x=FPOP();ST[ftop]=ST[ftop]*Math.log2(x);}',
              'f2xm1': 'ST[ftop]=Math.pow(2,ST[ftop])-1;',
              'fscale': 'ST[ftop]=ST[ftop]*Math.pow(2,Math.trunc(%s));' % st(1),
              'fprem': 'ST[ftop]=ST[ftop]%%%s;fsw&=~0x400;' % st(1),
              'fprem1': '{const d=%s;ST[ftop]=ST[ftop]-d*FRNE(ST[ftop]/d);fsw&=~0x400;}' % st(1),
              'fincstp': 'ftop=(ftop+1)&7;', 'fdecstp': 'ftop=(ftop-1)&7;', 'ffree': '', 'fnop': ''}
    if mn in simple: return simple[mn]
    raise Unsupported(mn)

def lift(addr, ins, need, target_js):
    """-> JS statements for one instruction"""
    n, mn, ops = ins
    nxt = addr + n
    if mn.startswith('f') and mn not in ('fs',):
        return lift_fpu(mn, [parse(x) for x in ops])
    if mn in ('nop', 'wait', 'lock'): return ''
    if mn in JCC: return 'if(%s){%s}' % (COND[JCC[mn]][0], target_js(int(ops[0], 16)))
    if mn == 'jecxz': return 'if(R[1]===0){%s}' % target_js(int(ops[0], 16))
    if mn in ('loop', 'loope', 'loopne'):
        c = {'loop': '', 'loope': '&&zf', 'loopne': '&&!zf'}[mn]
        return 'if((R[1]=R[1]-1)!==0%s){%s}' % (c, target_js(int(ops[0], 16)))
    if mn == 'jmp':
        if HEX8.match(ops[0]): return target_js(int(ops[0], 16))
        return 'pc=%s;continue;' % rd(parse(ops[0]), 4)       # rewritten for loop-less functions by caller
    if mn == 'call':
        push = 'R[4]-=4;m.setInt32(R[4],%d,true);' % nxt
        pre, post = ('SH.push(%d);' % nxt, 'SH.pop();') if TRACE else ('', '')
        if HEX8.match(ops[0]):
            t = int(ops[0], 16)
            return pre + push + ('f_%X();' % t if t in FUNCSET else 'CALLP(%d);' % t) + post
        return '{const T=%s;%s%sCALLP(T);%s}' % (rd(parse(ops[0]), 4), pre, push, post)
    if mn == 'ret':
        chk = 'if(m.getInt32(R[4],true)!==SH[SH.length-1])rt.retMismatch(%d,m.getInt32(R[4],true),SH[SH.length-1]);' % addr if TRACE else ''
        if DYNRET[0]:   # `push addr ... ret` used as a jump (MSVC __finally blocks)
            return '{const t=m.getInt32(R[4],true);if(t!==RA){R[4]+=4;pc=t>>>0;continue;}}' + chk + 'R[4]+=%d;return;' % (4 + (num(ops[0]) if ops else 0))
        return chk + 'R[4]+=%d;return;' % (4 + (num(ops[0]) if ops else 0))
    if mn == 'int' or mn in ('hlt', 'int1', '??'): return 'TRAP(%d);return;' % addr
    if mn == 'leave': return 'R[4]=R[5];R[5]=m.getInt32(R[4],true);R[4]+=4;'
    if mn == 'cdq': return 'R[2]=R[0]>>31;'
    if mn == 'cwde': return 'R[0]=(R[0]<<16)>>16;'
    if mn == 'cbw': return 'R16[0]=(R8[0]<<24)>>24;'
    if mn == 'cwd': return 'R16[4]=(R16[0]&0x8000)?0xffff:0;'
    if mn == 'cld': return 'df=false;'
    if mn == 'std': return 'df=true;'
    if mn == 'sahf': return '{const x=R8[1];cf=(x&1)!==0;pf=(x&4)!==0;zf=(x&64)!==0;sf=(x&128)!==0;}'
    if mn == 'lahf': return 'R8[1]=(cf?1:0)|2|(pf?4:0)|(zf?64:0)|(sf?128:0);'
    if mn == 'pushfd': return 'R[4]-=4;m.setInt32(R[4],GETFL(),true);'
    if mn == 'popfd': return 'SETFL(m.getInt32(R[4],true));R[4]+=4;'
    if mn == 'xlat': return 'R8[0]=M8[(R[3]+R8[0])>>>0];'
    sm = mn.split()
    if sm[-1] in ('movs', 'stos', 'cmps', 'scas', 'lods'):
        size = parse(ops[0])[1]
        rep = {'rep': 1, 'repe': 1, 'repne': 2}.get(sm[0], 0) if len(sm) > 1 else 0
        return '%s(%d,%d);' % (sm[-1].upper(), size, rep)
    o = [parse(x) for x in ops]
    if mn == 'push':
        if o[0][0] == 'r' and o[0][2] == 'R[4]': return '{const v=R[4];R[4]-=4;m.setInt32(R[4],v,true);}'
        return '{const v=%s;R[4]-=4;m.setInt32(R[4],v,true);}' % rd(o[0], 4)
    if mn == 'pop':
        if o[0][0] == 'r' and o[0][2] == 'R[4]': return 'R[4]=m.getInt32(R[4],true);'
        return '{const v=m.getInt32(R[4],true);R[4]+=4;%s}' % wr(o[0] if o[0][0] == 'r' else ('m', 4, o[0][2]), 'v')
    if mn == 'mov':
        size = size_of(*o)
        if o[0][0] == 'm' and not o[0][1]: o[0] = ('m', size, o[0][2])
        return wr(o[0], rd(o[1], size))
    if mn == 'lea': return wr(o[0], o[1][2])
    if mn in ('movzx', 'movsx'):
        v = rd(o[1], o[1][1])
        if mn == 'movsx': v = '(%s<<%d)>>%d' % (v, 32 - 8 * o[1][1], 32 - 8 * o[1][1])
        return wr(o[0], v)
    if mn == 'xchg':
        size = size_of(*o); pre, d = bind(o[0] if o[0][0] == 'm' else o[1]); other = o[1] if o[0][0] == 'm' else o[0]
        if d[0] == 'm' and not d[1]: d = ('m', size, d[2])
        return '{%sconst t=%s;%s%s}' % (pre, rd(d, size), wr(d, rd(other, size)), wr(other, 't'))
    if mn in ARITH:
        size = size_of(*o); pre, d = bind(o[0])
        if d[0] == 'm' and not d[1]: d = ('m', size, d[2])
        a, b = rd(d, size), rd(o[1], size)
        store = '' if mn in ('cmp', 'test') else wr(d, 'r')
        if mn in ('adc', 'sbb'):
            sgn = '+' if mn == 'adc' else '-'
            if size == 4:
                t = '(a>>>0)%s(b>>>0)%s(cf?1:0)' % (sgn, sgn); c = 't>4294967295' if mn == 'adc' else 't<0'
            else:
                t = 'a%sb%s(cf?1:0)' % (sgn, sgn); c = ('t>%d' % MK[size]) if mn == 'adc' else 't<0'
            return '{%sconst a=%s,b=%s,t=%s,r=%s;cf=%s;%s%s}' % (pre, a, b, t, trunc('t', size), c, flags(mn, size, need - {'c'}), store)
        ex = {'add': 'a+b', 'sub': 'a-b', 'cmp': 'a-b', 'and': 'a&b', 'test': 'a&b', 'or': 'a|b', 'xor': 'a^b'}[mn]
        if mn in ('add', 'sub', 'cmp'): ex = trunc(ex, size)
        if not need and store:
            return '{%sconst a=%s,b=%s;%s}' % (pre, a, b, wr(d, ex))
        if not need: return ''
        return '{%sconst a=%s,b=%s,r=%s;%s%s}' % (pre, a, b, ex, flags(mn, size, need), store)
    if mn in ('inc', 'dec'):
        size = size_of(o[0]); pre, d = bind(o[0])
        ex = trunc('a%s1' % ('+' if mn == 'inc' else '-'), size)
        f = ''
        if 'o' in need:
            lim = (-2147483648 if size == 4 else SM[size]) if mn == 'inc' else (2147483647 if size == 4 else SM[size] - 1)
            f += 'of=r===%d;' % lim
        return '{%sconst a=%s,r=%s;%s%s%s}' % (pre, rd(d, size), ex, f, flags('inc', size, need - {'o'}), wr(d, 'r'))
    if mn == 'neg':
        size = size_of(o[0]); pre, d = bind(o[0]); f = ''
        if 'c' in need: f += 'cf=a!==0;'
        if 'o' in need: f += 'of=r===%d;' % (-2147483648 if size == 4 else SM[size])
        return '{%sconst a=%s,r=%s;%s%s%s}' % (pre, rd(d, size), trunc('-a', size), f, flags('neg', size, need - set('co')), wr(d, 'r'))
    if mn == 'not':
        size = size_of(o[0]); pre, d = bind(o[0])
        return '{%s%s}' % (pre, wr(d, trunc('~%s' % rd(d, size), size)))
    if mn in SHIFT:
        size = size_of(o[0]); pre, d = bind(o[0]); bits = size * 8
        cnt = rd(o[1], 1) if len(o) > 1 else '1'
        const = len(o) == 1 or o[1][0] == 'i'
        if mn in ('shl', 'sal'):
            r = 'a<<c' if size == 4 else '(a<<c)&%d' % MK[size]; C = '((a>>>(%d-c))&1)!==0' % bits; O = '(%s)!==C' % sign('r', size)
        elif mn == 'shr':
            r = '(a>>>c)|0' if size == 4 else 'a>>>c'; C = '(((a>>>0)>>>(c-1))&1)!==0'; O = sign('a', size)
        else:
            sx = 'a' if size == 4 else '((a<<%d)>>%d)' % (32 - bits, 32 - bits)
            r = '%s>>c' % sx if size == 4 else '(%s>>c)&%d' % (sx, MK[size]); C = '((%s>>(c-1))&1)!==0' % sx; O = 'false'
        f = ''
        if need & set('co'): f += 'const C=%s;' % C
        if 'c' in need: f += 'cf=C;'
        if 'o' in need: f += 'of=%s;' % O
        f += flags('shift', size, need - set('co'))
        body = 'const r=%s;%s%s' % (r, f, wr(d, 'r'))
        if const:
            if not (num(ops[1]) & 31 if len(o) > 1 else 1): return ''
            return '{%sconst a=%s,c=%s;%s}' % (pre, rd(d, size), (num(ops[1]) & 31) if len(o) > 1 else 1, body)
        return '{%sconst a=%s,c=%s&31;if(c!==0){%s}}' % (pre, rd(d, size), cnt, body)
    if mn in ROT:
        size = size_of(o[0]); pre, d = bind(o[0])
        return '{%s%s}' % (pre, wr(d, '%s(%s,%s,%d)' % (mn.upper(), rd(d, size), rd(o[1], 1) if len(o) > 1 else '1', size * 8)))
    if mn in ('shld', 'shrd'):
        pre, d = bind(o[0])
        return '{%s%s}' % (pre, wr(d, '%s(%s,%s,%s)' % (mn.upper(), rd(d, 4), rd(o[1], 4), rd(o[2], 1))))
    if mn == 'imul' and len(o) >= 2 and not (len(o) == 2 and o[0][2] in ('R[0]', 'R16[0]') and False):
        size = size_of(*o)
        a, b = (rd(o[0], size), rd(o[1], size)) if len(o) == 2 else (rd(o[1], size), rd(o[2], size))
        if size == 2:
            a, b = '((%s<<16)>>16)' % a, '((%s<<16)>>16)' % b
        f = 'cf=of=(a*b!==%s);' % ('r' if size == 4 else '((r<<16)>>16)') if need & set('co') else ''
        return '{const a=%s,b=%s,r=%s;%s%s}' % (a, b, 'Math.imul(a,b)' if size == 4 else 'Math.imul(a,b)&65535', f, wr(o[0], 'r'))
    if mn in ('mul', 'imul', 'div', 'idiv'):
        src = o[-1]; size = size_of(src)
        return '%s(%d,%s);' % ({'mul': 'MUL', 'imul': 'IMUL1', 'div': 'DIV', 'idiv': 'IDIV'}[mn], size, rd(src, size))
    if mn.startswith('set') and mn[3:] in COND:
        return wr(o[0] if o[0][0] == 'r' else ('m', 1, o[0][2]), '%s?1:0' % COND[mn[3:]][0])
    if mn.startswith('cmov') and mn[4:] in COND:
        return 'if(%s){%s}' % (COND[mn[4:]][0], wr(o[0], rd(o[1], o[0][1])))
    if mn in ('bt', 'bts', 'btr', 'btc'):
        size = size_of(o[0]); pre, d = bind(o[0])
        upd = {'bt': '', 'bts': wr(d, trunc('a|(1<<c)', size)), 'btr': wr(d, trunc('a&~(1<<c)', size)), 'btc': wr(d, trunc('a^(1<<c)', size))}[mn]
        return '{%sconst a=%s,c=%s&%d;cf=((a>>>c)&1)!==0;%s}' % (pre, rd(d, size), rd(o[1], size), size * 8 - 1, upd)
    if mn == 'bswap': return '{const a=%s;%s}' % (o[0][2], wr(o[0], '(a>>>24)|((a>>>8)&0xff00)|((a&0xff00)<<8)|(a<<24)'))
    raise Unsupported(mn)

# ---------------------------------------------------------------- per-function translation
STATS = collections.Counter()
DYNRET = [False]

def translate(entry):
    # reachable instructions; a jump to another called function is a tail call
    body = {}; leaders = {entry}; work = [entry]; dyn = [False]
    while work:
        a = work.pop()
        while a not in body:
            ins, ft, jt, ct = flow(a)
            if ins is None: break
            if ins[1] == 'push' and ins[2] and ins[2][0].endswith('h') and re.match(r'^[0-9A-F]+h$', ins[2][0]):
                pt = int(ins[2][0][:-1], 16)
                if a < pt < a + 0x400 and in_text(pt) and pt not in CALLT:
                    jt = jt + [pt]; dyn[0] = True
            body[a] = (ins, ft, jt)
            for t in jt:
                if t == entry or t not in CALLT:
                    if in_text(t):
                        leaders.add(t)
                        if t not in body: work.append(t)
            if not ft: break
            a += ins[0]
    addrs = sorted(body)
    # flag liveness (backwards, to fixpoint)
    io = {a: flag_io(body[a][0][1], body[a][0][2]) for a in addrs}
    live_in = {a: set() for a in addrs}
    changed = True
    while changed:
        changed = False
        for a in reversed(addrs):
            ins, ft, jt = body[a]
            out = set()
            if ft and a + ins[0] in live_in: out |= live_in[a + ins[0]]
            for t in jt:
                if t in live_in and (t == entry or t not in CALLT): out |= live_in[t]
            u, d, k = io[a]
            new = u | (out - k)
            if new != live_in[a]: live_in[a] = new; changed = True
    def live_out(a):
        ins, ft, jt = body[a]; out = set()
        if ft and a + ins[0] in live_in: out |= live_in[a + ins[0]]
        for t in jt:
            if t in live_in and (t == entry or t not in CALLT): out |= live_in[t]
        return out
    loop = len(leaders) > 1 or any(entry in body[a][2] for a in addrs) or any(body[a][0][1] == 'jmp' and not HEX8.match(body[a][0][2][0]) and body[a][2] for a in addrs)
    if dyn[0]: loop = True
    DYNRET[0] = dyn[0]
    def target_js(t):
        if t in body and (t == entry or t not in CALLT): return 'pc=%d;continue;' % t
        if t in FUNCSET: return 'return f_%X();' % t
        return 'return CALLP(%d);' % t
    out = []
    prev_end = None
    for a in addrs:
        ins, ft, jt = body[a]
        if loop and (a in leaders or prev_end != a):
            if prev_end is not None and prev_end != a and out and not out[-1].rstrip().endswith(('return;', 'continue;', ')')) :
                pass
            out.append('case %d:' % a)
        need = io[a][1] & live_out(a)
        try:
            js = lift(a, ins, need, target_js)
            mn = ins[1]
            if mn == 'jmp' and not HEX8.match(ins[2][0]):
                tgt = rd(parse(ins[2][0]), 4)
                js = ('pc=%s>>>0;continue;' % tgt) if (loop and jt) else 'return CALLP(%s);' % tgt
            STATS['ok'] += 1
        except Unsupported as e:
            STATS['unsupported'] += 1; STATS['! ' + ins[1]] += 1
            if STATS['! ' + ins[1]] <= 3 and ins[1] in ('pop','push','jmp','mov'): print('  unsupported %X %s %s (%s)' % (a, ins[1], ins[2], e))
            js = 'UD(%d,%r);return;' % (a, (ins[1] + ' ' + ','.join(ins[2]))[:60])
        except Exception as e:
            STATS['error'] += 1; STATS['!! ' + ins[1]] += 1
            js = 'UD(%d,%r);return;' % (a, ('lift error ' + ins[1] + ' ' + ','.join(ins[2]))[:60])
        out.append(js)
        prev_end = a + ins[0]
        if ft and prev_end not in body:
            out.append('return CALLP(%d);' % prev_end)   # falls off the known code
    code = '\n'.join(out)
    if TRACE: code_pre = 'rt.trace(%d);' % entry
    else: code_pre = ''
    if loop:
        return 'function f_%X(){%s%slet pc=%d;for(;;)switch(pc){\n%s\ndefault:return CALLP(pc);}}' % (entry, code_pre, 'const RA=m.getInt32(R[4],true);' if dyn[0] else '', entry, code)
    return 'function f_%X(){%s\n%s\n}' % (entry, code_pre, code)

PREAMBLE = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'preamble.js')).read()
with open(OUT, 'w', newline='\n') as f:
    f.write('// Generated by translate.py from the user\'s own copy of the program. Do not distribute.\n')
    f.write('(function(){const CODE=function(rt){\n"use strict";\nconst SH=rt.shadow;\n' + PREAMBLE + '\n')
    for fn in FUNCS:
        f.write(translate(fn) + '\n')
    f.write('const TABLE=[' + ','.join('[%d,f_%X]' % (fn, fn) for fn in FUNCS) + '];\n')
    f.write('for(const e of TABLE)F.set(e[0],e[1]);\n')
    f.write('return {entry:%d,imageBase:%d,getFlags:GETFL,setFlags:SETFL,fpuReset(){ftop=0;fsw=0;fcw=0x27f;},fpuPop:FPOP,fpuPush:FPUSH};\n};\n' % (ENTRY, BASE))
    f.write('if(typeof module!=="undefined")module.exports=CODE;else globalThis.TFF_CODE=CODE;})();\n')
print('functions', len(FUNCS), 'instructions', STATS['ok'], 'unsupported', STATS['unsupported'], 'errors', STATS['error'], 'redecodes', REDECODES)
print(' '.join('%s:%d' % kv for kv in STATS.most_common(60) if kv[0][0] == '!'))
print('output MB %.1f' % (os.path.getsize(OUT) / 1e6))
