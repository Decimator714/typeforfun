"""Cloud version of the login and Top Ten server (AWS Lambda behind CloudFront, data in DynamoDB).
Same behaviour as serve.py + accounts.py for the page; storage and limits are rebuilt for a public site.

Table layout (pk, sk):
  USER#<name lower>   META                 account: username, salt, hash, scrypt cost, created, last (last accepted score)
  SESS#<sha256 token> META                 session: user (lower), ttl
  LIMIT#<kind>#<who>  META                 counter with ttl (failed logins, sign-ups, requests)
  SCORE#<game>        <rank>#<time>#<id>   one result; best sorts first. gpk/gsk repeat it per player (index "player")
  DEDUP#<name lower>  <game>#<id>          marks a result as already stored
"""
import base64, hashlib, hmac, json, os, re, secrets, time
import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError
import scores

TABLE = boto3.resource('dynamodb').Table(os.environ['TABLE'])
ORIGIN_SECRET = os.environ['ORIGIN_SECRET']          # header only CloudFront sends: the function URL itself is not usable directly
SITE_HOST = os.environ.get('SITE_HOST', '')
COOKIE = 'tff_session'
N, R, P, DKLEN = 2 ** 15, 8, 1, 32
SESSION_DAYS = 90
NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,14}$')
MAX_FAILS, FAIL_WINDOW = 8, 300                       # wrong passwords per address+name
MAX_SIGNUPS, SIGNUP_WINDOW = 5, 86400                 # new accounts per address per day
MAX_LOGINS, LOGIN_WINDOW = 30, 300                    # login attempts per address (each costs a slow hash)


def _hash(password, salt, n=N, r=R, p=P):
    return hashlib.scrypt(password.encode('utf-8'), salt=salt, n=int(n), r=int(r), p=int(p), dklen=DKLEN, maxmem=256 * 1024 * 1024)


def reply(status, body=b'', ctype='application/json', cookies=None):
    if isinstance(body, (dict, list)): body = json.dumps(body).encode()
    out = {'statusCode': status, 'isBase64Encoded': True, 'body': base64.b64encode(body).decode(),
           'headers': {'Content-Type': ctype, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}}
    if cookies: out['cookies'] = cookies
    return out


def cookie(value, max_age):
    return '%s=%s; Path=/; Max-Age=%d; HttpOnly; Secure; SameSite=Strict' % (COOKIE, value, max_age)


def bump(kind, who, window):
    """Count one event; -> how many in the current window."""
    now = int(time.time())
    key = {'pk': 'LIMIT#%s#%s' % (kind, who), 'sk': 'META'}
    try:
        r = TABLE.update_item(Key=key, UpdateExpression='ADD n :one SET #t = if_not_exists(#t, :ttl)', ConditionExpression='attribute_not_exists(#t) OR #t > :now',
                              ExpressionAttributeNames={'#t': 'ttl'}, ExpressionAttributeValues={':one': 1, ':ttl': now + window, ':now': now}, ReturnValues='UPDATED_NEW')
        return int(r['Attributes']['n'])
    except ClientError as e:
        if e.response['Error']['Code'] != 'ConditionalCheckFailedException': raise
        TABLE.put_item(Item=dict(key, n=1, ttl=now + window))      # the old window ended
        return 1


def count(kind, who):
    it = TABLE.get_item(Key={'pk': 'LIMIT#%s#%s' % (kind, who), 'sk': 'META'}).get('Item')
    return int(it['n']) if it and int(it['ttl']) > time.time() else 0


def session_user(token):
    """-> the account item for a session cookie, or None."""
    if not token: return None
    s = TABLE.get_item(Key={'pk': 'SESS#' + hashlib.sha256(token.encode()).hexdigest(), 'sk': 'META'}).get('Item')
    if not s or int(s['ttl']) < time.time(): return None
    return TABLE.get_item(Key={'pk': 'USER#' + s['user'], 'sk': 'META'}).get('Item')


def login(username, password, addr):
    username = ' '.join(str(username or '').split()); password = str(password or '')
    if not NAME_RE.match(username): return reply(400, {'error': 'invalid', 'message': 'Names are 1 to 15 letters, digits, spaces, or . _ - and start with a letter or digit.'})
    if not 1 <= len(password) <= 128: return reply(400, {'error': 'invalid', 'message': 'Type a password (anything from 1 to 128 characters).'})
    key, now = username.lower(), int(time.time())
    slow = reply(429, {'error': 'slow', 'message': 'Too many tries. Wait a few minutes and try again.'})
    if count('fail', addr + '|' + key) >= MAX_FAILS or bump('login', addr, LOGIN_WINDOW) > MAX_LOGINS: return slow
    user = TABLE.get_item(Key={'pk': 'USER#' + key, 'sk': 'META'}).get('Item')
    created = False
    if user is None:
        if bump('signup', addr, SIGNUP_WINDOW) > MAX_SIGNUPS: return reply(429, {'error': 'slow', 'message': 'Too many new names from this connection today.'})
        salt = secrets.token_bytes(16)
        user = {'pk': 'USER#' + key, 'sk': 'META', 'username': username, 'salt': salt.hex(), 'hash': _hash(password, salt).hex(), 'n': N, 'r': R, 'p': P, 'created': now}
        try: TABLE.put_item(Item=user, ConditionExpression='attribute_not_exists(pk)')
        except ClientError as e:
            if e.response['Error']['Code'] != 'ConditionalCheckFailedException': raise
            return reply(401, {'error': 'taken', 'message': 'That name was just taken. Pick another.'})
        created = True
    else:
        got = _hash(password, bytes.fromhex(user['salt']), user['n'], user['r'], user['p'])
        if not hmac.compare_digest(got, bytes.fromhex(user['hash'])):
            bump('fail', addr + '|' + key, FAIL_WINDOW)
            return reply(401, {'error': 'taken', 'message': 'That name is already taken. If it is yours, the password is wrong.'})
    token = secrets.token_urlsafe(32)
    TABLE.put_item(Item={'pk': 'SESS#' + hashlib.sha256(token.encode()).hexdigest(), 'sk': 'META', 'user': key, 'ttl': now + SESSION_DAYS * 86400})
    return reply(200, {'username': user['username'], 'created': created}, cookies=[cookie(token, SESSION_DAYS * 86400)])


# ---- scores
def sort_key(game, r, now, rid):
    """Ascending order = best first, newest first among equals."""
    rank = ''.join('%010d' % (9999999999 - max(0, int(v))) for v in scores.rank(game, r))
    return '%s#%013d#%s' % (rank, 9999999999999 - int(now * 1000), rid)


def record_id(game, r):
    return hashlib.sha256(json.dumps([game] + [r[f] for f in scores.FIELDS], separators=(',', ':')).lower().encode()).hexdigest()[:24]


def clean(item): return {f: (item[f] if f == 'name' else int(item[f])) for f in scores.FIELDS}


def board(user):
    """The Top Ten file: global best ten per game; a logged-in player's own best three always get a row."""
    lists = []
    for game in range(4):
        best = TABLE.query(KeyConditionExpression=Key('pk').eq('SCORE#%d' % game), Limit=10)['Items']
        if user:
            own = TABLE.query(IndexName='player', KeyConditionExpression=Key('gpk').eq('P#%s#%d' % (user['pk'][5:], game)), Limit=3)['Items']
            ids = {b['sk'] for b in best}
            missing = [o for o in own if o['gsk'] not in ids]
            if missing:
                own_ids = {o['gsk'] for o in own}
                best = sorted([b for b in best if b['sk'] not in own_ids][:10 - len(own)] + [dict(o, sk=o['gsk']) for o in own], key=lambda x: x['sk'])
        lists.append([clean(b) for b in best])
    return scores.build(lists)


def submit(user, data):
    """Store the one new result in an uploaded Top Ten file. Only rows under the player's own name count."""
    lists = scores.parse(data)
    me, now = user['pk'][5:], time.time()
    fresh = []
    for game, recs in enumerate(lists):
        for r in recs:
            if r['name'].strip().lower() != me: continue
            r['name'] = user['username']
            rid = record_id(game, r)
            if 'Item' not in TABLE.get_item(Key={'pk': 'DEDUP#' + me, 'sk': '%d#%s' % (game, rid)}) and rid not in [f[2] for f in fresh]: fresh.append((game, r, rid))
    if not fresh: return
    if len(fresh) > 1: raise scores.Rejected('more than one new result in one save')
    game, r, rid = fresh[0]
    days = {(t.tm_mon, t.tm_mday) for t in (time.gmtime(now - 86400), time.gmtime(now), time.gmtime(now + 86400))}
    why = scores.plausible(game, r, days)
    if why: raise scores.Rejected(why)
    try:   # one result per player per MIN_GAP seconds, checked and recorded in one step
        TABLE.update_item(Key={'pk': user['pk'], 'sk': 'META'}, UpdateExpression='SET #l = :now', ConditionExpression='attribute_not_exists(#l) OR #l < :old',
                          ExpressionAttributeNames={'#l': 'last'}, ExpressionAttributeValues={':now': int(now), ':old': int(now) - scores.MIN_GAP})
    except ClientError as e:
        if e.response['Error']['Code'] != 'ConditionalCheckFailedException': raise
        raise scores.Rejected('results are arriving faster than games can be played')
    sk = sort_key(game, r, now, rid)
    TABLE.put_item(Item=dict(r, pk='SCORE#%d' % game, sk=sk, gpk='P#%s#%d' % (me, game), gsk=sk, time=int(now)))
    TABLE.put_item(Item={'pk': 'DEDUP#' + me, 'sk': '%d#%s' % (game, rid)})


def handler(event, context):
    headers = {k.lower(): v for k, v in (event.get('headers') or {}).items()}
    if not hmac.compare_digest(headers.get('x-origin-secret', ''), ORIGIN_SECRET): return reply(403, {'error': 'forbidden'})
    method, path = event['requestContext']['http']['method'], event.get('rawPath', '')
    addr = headers.get('cloudfront-viewer-address', '').rsplit(':', 1)[0] or 'unknown'
    token = next((c.partition('=')[2] for c in event.get('cookies') or [] if c.startswith(COOKIE + '=')), None)
    body = event.get('body') or ''
    body = base64.b64decode(body) if event.get('isBase64Encoded') else body.encode()
    try:
        if method == 'GET' and path == '/api/session':
            u = session_user(token); return reply(200, {'username': u['username'] if u else None})
        if method == 'GET' and path == '/scores/TTLopeni.lst':
            return reply(200, board(session_user(token)), 'application/octet-stream')
        if method != 'POST': return reply(404, {'error': 'not found'})
        origin = headers.get('origin')            # our own page only (on top of SameSite=Strict cookies)
        if origin is not None:
            host = origin.split('://', 1)[-1]
            if host != SITE_HOST and not host.endswith('.cloudfront.net'): return reply(403, {'error': 'forbidden'})
        if path == '/api/login':
            try: req = json.loads(body[:2048] or b'{}')
            except ValueError: req = None
            if not isinstance(req, dict): return reply(400, {'error': 'bad request'})
            return login(req.get('username'), req.get('password'), addr)
        if path == '/api/logout':
            if token: TABLE.delete_item(Key={'pk': 'SESS#' + hashlib.sha256(token.encode()).hexdigest(), 'sk': 'META'})
            return reply(200, {'ok': True}, cookies=[cookie('', 0)])
        if path == '/scores':
            user = session_user(token)
            if not user: return reply(401, {'error': 'login required'})
            if not 0 < len(body) <= 4096: return reply(400, {'error': 'bad request'})
            try: submit(user, body)
            except scores.Rejected as e: return reply(422, {'error': 'rejected', 'message': str(e)})
            except ValueError: return reply(400, {'error': 'bad score file'})
            return reply(200, board(user), 'application/octet-stream')
        return reply(404, {'error': 'not found'})
    except ClientError as e:
        print('dynamodb error', e)
        return reply(503, {'error': 'busy', 'message': 'The server is busy. Try again in a moment.'})
