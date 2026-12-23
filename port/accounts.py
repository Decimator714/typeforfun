"""Accounts and sessions for the score server.

- Passwords are never stored: only a salted scrypt hash (memory-hard KDF, per-account random salt).
- A session is a 256-bit random token sent as an HttpOnly, SameSite=Strict cookie; the server keeps only
  its SHA-256, so a copy of the session file cannot be replayed.
- Logging in with an unknown username creates the account. A known username with a different password is
  refused ("taken"). Failed attempts are rate-limited per address and username.
"""
import hashlib, hmac, json, os, re, secrets, threading, time

N, R, P, DKLEN = 2 ** 15, 8, 1, 32            # scrypt cost (about 32 MB, ~0.1 s)
SESSION_DAYS = 90
NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,14}$')    # the game's name box holds 15 characters
MAX_FAILS, FAIL_WINDOW = 8, 300               # failed attempts allowed per window (seconds)


def _hash(password, salt, n=N, r=R, p=P):
    return hashlib.scrypt(password.encode('utf-8'), salt=salt, n=n, r=r, p=p, dklen=DKLEN, maxmem=256 * 1024 * 1024)


class Accounts:
    def __init__(self, folder):
        self.users_path, self.sessions_path = os.path.join(folder, 'accounts.json'), os.path.join(folder, 'sessions.json')
        os.makedirs(folder, exist_ok=True)
        self.lock = threading.Lock()
        self.users, self.sessions, self.fails = self._load(self.users_path), self._load(self.sessions_path), {}

    @staticmethod
    def _load(path):
        if not os.path.exists(path): return {}
        with open(path, encoding='utf-8') as f: return json.load(f)

    @staticmethod
    def _save(path, data):
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f: json.dump(data, f, indent=1)
        os.replace(tmp, path)

    def login(self, username, password, addr):
        """-> (status, payload). status: 'ok' (payload: username, created, token), 'invalid', 'taken', 'slow'."""
        username = ' '.join(str(username or '').split())
        password = str(password or '')
        if not NAME_RE.match(username): return 'invalid', 'Names are 1 to 15 letters, digits, spaces, or . _ - and start with a letter or digit.'
        if not 1 <= len(password) <= 128: return 'invalid', 'Type a password (anything from 1 to 128 characters).'
        key, now = username.lower(), time.time()
        fk = addr + '|' + key
        with self.lock:
            recent = [t for t in self.fails.get(fk, []) if now - t < FAIL_WINDOW]
            self.fails[fk] = recent
            if len(recent) >= MAX_FAILS: return 'slow', 'Too many tries. Wait a few minutes and try again.'
            user = self.users.get(key)
        created = False
        if user is None:
            salt = secrets.token_bytes(16)
            user = {'username': username, 'salt': salt.hex(), 'hash': _hash(password, salt).hex(), 'n': N, 'r': R, 'p': P, 'created': now}
            with self.lock:
                if key in self.users: return 'taken', 'That name was just taken. Pick another.'
                self.users[key] = user; self._save(self.users_path, self.users)
            created = True
        else:
            got = _hash(password, bytes.fromhex(user['salt']), user['n'], user['r'], user['p'])
            if not hmac.compare_digest(got, bytes.fromhex(user['hash'])):
                with self.lock: self.fails.setdefault(fk, []).append(now)
                return 'taken', 'That name is already taken. If it is yours, the password is wrong.'
        token = secrets.token_urlsafe(32)
        with self.lock:
            self.sessions = {k: v for k, v in self.sessions.items() if v['expires'] > now}
            self.sessions[hashlib.sha256(token.encode()).hexdigest()] = {'user': key, 'expires': now + SESSION_DAYS * 86400}
            self._save(self.sessions_path, self.sessions)
        return 'ok', {'username': user['username'], 'created': created, 'token': token}

    def user_for(self, token):
        """Display name of the account a session token belongs to, or None."""
        if not token: return None
        with self.lock:
            s = self.sessions.get(hashlib.sha256(token.encode()).hexdigest())
            if not s or s['expires'] < time.time(): return None
            u = self.users.get(s['user'])
            return u['username'] if u else None

    def logout(self, token):
        if not token: return
        with self.lock:
            if self.sessions.pop(hashlib.sha256(token.encode()).hexdigest(), None): self._save(self.sessions_path, self.sessions)
