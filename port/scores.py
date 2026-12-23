"""Score server for the browser port: keeps every result players post and hands the game back
its own Top Ten file (TTLopeni.lst) rebuilt from them.

File format (decoded from the game; integers big-endian, strings NUL-terminated):
  "VERSION 4\\0" "Top Ten List\\0" then 4 lists (0 Power Up!, 1 Zworg Explore, 2 SpaceRocks, 3 Galaxy Taxi):
  u16 count, then per record: name\\0 u8 month u8 day u32 score u16 wpm u8 accuracy u16 asteroids
  i8 planet i8 world i8 scene u32 reserved
"""
import json, os, struct, threading, time

HEADER = b'VERSION 4\0Top Ten List\0'
FIELDS = ('name', 'month', 'day', 'score', 'wpm', 'accuracy', 'asteroids', 'planet', 'world', 'scene')
REC = struct.Struct('>BBIHBHbbbI')
GAMES = ('Power Up!', 'Zworg Explore', 'SpaceRocks', 'Galaxy Taxi')
_lock = threading.Lock()


def parse(data):
    """-> list of 4 lists of record dicts. Raises ValueError on anything malformed."""
    if not data.startswith(HEADER): raise ValueError('bad header')
    p, lists = len(HEADER), []
    for _ in range(4):
        if p + 2 > len(data): raise ValueError('truncated')
        n = struct.unpack_from('>H', data, p)[0]; p += 2
        if n > 10: raise ValueError('bad count')
        recs = []
        for _ in range(n):
            e = data.find(b'\0', p)
            if e < 0 or e - p > 15 or e + 1 + REC.size > len(data): raise ValueError('bad record')
            name = data[p:e].decode('latin-1'); p = e + 1
            v = REC.unpack_from(data, p); p += REC.size
            recs.append(dict(zip(FIELDS, (name,) + v[:9])))
        lists.append(recs)
    if p != len(data): raise ValueError('trailing bytes')
    return lists


def build(lists):
    out = bytearray(HEADER)
    for recs in lists:
        out += struct.pack('>H', len(recs))
        for r in recs:
            out += r['name'].encode('latin-1', 'replace')[:15] + b'\0'
            out += REC.pack(*[r[f] for f in FIELDS[1:]], 0)
    return bytes(out)


def rank(game, r):
    """The game's own ordering: score for Power Up!/SpaceRocks, world then scene for Zworg, planet for Galaxy Taxi."""
    if game == 1: return (r['world'], r['scene'])
    if game == 3: return (r['planet'],)
    return (r['score'],)


class Rejected(ValueError):
    """An upload that parses but is not a believable single game result."""


MAX_WPM = 220            # faster than any real typist sustains; the 1998 scores top out near 55
MIN_GAP = 20             # seconds between results from one account (a game lasts longer than this)


def plausible(game, r, today):
    """Reason a new record is not believable, or None. Deliberately loose: it must never reject a real game."""
    if not 0 < r['score'] <= 1000000: return 'score out of range'
    if not 0 <= r['wpm'] <= MAX_WPM: return 'typing speed out of range'
    if not 0 <= r['accuracy'] <= 100: return 'accuracy out of range'
    if (r['month'], r['day']) not in today: return 'date is not today'
    if game == 2 and r['asteroids'] > 2000: return 'asteroid count out of range'
    if game != 2 and r['asteroids'] != 0: return 'unexpected field'
    if game == 3 and not 0 <= r['planet'] <= 60: return 'planet out of range'
    if game == 1 and not (0 <= r['world'] <= 60 and 0 <= r['scene'] <= 60): return 'world out of range'
    return None


class Store:
    def __init__(self, path, seed=None):
        self.path = path
        self.rows = []          # {game, ...fields, time}
        self.last = {}          # account (lower case) -> time of its last accepted result
        if os.path.exists(path):
            with open(path, encoding='utf-8') as f: self.rows = json.load(f)
        elif seed and os.path.exists(seed):
            try:
                with open(seed, 'rb') as f: self.merge(f.read(), stamp=0)
            except ValueError: pass

    def _key(self, game, r): return (game,) + tuple(r[f] for f in FIELDS)

    def merge(self, data, stamp=None, owner=None):
        """Add the records of an uploaded Top Ten file that the store does not have yet.
        A record that appears k times in the upload ends up at least k times in the store, so two
        browsers saving at once cannot wipe each other's result, and re-uploading changes nothing."""
        lists = parse(data)
        with _lock:
            if owner:      # a logged-in player can only add results under their own account name
                known = {self._key(row['game'], row) for row in self.rows}
                fresh = [(game, r) for game, recs in enumerate(lists) for r in recs if self._key(game, r) not in known]
                if len(fresh) > 1: raise Rejected('more than one new result in one save')
                now = time.time(); days = {(t.tm_mon, t.tm_mday) for t in (time.localtime(now - 86400), time.localtime(now), time.localtime(now + 86400))}
                for game, r in fresh:
                    r['name'] = owner
                    why = plausible(game, r, days)
                    if why: raise Rejected(why)
                    if now - self.last.get(owner.lower(), 0) < MIN_GAP: raise Rejected('results are arriving faster than games can be played')
                    self.last[owner.lower()] = now
            have = {}
            for row in self.rows: k = self._key(row['game'], row); have[k] = have.get(k, 0) + 1
            added = 0
            for game, recs in enumerate(lists):
                seen = {}
                for r in recs:
                    k = self._key(game, r); seen[k] = seen.get(k, 0) + 1
                    if seen[k] > have.get(k, 0):
                        self.rows.append(dict(r, game=game, time=time.time() if stamp is None else stamp)); added += 1
            if added or not os.path.exists(self.path): self._save()
            return added

    def _save(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = self.path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f: json.dump(self.rows, f, indent=0)
        os.replace(tmp, self.path)

    def top(self, name=None):
        """4 lists of up to 10 records, best first, newest first among equals.
        With a name: that player's own best results are guaranteed a place (case-insensitive match)."""
        lists = []
        want = name.strip().lower() if name else None
        with _lock: rows = list(self.rows)
        for game in range(4):
            mine = sorted((r for r in rows if r['game'] == game), key=lambda r: (rank(game, r), r['time']), reverse=True)
            best = mine[:10]
            if want:
                own = [r for r in mine if r['name'].strip().lower() == want][:3]
                missing = [r for r in own if r not in best]
                if missing:
                    keep = [r for r in best if r not in own][:10 - len(own)] + own
                    best = sorted(keep, key=lambda r: (rank(game, r), r['time']), reverse=True)
            lists.append([{f: r[f] for f in FIELDS} for r in best])
        return lists

    def file(self, name=None): return build(self.top(name))
