"""Make the site icons from the icon stored inside the game program (TFF32.EXE, 32x32 and 16x16, 16 colours).
    python icons.py      -> writes favicon.ico, icon-*.png, apple-touch-icon.png, webmanifest.json into ../web"""
import json, os, struct, zlib
HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, '..', 'web')
d = open(os.path.join(HERE, '..', '..', 'native', 'tff', 'TFF32.EXE'), 'rb').read()

pe = struct.unpack_from('<I', d, 0x3c)[0]; nsec = struct.unpack_from('<H', d, pe + 6)[0]; opt = pe + 24; osz = struct.unpack_from('<H', d, pe + 20)[0]
secs = [struct.unpack_from('<8sIIII', d, opt + osz + i * 40) for i in range(nsec)]
def off(r): return next(r - va + ro for _, vs, va, rs, ro in secs if va <= r < va + max(vs, rs))
base = off(struct.unpack_from('<I', d, opt + 96 + 16)[0])
def ents(o):
    nn, ni = struct.unpack_from('<HH', d, o + 12)
    return [struct.unpack_from('<II', d, o + 16 + i * 8) for i in range(nn + ni)]

def icons():
    """-> {size: rows of (r, g, b, a)} for every RT_ICON image."""
    out = {}
    for t, o in ents(base):
        if t != 3: continue
        for _, o2 in ents(base + (o & 0x7fffffff)):
            for _, o3 in ents(base + (o2 & 0x7fffffff)):
                p = off(struct.unpack_from('<I', d, base + o3)[0])
                hs, w, h2, _, bpp = struct.unpack_from('<IiiHH', d, p); h = h2 // 2
                used = struct.unpack_from('<I', d, p + 32)[0] or 1 << bpp
                pal = [(d[p + hs + i * 4 + 2], d[p + hs + i * 4 + 1], d[p + hs + i * 4]) for i in range(used)]
                xor = p + hs + used * 4; stride = (w * bpp + 31) // 32 * 4; mask = xor + stride * h; mstride = (w + 31) // 32 * 4
                rows = []
                for y in range(h):
                    line, mline, row = xor + (h - 1 - y) * stride, mask + (h - 1 - y) * mstride, []
                    for x in range(w):
                        idx = (d[line + x * bpp // 8] >> (8 - bpp - x * bpp % 8)) & ((1 << bpp) - 1)
                        clear = d[mline + x // 8] >> (7 - x % 8) & 1
                        row.append((0, 0, 0, 0) if clear else pal[idx] + (255,))
                    rows.append(row)
                out[w] = rows
    return out

def png(rows):
    raw = b''.join(b'\0' + bytes(v for px in row for v in px) for row in rows)
    chunk = lambda k, b: struct.pack('>I', len(b)) + k + b + struct.pack('>I', zlib.crc32(k + b))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', len(rows[0]), len(rows), 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')

def scale(rows, k): return [[px for px in row for _ in range(k)] for row in rows for _ in range(k)]      # crisp pixels, no blur

def padded(rows, size, back):
    """Centre on a solid square (phones round the corners and dislike transparency)."""
    n = len(rows); m = (size - n) // 2
    out = [[back] * size for _ in range(size)]
    for y, row in enumerate(rows):
        for x, px in enumerate(row):
            if px[3]: out[m + y][m + x] = px
    return out

def save(name, data):
    with open(os.path.join(WEB, name), 'wb') as f: f.write(data)
    print(name, len(data))

ic = icons(); big, small = ic[32], ic[16]
BACK = (17, 17, 17, 255)                                   # the page background
p16, p32, p48 = png(small), png(big), png(scale(small, 3))
ico = struct.pack('<HHH', 0, 1, 3); at = 6 + 16 * 3
for size, data in ((16, p16), (32, p32), (48, p48)):
    ico += struct.pack('<BBBBHHII', size, size, 0, 0, 1, 32, len(data), at); at += len(data)
save('favicon.ico', ico + p16 + p32 + p48)
save('icon-48.png', p48)
save('icon-96.png', png(scale(big, 3)))
save('icon-192.png', png(scale(big, 6)))
save('icon-512.png', png(scale(big, 16)))
save('apple-touch-icon.png', png(padded(scale(big, 5), 180, BACK)))
save('icon-maskable-512.png', png(padded(scale(big, 10), 512, BACK)))
save('webmanifest.json', json.dumps({
    'name': 'Type for Fun!', 'short_name': 'Type for Fun', 'start_url': '/', 'display': 'standalone', 'orientation': 'landscape',
    'background_color': '#111111', 'theme_color': '#111111',
    'icons': [{'src': '/icon-192.png', 'sizes': '192x192', 'type': 'image/png'}, {'src': '/icon-512.png', 'sizes': '512x512', 'type': 'image/png'},
              {'src': '/icon-maskable-512.png', 'sizes': '512x512', 'type': 'image/png', 'purpose': 'maskable'}]}, indent=1).encode())
