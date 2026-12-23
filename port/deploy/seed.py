"""Copy the scores already collected locally (port/scores/scores.json) into the cloud table. Safe to re-run.
    python seed.py [--dry]"""
import hashlib, json, os, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import scores

def record_id(game, r):      # must match handler.record_id
    return hashlib.sha256(json.dumps([game] + [r[f] for f in scores.FIELDS], separators=(',', ':')).lower().encode()).hexdigest()[:24]

def sort_key(game, r, when, rid):      # must match handler.sort_key
    rank = ''.join('%010d' % (9999999999 - max(0, int(v))) for v in scores.rank(game, r))
    return '%s#%013d#%s' % (rank, 9999999999999 - int(when * 1000), rid)

def put(item):
    typed = {k: ({'S': v} if isinstance(v, str) else {'N': str(v)}) for k, v in item.items()}
    subprocess.run(['aws', 'dynamodb', 'put-item', '--table-name', 'typeforfun', '--item', json.dumps(typed)], check=True)

rows = json.load(open(os.path.join(HERE, '..', 'scores', 'scores.json'), encoding='utf-8'))
for i, row in enumerate(rows):
    game, r = row['game'], {f: row[f] for f in scores.FIELDS}
    me, rid = r['name'].strip().lower(), record_id(row['game'], {f: row[f] for f in scores.FIELDS})
    rid = '%s%02d' % (rid[:22], i % 100) if row['time'] == 0 else rid       # the 1998 file has identical rows; keep each
    sk = sort_key(game, r, row['time'] or (1000 - i), rid)   # keeps the 1998 file's own order among equal results
    print(scores.GAMES[game], r['name'], r['score'])
    if '--dry' in sys.argv: continue
    put(dict(r, pk='SCORE#%d' % game, sk=sk, gpk='P#%s#%d' % (me, game), gsk=sk, time=int(row['time'])))
    put({'pk': 'DEDUP#' + me, 'sk': '%d#%s' % (game, rid)})
