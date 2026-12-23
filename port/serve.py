"""Server for the translated game: page, game files, accounts and the shared Top Ten.
Private use only: this is a copyrighted game. Never expose it to the internet.

    python serve.py            this PC only:   http://localhost:8766/
    python serve.py --lan      also the home network, encrypted:  https://<this PC's address>:8767/

Why two listeners: browsers only allow what the game needs (SharedArrayBuffer) on "secure" pages.
localhost counts as secure over plain HTTP; any other address needs HTTPS, so --lan serves TLS with a
self-signed certificate made on first run (certs/, needs the openssl program, e.g. from Git for Windows).
Phones will show a certificate warning once; that is expected for a self-signed certificate.
"""
import http.server, json, os, shutil, socket, ssl, subprocess, sys, threading, urllib.parse
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import accounts, scores

GAME = os.path.join(HERE, '..', 'native', 'tff')
ROOTS = {'rt': os.path.join(HERE, 'rt'), 'build': os.path.join(HERE, 'build'), 'game': GAME}
DATA = os.path.join(HERE, 'scores')
# every result ever posted; seeded once from the Top Ten file that came with the game folder
SCORES = scores.Store(os.path.join(DATA, 'scores.json'), seed=os.path.join(GAME, 'TTLOPENI.LST'))
ACCOUNTS = accounts.Accounts(DATA)
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain'}
COOKIE = 'tff_session'


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    timeout = 30
    secure = False                       # True on the TLS listener

    def log_message(self, *a): pass

    # ---- helpers
    def token(self):
        for part in (self.headers.get('Cookie') or '').split(';'):
            k, _, v = part.strip().partition('=')
            if k == COOKIE: return v
        return None

    def user(self): return ACCOUNTS.user_for(self.token())

    def send(self, body, ctype, status=200, headers=()):
        self.send_response(status)
        self.send_header('Content-Type', ctype); self.send_header('Content-Length', str(len(body)))
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin'); self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('X-Content-Type-Options', 'nosniff'); self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cache-Control', 'no-store' if ctype.startswith('application/json') else 'no-cache')
        if self.secure: self.send_header('Strict-Transport-Security', 'max-age=31536000')
        for k, v in headers: self.send_header(k, v)
        self.end_headers(); self.wfile.write(body)

    def json(self, obj, status=200, headers=()): self.send(json.dumps(obj).encode(), 'application/json', status, headers)

    def cookie(self, value, max_age):
        return ('Set-Cookie', '%s=%s; Path=/; Max-Age=%d; HttpOnly; SameSite=Strict%s' % (COOKIE, value, max_age, '; Secure' if self.secure else ''))

    def body(self, limit):
        n = int(self.headers.get('Content-Length') or 0)
        if n <= 0 or n > limit: return None
        return self.rfile.read(n)

    def same_origin(self):
        """State-changing requests must come from our own page (defence in depth on top of SameSite cookies)."""
        origin = self.headers.get('Origin')
        return origin is None or urllib.parse.urlsplit(origin).netloc == self.headers.get('Host')

    # ---- routes
    def do_GET(self):
        path = urllib.parse.unquote(self.path.split('?')[0]).lstrip('/')
        if path == 'api/session': return self.json({'username': self.user()})
        if path == 'scores/TTLopeni.lst': return self.send(SCORES.file(self.user()), 'application/octet-stream')
        if path == 'manifest.json':
            files = []
            for root, _, names in os.walk(GAME):
                for n in names:
                    full = os.path.join(root, n)
                    files.append([os.path.relpath(full, GAME).replace(os.sep, '/'), os.path.getsize(full)])
            return self.json(files)
        parts = path.split('/', 1)
        base = ROOTS.get(parts[0]) if len(parts) == 2 else None
        full = os.path.normpath(os.path.join(base, parts[1])) if base else os.path.normpath(os.path.join(HERE, 'web', path or 'index.html'))
        root = os.path.normpath(base or os.path.join(HERE, 'web'))
        if not full.startswith(root + os.sep) or not os.path.isfile(full):
            return self.send(b'not found', 'text/plain', 404)
        with open(full, 'rb') as f: self.send(f.read(), TYPES.get(os.path.splitext(full)[1].lower(), 'application/octet-stream'))

    def do_POST(self):
        path = self.path.split('?')[0]
        if not self.same_origin(): return self.json({'error': 'forbidden'}, 403)
        if path == '/api/login':
            try: req = json.loads(self.body(2048) or b'')
            except ValueError: req = None
            if not isinstance(req, dict): return self.json({'error': 'bad request'}, 400)
            status, out = ACCOUNTS.login(req.get('username'), req.get('password'), self.client_address[0])
            if status == 'ok':
                return self.json({'username': out['username'], 'created': out['created']}, headers=[self.cookie(out['token'], accounts.SESSION_DAYS * 86400)])
            return self.json({'error': status, 'message': out}, {'invalid': 400, 'taken': 401, 'slow': 429}[status])
        if path == '/api/logout':
            self.body(64); ACCOUNTS.logout(self.token())
            return self.json({'ok': True}, headers=[self.cookie('', 0)])
        if path == '/scores':
            # the game's freshly written Top Ten file: new records are stored under the logged-in name
            user, data = self.user(), self.body(4096)
            if not user: return self.json({'error': 'login required'}, 401)
            if data is None: return self.json({'error': 'bad request'}, 400)
            try: SCORES.merge(data, owner=user)
            except scores.Rejected as e: return self.json({'error': 'rejected', 'message': str(e)}, 422)
            except ValueError: return self.json({'error': 'bad score file'}, 400)
            return self.send(SCORES.file(user), 'application/octet-stream')
        self.send(b'not found', 'text/plain', 404)


def lan_address():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try: s.connect(('10.255.255.255', 1)); return s.getsockname()[0]      # picks the outgoing interface; sends nothing
    except OSError: return '127.0.0.1'
    finally: s.close()


def certificate(ip):
    """Self-signed certificate for this PC's home-network address (remade if the address changes)."""
    folder = os.path.join(HERE, 'certs'); os.makedirs(folder, exist_ok=True)
    crt, key, tag = os.path.join(folder, 'server.crt'), os.path.join(folder, 'server.key'), os.path.join(folder, 'address.txt')
    if os.path.exists(crt) and os.path.exists(key) and os.path.exists(tag) and open(tag).read() == ip: return crt, key
    exe = shutil.which('openssl') or next((p for p in (r'C:\Program Files\Git\mingw64\bin\openssl.exe', r'C:\Program Files\Git\usr\bin\openssl.exe') if os.path.exists(p)), None)
    if not exe: sys.exit('--lan needs the openssl program to make a certificate (it comes with Git for Windows).')
    subprocess.run([exe, 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '825',
                    '-keyout', key, '-out', crt, '-subj', '/CN=Type for Fun (home)', '-addext', 'subjectAltName=IP:%s,DNS:localhost' % ip,
                    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth'], check=True, capture_output=True)
    with open(tag, 'w') as f: f.write(ip)
    return crt, key


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    def handle_error(self, request, client_address): pass      # dropped connections and refused certificates are routine


def main():
    port = int(sys.argv[sys.argv.index('--port') + 1]) if '--port' in sys.argv else 8766
    local = Server(('127.0.0.1', port), H)
    print('this PC:       http://localhost:%d/' % port, flush=True)
    if '--lan' in sys.argv:
        ip = lan_address(); crt, key = certificate(ip)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.minimum_version = ssl.TLSVersion.TLSv1_2; ctx.load_cert_chain(crt, key)
        class HS(H):
            secure = True
            def setup(self):
                # Runs in the per-connection thread. A browser that typed the address without "https://" sends
                # plain HTTP to this port: answer with a redirect instead of a dropped connection.
                sock = self.request; sock.settimeout(15)
                first = sock.recv(1, socket.MSG_PEEK)
                if first and first != b'\x16':                       # 0x16 = TLS handshake record
                    host = '%s:%d' % (ip, port + 1)
                    sock.recv(4096)
                    sock.sendall(('HTTP/1.1 301 Moved Permanently\r\nLocation: https://%s/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n' % host).encode())
                    raise ConnectionAbortedError('plain HTTP on the TLS port')
                self.request = ctx.wrap_socket(sock, server_side=True)
                super().setup()
        lan = Server(('0.0.0.0', port + 1), HS)
        threading.Thread(target=lan.serve_forever, daemon=True).start()
        print('home network:  https://%s:%d/   (accept the certificate warning once)' % (ip, port + 1), flush=True)
    local.serve_forever()


if __name__ == '__main__': main()
