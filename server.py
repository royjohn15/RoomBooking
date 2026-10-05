#!/usr/bin/env python3
"""Roombase — room booking server.

Standard library only: http.server + sqlite3. No third-party packages.

    python3 server.py            # serve on http://localhost:8000
    python3 server.py --port 9000
    python3 server.py --reset-admin NEWPASSWORD

Approval policy (see needs_approval): full-day bookings (08:00-20:00), bookings
longer than 3 hours, and every recurring series, are held as 'pending' until an
admin approves them. A slot that has already finished cannot be booked at all,
except by an admin recording a meeting after the fact.
"""

import argparse
import getpass
import hashlib
import http.cookies
import json
import mimetypes
import os
import secrets
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# mimetypes does not know woff2 on every distribution, and a font served as
# application/octet-stream is refused by the browser under nosniff.
mimetypes.add_type('font/woff2', '.woff2')

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, 'data')
STATIC_DIR = os.path.join(BASE_DIR, 'static')
DB_PATH = os.path.join(DATA_DIR, 'roombase.db')

# The pages keep their old, flat URLs even though the files now live in
# static/html/ — nothing in the front end had to learn a new address.
PAGES = {
    '/': 'html/index.html',
    '/index.html': 'html/index.html',
    '/login.html': 'html/login.html',
}

MAX_MINUTES_WITHOUT_APPROVAL = 180   # 3 hours
# The working day. A booking that spans exactly this is a "full day" booking:
# the same hours the calendar opens on, and always an admin's decision.
FULL_DAY_START = '08:00'
FULL_DAY_END = '20:00'
MAX_OCCURRENCES = 60
SESSION_TTL = 60 * 60 * 24 * 14      # 14 days
PBKDF2_ROUNDS = 200_000
MAX_BODY_BYTES = 256 * 1024          # a booking is small; anything larger is abuse
MAX_TEXT = 500                       # ceiling for free-text fields
MAX_NOTES = 2000

# Request throttle. Each caller of the throttle names its own keys, ceilings and
# window, so the same table guards signing in, signing up and changing a
# password rather than login alone.
#
# Login is counted per username and per client address, with a far looser
# ceiling on the address: many people can share one address behind a proxy or a
# NAT, and locking that out would lock out the whole office.
LOGIN_MAX_PER_USER = 8
LOGIN_MAX_PER_ADDR = 50
LOGIN_WINDOW = 300                   # seconds

# Registration is open by design, which is exactly why it needs a ceiling: with
# none, anyone who can reach the port can fill the users table at line speed.
REGISTER_MAX_PER_ADDR = 5
REGISTER_WINDOW = 3600

# Changing a password needs the current one, so this is a guessing oracle too.
PWCHANGE_MAX_PER_USER = 10
PWCHANGE_WINDOW = 900

MAX_THROTTLE_WINDOW = max(LOGIN_WINDOW, REGISTER_WINDOW, PWCHANGE_WINDOW)
_attempts = {}
_attempts_lock = threading.Lock()

DEFAULT_ROOMS = [
    ('confA', 'Conference Room A', '2nd Floor', 12, 'Projector,Video Conf,Whiteboard', '#6366f1', 1),
    ('confB', 'Conference Room B', '2nd Floor', 8, 'TV Screen,Whiteboard', '#0ea5e9', 2),
    ('meet1', 'Meeting Room 1', '3rd Floor', 4, 'Whiteboard', '#10b981', 3),
    ('meet2', 'Meeting Room 2', '3rd Floor', 4, 'TV Screen', '#f59e0b', 4),
    ('board', 'Boardroom', '5th Floor', 16, 'Projector,Video Conf,Catering Available', '#ef4444', 5),
    ('huddle', 'Huddle Pod', '1st Floor', 2, 'Phone Booth', '#8b5cf6', 6),
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT    NOT NULL,
    password_hash TEXT    NOT NULL,
    salt          TEXT    NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
    id        TEXT    PRIMARY KEY,
    name      TEXT    NOT NULL,
    floor     TEXT    NOT NULL,
    capacity  INTEGER NOT NULL,
    amenities TEXT    NOT NULL DEFAULT '',
    color     TEXT    NOT NULL DEFAULT '#6366f1',
    sort      INTEGER NOT NULL DEFAULT 0,
    active    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS bookings (
    id            TEXT    PRIMARY KEY,
    room_id       TEXT    NOT NULL REFERENCES rooms(id),
    date          TEXT    NOT NULL,
    start_time    TEXT    NOT NULL,
    end_time      TEXT    NOT NULL,
    purpose       TEXT    NOT NULL,
    attendees     INTEGER NOT NULL DEFAULT 1,
    notes         TEXT    NOT NULL DEFAULT '',
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recurring_id  TEXT,
    status        TEXT    NOT NULL DEFAULT 'approved',
    decided_by    INTEGER REFERENCES users(id),
    decided_at    INTEGER,
    decision_note TEXT    NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL
);

/* A standing class, held as ONE row rather than one row per meeting.
   A term of Mon/Wed/Fri lectures is 48 meetings; writing 48 bookings is what
   made the calendar and the bookings list unreadable, so a class is stored as
   the rule that generates its meetings and expanded only when a day is drawn. */
CREATE TABLE IF NOT EXISTS class_schedules (
    id         TEXT    PRIMARY KEY,
    room_id    TEXT    NOT NULL REFERENCES rooms(id),
    title      TEXT    NOT NULL,
    instructor TEXT    NOT NULL DEFAULT '',
    term_start TEXT    NOT NULL,
    term_end   TEXT    NOT NULL,
    created_at INTEGER NOT NULL
);

/* When the class actually meets. A class rarely runs at the same hour all
   week — Monday's lecture and Thursday's lab are different slots — so the
   times live per meeting rather than once on the class. Two slots may share a
   weekday: a lecture in the morning and a lab in the afternoon. */
CREATE TABLE IF NOT EXISTS class_meetings (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id   TEXT    NOT NULL REFERENCES class_schedules(id) ON DELETE CASCADE,
    weekday    INTEGER NOT NULL,               -- Monday = 0
    start_time TEXT    NOT NULL,
    end_time   TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_classes_room  ON class_schedules(room_id);
CREATE INDEX IF NOT EXISTS idx_class_meet    ON class_meetings(class_id);
CREATE INDEX IF NOT EXISTS idx_class_meet_wd ON class_meetings(weekday);

CREATE INDEX IF NOT EXISTS idx_bookings_slot   ON bookings(room_id, date, status);
CREATE INDEX IF NOT EXISTS idx_bookings_date   ON bookings(date);
CREATE INDEX IF NOT EXISTS idx_bookings_user   ON bookings(user_id);
CREATE INDEX IF NOT EXISTS idx_bookings_series ON bookings(recurring_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user   ON sessions(user_id);
"""


# ---------------------------------------------------------------- database

def connect():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA foreign_keys = ON')
    return conn


def hash_password(password, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode(), salt.encode(), PBKDF2_ROUNDS)
    return digest.hex(), salt


def session_hash(token):
    """What the sessions table stores.

    The cookie holds a 256-bit random token; the database holds only its
    SHA-256. A dump of roombase.db therefore yields no usable cookie. There is
    no salt and no stretching here on purpose — the token is full-entropy
    random, not a guessable secret, so a single fast hash is the right cost.
    """
    return hashlib.sha256(token.encode()).hexdigest()


# A fixed salt/hash pair to compare against when the username does not exist,
# so a failed lookup costs the same as a failed password.
DUMMY_SALT = 'f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0'
DUMMY_HASH = hash_password('*no such user*', DUMMY_SALT)[0]


def login_keys(username, address):
    return ((f'u:{username.lower()}', LOGIN_MAX_PER_USER, LOGIN_WINDOW),
            (f'a:{address}', LOGIN_MAX_PER_ADDR, LOGIN_WINDOW))


def register_keys(address):
    return ((f'r:{address}', REGISTER_MAX_PER_ADDR, REGISTER_WINDOW),)


def pwchange_keys(user_id):
    return ((f'p:{user_id}', PWCHANGE_MAX_PER_USER, PWCHANGE_WINDOW),)


def throttle_check(keys):
    """Seconds the caller must wait, or 0 if it may proceed."""
    now = time.time()
    worst = 0
    with _attempts_lock:
        for key, limit, window in keys:
            hits = [t for t in _attempts.get(key, []) if now - t < window]
            _attempts[key] = hits
            if len(hits) >= limit:
                worst = max(worst, int(window - (now - hits[0])) + 1)
    return worst


def throttle_fail(keys):
    now = time.time()
    with _attempts_lock:
        for key, _, _ in keys:
            _attempts.setdefault(key, []).append(now)
        # The table is keyed by attacker-supplied usernames, so it has to be
        # swept or it becomes its own memory leak.
        if len(_attempts) > 4096:
            for key in [k for k, v in _attempts.items()
                        if not v or now - v[-1] > MAX_THROTTLE_WINDOW]:
                del _attempts[key]


def throttle_clear(keys):
    with _attempts_lock:
        for key, _, _ in keys:
            _attempts.pop(key, None)


def create_user(conn, username, password, display_name, is_admin=0):
    pw_hash, salt = hash_password(password)
    cur = conn.execute(
        'INSERT INTO users (username, display_name, password_hash, salt, is_admin, created_at)'
        ' VALUES (?,?,?,?,?,?)',
        (username, display_name, pw_hash, salt, is_admin, int(time.time())))
    conn.commit()
    return cur.lastrowid


SCHEMA_VERSION = 1


def migrate(conn):
    """Bring an older database up to the current schema.

    CREATE TABLE IF NOT EXISTS leaves an existing table alone, so a column
    added after the fact has to be added by hand. Every room in a database
    written before this column existed was bookable, so 1 is the right default.
    """
    have = {r['name'] for r in conn.execute('PRAGMA table_info(rooms)')}
    if 'active' not in have:
        conn.execute('ALTER TABLE rooms ADD COLUMN active INTEGER NOT NULL DEFAULT 1')
        conn.commit()

    # A class used to carry one time for every day it ran. Real timetables put
    # Monday's lecture and Thursday's lab at different hours, so the times moved
    # to class_meetings. Fan each old row out into one meeting per weekday.
    # Rooms carried an emoji. They are identified by their colour bar and code
    # now, so the column goes.
    if 'icon' in have:
        conn.execute('ALTER TABLE rooms DROP COLUMN icon')
        conn.commit()

    # Sessions used to store the cookie token verbatim. They hold its SHA-256
    # now, so every row written under the old scheme is unreadable and has to
    # go — everyone signs in once more, which is the whole cost of the change.
    if conn.execute('PRAGMA user_version').fetchone()[0] < 1:
        conn.execute('DELETE FROM sessions')
        conn.execute(f'PRAGMA user_version = {SCHEMA_VERSION}')
        conn.commit()

    cls_cols = {r['name'] for r in conn.execute('PRAGMA table_info(class_schedules)')}
    if 'weekdays' in cls_cols:
        for row in conn.execute(
                'SELECT id, weekdays, start_time, end_time FROM class_schedules').fetchall():
            for day in row['weekdays'].split(','):
                if day.strip() == '':
                    continue
                conn.execute('INSERT INTO class_meetings (class_id, weekday, start_time, end_time)'
                             ' VALUES (?,?,?,?)',
                             (row['id'], int(day), row['start_time'], row['end_time']))
        for dead in ('weekdays', 'start_time', 'end_time'):
            conn.execute(f'ALTER TABLE class_schedules DROP COLUMN {dead}')
        conn.commit()


def init_db(announce=True):
    os.makedirs(DATA_DIR, exist_ok=True)
    fresh = not os.path.exists(DB_PATH)
    conn = connect()
    conn.executescript(SCHEMA)
    migrate(conn)
    for room in DEFAULT_ROOMS:
        conn.execute(
            'INSERT OR IGNORE INTO rooms (id,name,floor,capacity,amenities,color,sort)'
            ' VALUES (?,?,?,?,?,?,?)', room)
    conn.commit()

    if conn.execute('SELECT COUNT(*) c FROM users WHERE is_admin=1').fetchone()['c'] == 0:
        # Never ship a known password. One random password is generated on first
        # run and printed once, to the console only — it is not stored in clear
        # anywhere and is not shown in the browser.
        seeded = secrets.token_urlsafe(12)
        create_user(conn, 'admin', seeded, 'Administrator', is_admin=1)
        if announce:
            print('  Created the administrator account.')
            print(f'    username: admin')
            print(f'    password: {seeded}')
            print('  Write this down now — it is shown once and cannot be recovered.')
            print('  Change it with: python3 server.py --reset-admin <newpassword>')
    if announce and fresh:
        print(f'  Created database {DB_PATH}')
    conn.close()


# ---------------------------------------------------------------- helpers

def to_minutes(hhmm):
    h, m = hhmm.split(':')[:2]
    return int(h) * 60 + int(m)


def duration_minutes(start, end):
    return to_minutes(end) - to_minutes(start)


def is_full_day(start, end):
    """Derived from the hours, not from a flag the client sends. A booking that
    covers the whole working day *is* a full-day booking however it was made,
    so the gate cannot be sidestepped by not ticking the box."""
    return start == FULL_DAY_START and end == FULL_DAY_END


def now_minutes():
    t = time.localtime()
    return t.tm_hour * 60 + t.tm_min


def needs_approval(start, end, occurrences):
    """The three rules the admin gates: the whole working day, over 3 hours,
    or a recurring series."""
    reasons = []
    if is_full_day(start, end):
        # 'fullday' already implies 'long'; naming both would read as two faults.
        reasons.append('fullday')
    elif duration_minutes(start, end) > MAX_MINUTES_WITHOUT_APPROVAL:
        reasons.append('long')
    if occurrences > 1:
        reasons.append('recurring')
    return reasons


def add_days(date_str, delta):
    t = time.strptime(date_str, '%Y-%m-%d')
    return time.strftime('%Y-%m-%d', time.localtime(time.mktime(t) + delta * 86400 + 3600))


def recurrence_dates(start_date, until_date, freq):
    step = 1 if freq == 'daily' else 7
    dates, cursor = [], start_date
    while cursor <= until_date and len(dates) <= MAX_OCCURRENCES:
        dates.append(cursor)
        cursor = add_days(cursor, step)
    return dates


WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']


def weekday_of(date_str):
    """Monday = 0, matching the weekday numbers a schedule stores."""
    return time.strptime(date_str, '%Y-%m-%d').tm_wday


def classes_on(conn, date, room_id=None):
    """Expand the standing timetable into the meetings that fall on one date.

    This is the whole point of the two tables: the rows stay compact and a day's
    meetings are generated on demand, so a term costs one class row plus a
    handful of slots, not fifty bookings. A class with two slots on the same
    weekday — a lecture and a lab — yields both.
    """
    sql = ('SELECT c.*, m.weekday, m.start_time, m.end_time'
           ' FROM class_schedules c JOIN class_meetings m ON m.class_id = c.id'
           ' WHERE c.term_start <= ? AND c.term_end >= ? AND m.weekday = ?')
    args = [date, date, weekday_of(date)]
    if room_id:
        sql += ' AND c.room_id = ?'
        args.append(room_id)
    return conn.execute(sql + ' ORDER BY m.start_time', args).fetchall()


def class_conflict(conn, room_id, date, start, end):
    """The class meeting occupying that slot, if any. A class holds the room
    exactly the way a booking does, so the overlap test is the same one."""
    s, e = to_minutes(start), to_minutes(end)
    for row in classes_on(conn, date, room_id):
        if to_minutes(row['start_time']) < e and to_minutes(row['end_time']) > s:
            return row
    return None


def class_meetings(conn, class_id):
    return conn.execute(
        'SELECT weekday, start_time, end_time FROM class_meetings'
        ' WHERE class_id = ? ORDER BY weekday, start_time', (class_id,)).fetchall()


def class_json(conn, row):
    slots = class_meetings(conn, row['id'])
    return {'id': row['id'], 'roomId': row['room_id'], 'title': row['title'],
            'instructor': row['instructor'],
            'meetings': [{'weekday': m['weekday'], 'startTime': m['start_time'],
                          'endTime': m['end_time']} for m in slots],
            'termStart': row['term_start'], 'termEnd': row['term_end']}


def valid_date(s):
    try:
        time.strptime(s, '%Y-%m-%d')
        return True
    except (ValueError, TypeError):
        return False


def valid_time(s):
    try:
        h, m = s.split(':')[:2]
        return 0 <= int(h) <= 23 and 0 <= int(m) <= 59
    except (ValueError, AttributeError):
        return False


def booking_json(row):
    return {
        'id': row['id'],
        'roomId': row['room_id'],
        'date': row['date'],
        'startTime': row['start_time'],
        'endTime': row['end_time'],
        'purpose': row['purpose'],
        'attendees': row['attendees'],
        'notes': row['notes'],
        'userId': row['user_id'],
        'bookedBy': row['display_name'] if 'display_name' in row.keys() else '',
        'recurringId': row['recurring_id'],
        'status': row['status'],
        'decidedBy': row['decided_by_name'] if 'decided_by_name' in row.keys() else None,
        'decidedAt': row['decided_at'],
        'decisionNote': row['decision_note'],
        'createdAt': row['created_at'],
    }


BOOKING_SELECT = """
SELECT b.*, u.display_name, a.display_name AS decided_by_name
FROM bookings b
JOIN users u ON u.id = b.user_id
LEFT JOIN users a ON a.id = b.decided_by
"""


def find_conflict(conn, room_id, date, start, end, exclude_id=None, exclude_series=None):
    """A slot is taken by anything approved or awaiting approval."""
    sql = (BOOKING_SELECT + " WHERE b.room_id=? AND b.date=? AND b.status IN ('approved','pending')"
           " AND b.start_time < ? AND b.end_time > ?")
    params = [room_id, date, end, start]
    if exclude_id:
        sql += ' AND b.id != ?'
        params.append(exclude_id)
    if exclude_series:
        sql += ' AND (b.recurring_id IS NULL OR b.recurring_id != ?)'
        params.append(exclude_series)
    return conn.execute(sql, params).fetchone()


class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.message = message
        self.status = status


MIN_PASSWORD = 8

# Not a dictionary — a rate-limited login is already the real defence. This is
# the short list of passwords that get tried first, so refusing them costs one
# set lookup and removes the only ones a handful of guesses would ever reach.
COMMON_PASSWORDS = {
    'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
    'qwertyui', 'qwerty123', 'letmein1', 'welcome1', 'iloveyou', 'admin123',
    'abc12345', 'passw0rd', 'p@ssw0rd', 'football', 'baseball', 'sunshine',
    'princess', 'trustno1', 'starwars', 'whatever', 'zaq12wsx', '1qaz2wsx',
    'roombase', 'booking1',
}


def check_password(password, username=''):
    """The rules a new password has to pass. Checked when one is *set* only, so
    an account created under the old six-character floor keeps working."""
    if not isinstance(password, str) or not MIN_PASSWORD <= len(password) <= 200:
        raise ApiError(f'Password must be {MIN_PASSWORD} to 200 characters.')
    if password.lower() in COMMON_PASSWORDS:
        raise ApiError('That password is one of the most commonly used ones. '
                       'Please choose another.')
    if username and password.lower() == username.lower():
        raise ApiError('Your password cannot be the same as your username.')


# ---------------------------------------------------------------- handler

class Handler(BaseHTTPRequestHandler):
    server_version = 'Roombase'
    sys_version = ''                 # do not advertise the Python version
    protocol_version = 'HTTP/1.1'

    def send_security_headers(self):
        """The app serves its own scripts and never frames anything, so it can
        afford a strict policy."""
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'same-origin')
        # script-src stays strict — there is no inline script and no on* handler,
        # so injected markup cannot execute. style-src has to allow inline: the
        # room colours and calendar geometry are written as style attributes.
        self.send_header('Content-Security-Policy',
                         "default-src 'self'; "
                         "script-src 'self'; "
                         "style-src 'self' 'unsafe-inline'; "
                         "font-src 'self'; "
                         "img-src 'self' data:; "
                         "connect-src 'self'; "
                         "object-src 'none'; "
                         "frame-ancestors 'none'; "
                         "base-uri 'none'; "
                         "form-action 'self'")

    def log_message(self, fmt, *args):
        sys.stderr.write('%s  %s\n' % (self.log_date_time_string(), fmt % args))

    def send_error(self, code, message=None, explain=None):
        """Replaces the inherited version, which writes its own headers and so
        never learns about send_security_headers. Without this a 404 — or any
        malformed request http.server rejects on its own — answers with no CSP
        and no nosniff, which is exactly the response an injected URL gets."""
        try:
            short = self.responses[code][0]
        except KeyError:
            short = 'Error'
        self.send_response(code, message or short)
        self.send_header('Connection', 'close')
        self.send_security_headers()
        body = b''
        if code >= 200 and code not in (204, 205, 304):
            body = ('<!doctype html><meta charset="utf-8">'
                    f'<title>{code} {short}</title><h1>{code} {short}</h1>'
                    ).encode('utf-8', 'replace')
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD' and body:
            self.wfile.write(body)

    # -- plumbing ------------------------------------------------

    def send_json(self, payload, status=200, cookie=None):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_security_headers()
        if cookie:
            self.send_header('Set-Cookie', cookie)
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            raise ApiError('Malformed request body.')
        if length < 0:
            raise ApiError('Malformed request body.')
        # Content-Length is the client's claim, not a fact. Without a ceiling a
        # single request can pin the server reading a body that never arrives.
        if length > MAX_BODY_BYTES:
            raise ApiError('Request body is too large.', 413)
        if not length:
            return {}
        body = self.rfile.read(length)
        if len(body) != length:
            raise ApiError('Malformed request body.')
        try:
            data = json.loads(body.decode())
        except (ValueError, UnicodeDecodeError):
            raise ApiError('Malformed request body.')
        if not isinstance(data, dict):
            raise ApiError('Malformed request body.')
        return data

    def session_token(self):
        raw = self.headers.get('Cookie')
        if not raw:
            return None
        jar = http.cookies.SimpleCookie(raw)
        return jar['rb_session'].value if 'rb_session' in jar else None

    def current_user(self, conn):
        token = self.session_token()
        if not token:
            return None
        digest = session_hash(token)
        row = conn.execute(
            'SELECT u.*, s.created_at AS session_started FROM sessions s'
            ' JOIN users u ON u.id = s.user_id WHERE s.token = ?', (digest,)).fetchone()
        if not row:
            return None
        if int(time.time()) - row['session_started'] > SESSION_TTL:
            conn.execute('DELETE FROM sessions WHERE token = ?', (digest,))
            conn.commit()
            return None
        return row

    def require_user(self, conn):
        user = self.current_user(conn)
        if not user:
            raise ApiError('Please sign in.', 401)
        return user

    def require_admin(self, conn):
        user = self.require_user(conn)
        if not user['is_admin']:
            raise ApiError('Administrator access required.', 403)
        return user

    # -- routing -------------------------------------------------

    def do_GET(self):
        path = urlparse(self.path).path
        if path.startswith('/api/'):
            return self.api()
        self.serve_static(path)

    def do_POST(self):
        self.api()

    def do_PUT(self):
        self.api()

    def do_DELETE(self):
        self.api()

    def api(self):
        parsed = urlparse(self.path)
        path, query = parsed.path, parse_qs(parsed.query)
        if not path.startswith('/api/'):
            return self.send_json({'error': 'Not found.'}, 404)
        conn = connect()
        try:
            self.route(conn, path, query)
        except ApiError as exc:
            conn.rollback()
            self.send_json({'error': exc.message}, exc.status)
        except Exception as exc:                       # noqa: BLE001 - report, don't crash the server
            conn.rollback()
            self.log_message('ERROR %s %s -> %r', self.command, path, exc)
            self.send_json({'error': 'Server error.'}, 500)
        finally:
            conn.close()

    def route(self, conn, path, query):
        m = self.command
        if path == '/api/register' and m == 'POST':
            return self.handle_register(conn)
        if path == '/api/login' and m == 'POST':
            return self.handle_login(conn)
        if path == '/api/logout' and m == 'POST':
            return self.handle_logout(conn)
        if path == '/api/password' and m == 'POST':
            return self.handle_change_password(conn)
        if path == '/api/logout-all' and m == 'POST':
            return self.handle_logout_all(conn)
        if path == '/api/me' and m == 'GET':
            return self.handle_me(conn)
        if path == '/api/rooms' and m == 'GET':
            return self.handle_rooms(conn)
        if path == '/api/rooms' and m == 'POST':
            return self.handle_create_room(conn)
        if path.startswith('/api/rooms/') and path.endswith('/active') and m == 'POST':
            return self.handle_set_room_active(conn, path.split('/')[3])
        if path.startswith('/api/rooms/') and m == 'PUT':
            return self.handle_update_room(conn, path.rsplit('/', 1)[1])
        if path.startswith('/api/rooms/') and m == 'DELETE':
            return self.handle_delete_room(conn, path.rsplit('/', 1)[1])
        if path == '/api/classes' and m == 'GET':
            return self.handle_list_classes(conn, query)
        if path == '/api/classes' and m == 'POST':
            return self.handle_create_class(conn)
        if path.startswith('/api/classes/') and m == 'PUT':
            return self.handle_update_class(conn, path.rsplit('/', 1)[1])
        if path.startswith('/api/classes/') and m == 'DELETE':
            return self.handle_delete_class(conn, path.rsplit('/', 1)[1])
        if path == '/api/users' and m == 'GET':
            return self.handle_list_users(conn)
        if path.startswith('/api/users/') and m == 'PUT':
            return self.handle_update_user(conn, path.rsplit('/', 1)[1])
        if path == '/api/bookings' and m == 'GET':
            return self.handle_list_bookings(conn, query)
        if path == '/api/bookings' and m == 'POST':
            return self.handle_create_booking(conn)
        if path.startswith('/api/bookings/') and m == 'PUT':
            return self.handle_update_booking(conn, path.rsplit('/', 1)[1])
        if path.startswith('/api/bookings/') and m == 'DELETE':
            return self.handle_delete_booking(conn, path.rsplit('/', 1)[1], query)
        if path == '/api/approvals' and m == 'GET':
            return self.handle_list_approvals(conn)
        if path == '/api/approvals' and m == 'POST':
            return self.handle_decide(conn)
        raise ApiError('Not found.', 404)

    # -- auth ----------------------------------------------------

    def handle_register(self, conn):
        # Registration is open on purpose, so the ceiling is what stops the
        # users table being filled by whoever can reach the port. Counted per
        # address and charged on every attempt, not only the successful ones.
        keys = register_keys(self.client_address[0])
        blocked = throttle_check(keys)
        if blocked:
            raise ApiError('Too many accounts created from this address. '
                           f'Try again in {blocked // 60 + 1} minutes.', 429)
        throttle_fail(keys)

        data = self.read_json()
        username = str(data.get('username') or '').strip()
        password = data.get('password') or ''
        display = str(data.get('displayName') or '').strip() or username

        if not 3 <= len(username) <= 32:
            raise ApiError('Username must be 3 to 32 characters.')
        if not username.replace('_', '').replace('.', '').replace('-', '').isalnum():
            raise ApiError('Username may only contain letters, numbers, dot, dash and underscore.')
        check_password(password, username)
        if len(display) > 60:
            raise ApiError('Full name must be 60 characters or fewer.')
        if conn.execute('SELECT 1 FROM users WHERE username = ?', (username,)).fetchone():
            raise ApiError('That username is already taken.')

        user_id = create_user(conn, username, password, display)
        self.start_session(conn, user_id, display, username, is_admin=0, status=201)

    def handle_change_password(self, conn):
        """Change your own password. Needs the current one, so a borrowed
        session cannot be used to lock the real owner out of their account."""
        user = self.require_user(conn)
        keys = pwchange_keys(user['id'])
        blocked = throttle_check(keys)
        if blocked:
            raise ApiError('Too many attempts. '
                           f'Try again in {blocked} seconds.', 429)

        data = self.read_json()
        current = data.get('currentPassword') or ''
        new = data.get('newPassword') or ''

        attempt, _ = hash_password(current, user['salt'])
        if not secrets.compare_digest(attempt, user['password_hash']):
            throttle_fail(keys)
            raise ApiError('Your current password is not correct.', 403)

        check_password(new, user['username'])
        if secrets.compare_digest(new, current):
            raise ApiError('That is your current password. Choose a different one.')

        pw_hash, salt = hash_password(new)
        conn.execute('UPDATE users SET password_hash=?, salt=? WHERE id=?',
                     (pw_hash, salt, user['id']))
        # A password change is how you recover from someone else having had your
        # old one, so every other session it may have opened is closed here.
        # The one making the request survives, or you would change your password
        # and be signed out by it.
        keep = session_hash(self.session_token())
        cur = conn.execute('DELETE FROM sessions WHERE user_id=? AND token<>?',
                           (user['id'], keep))
        conn.commit()
        throttle_clear(keys)
        self.send_json({'ok': True, 'signedOut': cur.rowcount})

    def handle_logout_all(self, conn):
        """Close every session except this one — the 'I signed in on a machine
        I no longer trust' button."""
        user = self.require_user(conn)
        keep = session_hash(self.session_token())
        cur = conn.execute('DELETE FROM sessions WHERE user_id=? AND token<>?',
                           (user['id'], keep))
        conn.commit()
        self.send_json({'signedOut': cur.rowcount})

    def handle_login(self, conn):
        data = self.read_json()
        username = (data.get('username') or '').strip()
        password = data.get('password') or ''

        keys = login_keys(username, self.client_address[0])
        blocked = throttle_check(keys)
        if blocked:
            raise ApiError(f'Too many sign-in attempts. Try again in {blocked} seconds.', 429)

        row = conn.execute('SELECT * FROM users WHERE username = ?', (username,)).fetchone()

        # Hash even when the user does not exist. Returning early would answer in
        # microseconds instead of tens of milliseconds, which tells an attacker
        # exactly which usernames are real.
        salt = row['salt'] if row else DUMMY_SALT
        expected = row['password_hash'] if row else DUMMY_HASH
        attempt, _ = hash_password(password, salt)
        if not secrets.compare_digest(attempt, expected) or not row:
            throttle_fail(keys)
            raise ApiError('Incorrect username or password.', 401)

        throttle_clear(keys)
        self.start_session(conn, row['id'], row['display_name'], row['username'], row['is_admin'])

    def start_session(self, conn, user_id, display, username, is_admin, status=200):
        token = secrets.token_urlsafe(32)
        conn.execute('INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)',
                     (session_hash(token), user_id, int(time.time())))
        conn.execute('DELETE FROM sessions WHERE created_at < ?', (int(time.time()) - SESSION_TTL,))
        conn.commit()
        cookie = (f'rb_session={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL}')
        self.send_json({'user': {'id': user_id, 'username': username,
                                 'displayName': display, 'isAdmin': bool(is_admin)}},
                       status, cookie=cookie)

    def handle_logout(self, conn):
        token = self.session_token()
        if token:
            conn.execute('DELETE FROM sessions WHERE token = ?', (session_hash(token),))
            conn.commit()
        self.send_json({'ok': True}, cookie='rb_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0')

    def handle_me(self, conn):
        user = self.current_user(conn)
        if not user:
            return self.send_json({'user': None}, 401)
        pending = conn.execute(
            "SELECT COUNT(DISTINCT COALESCE(recurring_id, id)) c FROM bookings"
            " WHERE status='pending'").fetchone()['c'] if user['is_admin'] else 0
        self.send_json({'user': {'id': user['id'], 'username': user['username'],
                                 'displayName': user['display_name'],
                                 'isAdmin': bool(user['is_admin'])},
                        'pendingCount': pending,
                        'approvalLimitMinutes': MAX_MINUTES_WITHOUT_APPROVAL,
                        'fullDayStart': FULL_DAY_START,
                        'fullDayEnd': FULL_DAY_END})

    # -- data ----------------------------------------------------

    def handle_rooms(self, conn):
        self.require_user(conn)
        rooms = [{'id': r['id'], 'name': r['name'], 'floor': r['floor'],
                  'capacity': r['capacity'],
                  'amenities': [a for a in r['amenities'].split(',') if a],
                  'color': r['color'], 'sort': r['sort'],
                  'active': bool(r['active'])}
                 for r in conn.execute('SELECT * FROM rooms ORDER BY sort, name')]
        self.send_json({'rooms': rooms})

    def handle_list_bookings(self, conn, query):
        """Every live booking, optionally limited to a date window.

        `from` and `to` are both inclusive and both optional. The app asks for
        a recent window on first load and only fetches the whole history when
        someone actually looks at the past, so a workspace three years in does
        not send three years of bookings to draw today's dashboard.
        """
        user = self.require_user(conn)
        # Everyone sees live bookings; you also keep seeing your own rejected ones,
        # so the admin's decision note actually reaches the person who asked.
        sql = BOOKING_SELECT + " WHERE (b.status != 'rejected' OR b.user_id = ?)"
        params = [user['id']]
        for param, op in (('from', '>='), ('to', '<=')):
            value = (query.get(param) or [''])[0]
            if value:
                if not valid_date(value):
                    raise ApiError(f"'{param}' must be a date like 2026-08-29.")
                sql += f' AND b.date {op} ?'
                params.append(value)
        rows = conn.execute(sql + ' ORDER BY b.date, b.start_time', params).fetchall()
        self.send_json({'bookings': [booking_json(r) for r in rows]})

    def validate_slot(self, conn, data, user):
        room_id = data.get('roomId') or ''
        purpose = str(data.get('purpose') or '').strip()
        date = data.get('date') or ''
        start = data.get('startTime') or ''
        end = data.get('endTime') or ''
        room = conn.execute('SELECT name, active FROM rooms WHERE id = ?', (room_id,)).fetchone()
        if not room:
            raise ApiError('Please choose a valid room.')
        # Disabling stops new bookings only; what is already on the books stays,
        # so a booking can still be moved *out* of a disabled room, never into one.
        if not room['active']:
            raise ApiError(f"{room['name']} is out of service and cannot be booked.", 409)
        if not purpose:
            raise ApiError('Please give the booking a title.')
        if not valid_date(date):
            raise ApiError('Please choose a valid date.')
        if not (valid_time(start) and valid_time(end)):
            raise ApiError('Please choose valid start and end times.')
        if to_minutes(end) <= to_minutes(start):
            raise ApiError('End time must be after start time.')
        # The browser only sets a `min` on the date field, which stops past days
        # but not a past hour of today — and no client-side rule binds the API at
        # all. A slot that has already finished cannot be reserved. One still
        # running can: people book the room they are standing in. Admins are
        # exempt so they can enter a meeting that happened but was never booked.
        if not user['is_admin']:
            today = time.strftime('%Y-%m-%d')
            if date < today:
                raise ApiError('That date has already passed.')
            if date == today and to_minutes(end) <= now_minutes():
                raise ApiError('That time slot has already passed today. '
                               'Please choose a later time.')
        if len(purpose) > MAX_TEXT:
            raise ApiError(f'Title must be {MAX_TEXT} characters or fewer.')
        notes = (data.get('notes') or '')
        if not isinstance(notes, str) or len(notes) > MAX_NOTES:
            raise ApiError(f'Notes must be {MAX_NOTES} characters or fewer.')
        try:
            attendees = max(1, int(data.get('attendees') or 1))
        except (TypeError, ValueError):
            raise ApiError('Attendees must be a whole number.')
        return room_id, purpose, date, start, end, attendees, notes.strip()

    def handle_create_booking(self, conn):
        user = self.require_user(conn)
        data = self.read_json()
        # Checking the slot and writing it must be one atomic step. Two requests
        # that both read "free" before either writes would each be told yes, and
        # the room would be double-booked — the one thing the app promises not
        # to do. IMMEDIATE takes the write lock up front, so they queue.
        conn.execute('BEGIN IMMEDIATE')
        room_id, purpose, date, start, end, attendees, notes = self.validate_slot(conn, data, user)

        freq = data.get('recurrence') or 'none'
        dates = [date]
        if freq in ('daily', 'weekly'):
            until = data.get('recurrenceUntil') or ''
            if not valid_date(until):
                raise ApiError('Please choose an end date for the recurring booking.')
            if until < date:
                raise ApiError('Repeat-until date must be on or after the start date.')
            dates = recurrence_dates(date, until, freq)
            if len(dates) > MAX_OCCURRENCES:
                raise ApiError(f'That recurring range is too long (max {MAX_OCCURRENCES} occurrences).')

        for d in dates:
            clash = find_conflict(conn, room_id, d, start, end)
            if clash:
                room = conn.execute('SELECT name FROM rooms WHERE id=?', (room_id,)).fetchone()['name']
                raise ApiError(f'Conflict on {d}: {room} is already booked '
                               f"{clash['start_time']}–{clash['end_time']} by {clash['display_name']}.", 409)
            # A standing class holds the room just as firmly as a booking does.
            klass = class_conflict(conn, room_id, d, start, end)
            if klass:
                raise ApiError(
                    f"Conflict on {d}: {klass['title']} runs "
                    f"{klass['start_time']}–{klass['end_time']} in this room.", 409)

        reasons = needs_approval(start, end, len(dates))
        # The admin is the approver, so their own bookings do not queue behind themselves.
        status = 'approved' if (not reasons or user['is_admin']) else 'pending'
        recurring_id = secrets.token_hex(8) if len(dates) > 1 else None
        now = int(time.time())

        for d in dates:
            conn.execute(
                'INSERT INTO bookings (id, room_id, date, start_time, end_time, purpose, attendees,'
                ' notes, user_id, recurring_id, status, decided_by, decided_at, created_at)'
                ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                (secrets.token_hex(8), room_id, d, start, end, purpose, attendees, notes,
                 user['id'], recurring_id, status,
                 user['id'] if (reasons and user['is_admin']) else None,
                 now if (reasons and user['is_admin']) else None, now))
        conn.commit()
        self.send_json({'status': status, 'count': len(dates), 'reasons': reasons,
                        'recurringId': recurring_id}, 201)

    def handle_update_booking(self, conn, booking_id):
        user = self.require_user(conn)
        conn.execute('BEGIN IMMEDIATE')          # same race as creating one
        row = conn.execute('SELECT * FROM bookings WHERE id = ?', (booking_id,)).fetchone()
        if not row:
            raise ApiError('Booking not found.', 404)
        if row['user_id'] != user['id'] and not user['is_admin']:
            raise ApiError('You can only edit your own bookings.', 403)

        data = self.read_json()
        room_id, purpose, date, start, end, attendees, notes = self.validate_slot(conn, data, user)
        clash = find_conflict(conn, room_id, date, start, end, exclude_id=booking_id)
        if clash:
            room = conn.execute('SELECT name FROM rooms WHERE id=?', (room_id,)).fetchone()['name']
            raise ApiError(f"Conflict: {room} is already booked {clash['start_time']}–"
                           f"{clash['end_time']} by {clash['display_name']}.", 409)
        klass = class_conflict(conn, room_id, date, start, end)
        if klass:
            raise ApiError(f"Conflict: {klass['title']} runs {klass['start_time']}–"
                           f"{klass['end_time']} in this room on {date}.", 409)

        # Re-check the gate: stretching a booking past 3 hours sends it back for approval.
        reasons = needs_approval(start, end, 2 if row['recurring_id'] else 1)
        status = 'approved' if (not reasons or user['is_admin']) else 'pending'
        conn.execute(
            'UPDATE bookings SET room_id=?, date=?, start_time=?, end_time=?, purpose=?,'
            ' attendees=?, notes=?, status=?, decided_by=?, decided_at=?, decision_note=?'
            ' WHERE id=?',
            (room_id, date, start, end, purpose, attendees, notes, status,
             user['id'] if (reasons and user['is_admin']) else None,
             int(time.time()) if (reasons and user['is_admin']) else None, '', booking_id))
        conn.commit()
        self.send_json({'status': status, 'reasons': reasons})

    def handle_delete_booking(self, conn, booking_id, query):
        user = self.require_user(conn)
        row = conn.execute('SELECT * FROM bookings WHERE id = ?', (booking_id,)).fetchone()
        if not row:
            raise ApiError('Booking not found.', 404)
        if row['user_id'] != user['id'] and not user['is_admin']:
            raise ApiError('You can only cancel your own bookings.', 403)

        scope = (query.get('scope') or ['one'])[0]
        if scope == 'series' and row['recurring_id']:
            cur = conn.execute('DELETE FROM bookings WHERE recurring_id = ?', (row['recurring_id'],))
        else:
            cur = conn.execute('DELETE FROM bookings WHERE id = ?', (booking_id,))
        conn.commit()
        self.send_json({'deleted': cur.rowcount})

    # -- approvals -----------------------------------------------

    def handle_list_approvals(self, conn):
        self.require_admin(conn)
        rows = conn.execute(BOOKING_SELECT + " WHERE b.status='pending'"
                            ' ORDER BY b.created_at, b.date, b.start_time').fetchall()
        groups, order = {}, []
        for row in rows:
            key = row['recurring_id'] or row['id']
            if key not in groups:
                order.append(key)
                groups[key] = {'key': key, 'recurringId': row['recurring_id'],
                               'requestedBy': row['display_name'], 'purpose': row['purpose'],
                               'roomId': row['room_id'], 'startTime': row['start_time'],
                               'endTime': row['end_time'], 'notes': row['notes'],
                               'attendees': row['attendees'], 'createdAt': row['created_at'],
                               'durationMinutes': duration_minutes(row['start_time'], row['end_time']),
                               'dates': [], 'ids': []}
            groups[key]['dates'].append(row['date'])
            groups[key]['ids'].append(row['id'])
        for g in groups.values():
            g['reasons'] = needs_approval(g['startTime'], g['endTime'], len(g['ids']))
        self.send_json({'requests': [groups[k] for k in order]})

    def handle_decide(self, conn):
        admin = self.require_admin(conn)
        data = self.read_json()
        action = data.get('action')
        if action not in ('approve', 'reject'):
            raise ApiError("Action must be 'approve' or 'reject'.")
        key = data.get('key') or ''
        note = (data.get('note') or '').strip()

        conn.execute('BEGIN IMMEDIATE')          # approving also claims the slot
        rows = conn.execute(
            "SELECT * FROM bookings WHERE status='pending' AND (recurring_id = ? OR id = ?)",
            (key, key)).fetchall()
        if not rows:
            raise ApiError('That request is no longer pending.', 404)

        if action == 'approve':
            # Someone may have taken the slot while this sat in the queue.
            for row in rows:
                clash = find_conflict(conn, row['room_id'], row['date'], row['start_time'],
                                      row['end_time'], exclude_id=row['id'],
                                      exclude_series=row['recurring_id'])
                if clash and clash['status'] == 'approved':
                    raise ApiError(f"Cannot approve: {row['date']} now clashes with an approved "
                                   f"booking by {clash['display_name']}.", 409)
                # A class may have been timetabled over this while it queued.
                klass = class_conflict(conn, row['room_id'], row['date'],
                                       row['start_time'], row['end_time'])
                if klass:
                    raise ApiError(f"Cannot approve: {klass['title']} now runs "
                                   f"{klass['start_time']}–{klass['end_time']} in that room "
                                   f"on {row['date']}.", 409)

        status = 'approved' if action == 'approve' else 'rejected'
        conn.execute(
            "UPDATE bookings SET status=?, decided_by=?, decided_at=?, decision_note=?"
            " WHERE status='pending' AND (recurring_id = ? OR id = ?)",
            (status, admin['id'], int(time.time()), note, key, key))
        conn.commit()
        self.send_json({'status': status, 'count': len(rows)})

    # -- rooms (admin) -------------------------------------------

    def room_fields(self, data):
        """Validate the editable half of a room. Returns the columns to write."""
        name = str(data.get('name') or '').strip()
        floor = str(data.get('floor') or '').strip()
        if not name:
            raise ApiError('Please give the room a name.')
        if len(name) > 60:
            raise ApiError('Room name must be 60 characters or fewer.')
        if not floor:
            raise ApiError('Please say which floor the room is on.')
        if len(floor) > 40:
            raise ApiError('Floor must be 40 characters or fewer.')

        try:
            capacity = int(data.get('capacity'))
        except (TypeError, ValueError):
            raise ApiError('Capacity must be a whole number.')
        if not 1 <= capacity <= 500:
            raise ApiError('Capacity must be between 1 and 500 people.')

        raw = data.get('amenities')
        parts = raw if isinstance(raw, list) else (raw or '').split(',')
        amenities = []
        for part in parts:
            part = str(part).strip()
            if part and part not in amenities:
                amenities.append(part)

        color = (data.get('color') or '').strip().lower()
        if not (len(color) == 7 and color[0] == '#'
                and all(c in '0123456789abcdef' for c in color[1:])):
            raise ApiError('Colour must be a hex value like #6366f1.')

        try:
            sort = int(data.get('sort') or 0)
        except (TypeError, ValueError):
            raise ApiError('Order must be a whole number.')

        # Absent means "leave it bookable" — the create form need not send it.
        active = 1 if data.get('active', True) else 0

        return name, floor, capacity, ','.join(amenities), color, sort, active

    def room_code(self, conn, data, name):
        """The primary key. Taken from the admin, or slugged from the room name."""
        typed = (data.get('id') or '').strip().lower()
        if typed:
            if not 2 <= len(typed) <= 24:
                raise ApiError('The room code must be 2 to 24 characters.')
            if not typed.replace('-', '').replace('_', '').isalnum():
                raise ApiError('The room code may only contain letters, numbers, '
                               'dash and underscore.')
            if conn.execute('SELECT 1 FROM rooms WHERE id=?', (typed,)).fetchone():
                raise ApiError(f"The room code '{typed}' is already in use.")
            return typed

        # Derived from the name, so the admin never has to invent one. A name
        # too short or too symbolic to slug still gets a usable code.
        slug = ''.join(c if c.isalnum() else '-' for c in name.lower())
        slug = '-'.join(p for p in slug.split('-') if p)[:24]
        base = slug if len(slug) >= 2 else 'room'
        code, n = base, 2
        while conn.execute('SELECT 1 FROM rooms WHERE id=?', (code,)).fetchone():
            code = f'{base[:21]}-{n}'
            n += 1
        return code

    def handle_create_room(self, conn):
        self.require_admin(conn)
        data = self.read_json()
        name, floor, capacity, amenities, color, sort, active = self.room_fields(data)
        code = self.room_code(conn, data, name)
        if not sort:
            sort = (conn.execute('SELECT COALESCE(MAX(sort), 0) m FROM rooms').fetchone()['m']) + 1
        conn.execute('INSERT INTO rooms (id,name,floor,capacity,amenities,color,sort,active)'
                     ' VALUES (?,?,?,?,?,?,?,?)',
                     (code, name, floor, capacity, amenities, color, sort, active))
        conn.commit()
        self.send_json({'id': code, 'name': name}, 201)

    def handle_update_room(self, conn, room_id):
        self.require_admin(conn)
        row = conn.execute('SELECT * FROM rooms WHERE id=?', (room_id,)).fetchone()
        if not row:
            raise ApiError('Room not found.', 404)
        # The code is the key every existing booking points at, so it never changes.
        data = self.read_json()
        # An edit that says nothing about `active` must not silently re-enable
        # a disabled room, so the stored value is the default here.
        data.setdefault('active', bool(row['active']))
        name, floor, capacity, amenities, color, sort, active = self.room_fields(data)
        conn.execute('UPDATE rooms SET name=?, floor=?, capacity=?, amenities=?, color=?,'
                     ' sort=?, active=? WHERE id=?',
                     (name, floor, capacity, amenities, color, sort, active, room_id))
        conn.commit()
        self.send_json({'id': room_id, 'name': name, 'active': bool(active)})

    def handle_set_room_active(self, conn, room_id):
        """Take a room out of service, or put it back.

        A one-click switch, so the admin does not have to reopen the whole room
        form to close a room for maintenance.
        """
        self.require_admin(conn)
        row = conn.execute('SELECT * FROM rooms WHERE id=?', (room_id,)).fetchone()
        if not row:
            raise ApiError('Room not found.', 404)
        active = 1 if self.read_json().get('active', True) else 0

        if not active and conn.execute(
                'SELECT COUNT(*) c FROM rooms WHERE active=1 AND id<>?',
                (room_id,)).fetchone()['c'] == 0:
            raise ApiError('This is the last room open for booking. '
                           'Enable another one before closing it.')

        conn.execute('UPDATE rooms SET active=? WHERE id=?', (active, room_id))
        conn.commit()

        # Existing bookings are left alone — disabling is about what may be
        # booked next, not about erasing what was already agreed. The counts go
        # back so the admin can see what is still standing in a closed room.
        today = time.strftime('%Y-%m-%d')
        upcoming = conn.execute(
            "SELECT COUNT(*) c FROM bookings WHERE room_id=? AND date>=?"
            " AND status<>'rejected'", (room_id, today)).fetchone()['c']
        pending = conn.execute(
            "SELECT COUNT(*) c FROM bookings WHERE room_id=? AND date>=?"
            " AND status='pending'", (room_id, today)).fetchone()['c']
        self.send_json({'id': room_id, 'name': row['name'], 'active': bool(active),
                        'upcoming': upcoming, 'pending': pending})

    def handle_delete_room(self, conn, room_id):
        self.require_admin(conn)
        row = conn.execute('SELECT * FROM rooms WHERE id=?', (room_id,)).fetchone()
        if not row:
            raise ApiError('Room not found.', 404)
        if conn.execute('SELECT COUNT(*) c FROM rooms').fetchone()['c'] <= 1:
            raise ApiError('This is the only room. Add another one before removing it.')
        # Bookings reference the room, so deleting under them would orphan history.
        held = conn.execute('SELECT COUNT(*) c FROM bookings WHERE room_id=?',
                            (room_id,)).fetchone()['c']
        if held:
            raise ApiError(f"{row['name']} still has {held} booking"
                           f"{'' if held == 1 else 's'}. Cancel those first.", 409)
        timetabled = conn.execute('SELECT COUNT(*) c FROM class_schedules WHERE room_id=?',
                                  (room_id,)).fetchone()['c']
        if timetabled:
            raise ApiError(f"{row['name']} still has {timetabled} class"
                           f"{'' if timetabled == 1 else 'es'} on its timetable. "
                           'Remove those first.', 409)
        conn.execute('DELETE FROM rooms WHERE id=?', (room_id,))
        conn.commit()
        self.send_json({'deleted': room_id})

    # -- class timetable -----------------------------------------

    def class_fields(self, conn, data, class_id=None):
        room_id = data.get('roomId') or ''
        room = conn.execute('SELECT name, active FROM rooms WHERE id=?', (room_id,)).fetchone()
        if not room:
            raise ApiError('Please choose a valid room.')
        # Same rule as a booking: a closed room takes nothing new. Classes
        # already on a room's timetable when it closes are left alone.
        if not room['active'] and room_id != (
                conn.execute('SELECT room_id FROM class_schedules WHERE id=?',
                             (class_id,)).fetchone() or {'room_id': None})['room_id']:
            raise ApiError(f"{room['name']} is out of service and cannot take a class.", 409)

        title = str(data.get('title') or '').strip()
        if not title:
            raise ApiError('Please give the class a title.')
        if len(title) > 80:
            raise ApiError('Class title must be 80 characters or fewer.')

        # Each meeting carries its own day and hours: a class is rarely at the
        # same time all week.
        slots = []
        for raw in (data.get('meetings') or []):
            try:
                day = int(raw.get('weekday'))
            except (TypeError, ValueError, AttributeError):
                raise ApiError('Each meeting needs a day of the week.')
            if not 0 <= day <= 6:
                raise ApiError('Each meeting needs a day of the week.')
            start = raw.get('startTime') or ''
            end = raw.get('endTime') or ''
            if not (valid_time(start) and valid_time(end)):
                raise ApiError(f'{WEEKDAY_NAMES[day]}: please choose valid start and end times.')
            if to_minutes(end) <= to_minutes(start):
                raise ApiError(f'{WEEKDAY_NAMES[day]}: end time must be after start time.')
            slots.append((day, start, end))

        if not slots:
            raise ApiError('Please add at least one meeting time.')

        # Two slots of the same class must not sit on top of each other.
        slots.sort()
        for a, b in zip(slots, slots[1:]):
            if a[0] == b[0] and to_minutes(a[2]) > to_minutes(b[1]):
                raise ApiError(f'{WEEKDAY_NAMES[a[0]]}: two meetings of this class overlap.')

        term_start = data.get('termStart') or ''
        term_end = data.get('termEnd') or ''
        if not (valid_date(term_start) and valid_date(term_end)):
            raise ApiError('Please choose valid term start and end dates.')
        if term_end < term_start:
            raise ApiError('The term must end on or after it starts.')

        instructor = str(data.get('instructor') or '').strip()
        if len(instructor) > 60:
            raise ApiError('Instructor name must be 60 characters or fewer.')

        # Two classes cannot hold the same room at the same time. That now has to
        # be checked slot against slot, since each meeting has its own hours.
        others = conn.execute(
            'SELECT c.title, m.weekday, m.start_time, m.end_time'
            ' FROM class_schedules c JOIN class_meetings m ON m.class_id = c.id'
            ' WHERE c.room_id = ? AND c.id IS NOT ?'
            ' AND NOT (c.term_start > ? OR c.term_end < ?)',
            (room_id, class_id, term_end, term_start)).fetchall()
        for day, start, end in slots:
            for other in others:
                if other['weekday'] != day:
                    continue
                if to_minutes(other['start_time']) < to_minutes(end) and \
                   to_minutes(other['end_time']) > to_minutes(start):
                    raise ApiError(
                        f"{room['name']} already holds {other['title']} on "
                        f"{WEEKDAY_NAMES[day]} {other['start_time']}–{other['end_time']}.", 409)

        return room_id, title, instructor, slots, term_start, term_end

    def clashing_bookings(self, conn, room_id, slots, term_start, term_end):
        """Bookings already standing where a new class wants to meet.

        The class is not allowed to silently evict them, so they are counted and
        handed back for the admin to deal with. Each slot is matched on its own
        day and hours.
        """
        rows = conn.execute(
            "SELECT b.*, u.display_name FROM bookings b JOIN users u ON u.id = b.user_id"
            " WHERE b.room_id=? AND b.date BETWEEN ? AND ? AND b.status != 'rejected'",
            (room_id, term_start, term_end)).fetchall()
        hits = []
        for r in rows:
            wd = weekday_of(r['date'])
            for day, start, end in slots:
                if day != wd:
                    continue
                if to_minutes(r['start_time']) < to_minutes(end) and \
                   to_minutes(r['end_time']) > to_minutes(start):
                    hits.append(r)
                    break
        return hits

    def handle_list_classes(self, conn, query):
        """The timetable itself, and — when a date is asked for — the meetings
        that fall on it, so the calendar does not have to know the expansion rule."""
        self.require_user(conn)
        rows = conn.execute('SELECT * FROM class_schedules ORDER BY title').fetchall()
        out = {'classes': [class_json(conn, r) for r in rows]}
        date = (query.get('date') or [''])[0]
        if valid_date(date):
            out['date'] = date
            out['meetings'] = [
                {'classId': r['id'], 'roomId': r['room_id'], 'title': r['title'],
                 'instructor': r['instructor'], 'date': date,
                 'startTime': r['start_time'], 'endTime': r['end_time']}
                for r in classes_on(conn, date)]
        self.send_json(out)

    def write_meetings(self, conn, class_id, slots):
        """Slots are replaced wholesale rather than diffed — an edit says what
        the timetable is now, and there is nothing else pointing at a slot id."""
        conn.execute('DELETE FROM class_meetings WHERE class_id = ?', (class_id,))
        conn.executemany(
            'INSERT INTO class_meetings (class_id, weekday, start_time, end_time)'
            ' VALUES (?,?,?,?)',
            [(class_id, day, start, end) for day, start, end in slots])

    def handle_create_class(self, conn):
        self.require_admin(conn)
        data = self.read_json()
        room_id, title, instructor, slots, term_start, term_end = \
            self.class_fields(conn, data)

        clashes = self.clashing_bookings(conn, room_id, slots, term_start, term_end)
        if clashes and not data.get('force'):
            raise ApiError(
                f"{len(clashes)} existing booking{'' if len(clashes) == 1 else 's'} "
                f"already {'sits' if len(clashes) == 1 else 'sit'} inside those hours. "
                'Cancel them, or confirm to schedule the class anyway and leave '
                'them in place.', 409)

        class_id = secrets.token_hex(8)
        conn.execute(
            'INSERT INTO class_schedules (id, room_id, title, instructor,'
            ' term_start, term_end, created_at) VALUES (?,?,?,?,?,?,?)',
            (class_id, room_id, title, instructor, term_start, term_end, int(time.time())))
        self.write_meetings(conn, class_id, slots)
        conn.commit()
        self.send_json({'id': class_id, 'title': title, 'clashes': len(clashes)}, 201)

    def handle_update_class(self, conn, class_id):
        self.require_admin(conn)
        if not conn.execute('SELECT 1 FROM class_schedules WHERE id=?', (class_id,)).fetchone():
            raise ApiError('Class not found.', 404)
        data = self.read_json()
        room_id, title, instructor, slots, term_start, term_end = \
            self.class_fields(conn, data, class_id)

        clashes = self.clashing_bookings(conn, room_id, slots, term_start, term_end)
        if clashes and not data.get('force'):
            raise ApiError(
                f"{len(clashes)} existing booking{'' if len(clashes) == 1 else 's'} "
                f"already {'sits' if len(clashes) == 1 else 'sit'} inside the new hours. "
                'Cancel them, or confirm to move the class anyway and leave '
                'them in place.', 409)

        conn.execute(
            'UPDATE class_schedules SET room_id=?, title=?, instructor=?,'
            ' term_start=?, term_end=? WHERE id=?',
            (room_id, title, instructor, term_start, term_end, class_id))
        self.write_meetings(conn, class_id, slots)
        conn.commit()
        self.send_json({'id': class_id, 'title': title, 'clashes': len(clashes)})

    def handle_delete_class(self, conn, class_id):
        self.require_admin(conn)
        row = conn.execute('SELECT * FROM class_schedules WHERE id=?', (class_id,)).fetchone()
        if not row:
            raise ApiError('Class not found.', 404)
        conn.execute('DELETE FROM class_schedules WHERE id=?', (class_id,))
        conn.commit()
        self.send_json({'deleted': class_id, 'title': row['title']})

    # -- users (admin) -------------------------------------------

    def handle_list_users(self, conn):
        self.require_admin(conn)
        rows = conn.execute(
            'SELECT u.id, u.username, u.display_name, u.is_admin, u.created_at,'
            ' (SELECT COUNT(*) FROM bookings b WHERE b.user_id = u.id) AS bookings,'
            " (SELECT COUNT(*) FROM bookings b WHERE b.user_id = u.id AND b.status = 'pending')"
            '   AS pending'
            ' FROM users u ORDER BY u.is_admin DESC, u.display_name COLLATE NOCASE').fetchall()
        self.send_json({
            'users': [{'id': r['id'], 'username': r['username'],
                       'displayName': r['display_name'], 'isAdmin': bool(r['is_admin']),
                       'createdAt': r['created_at'], 'bookingCount': r['bookings'],
                       'pendingCount': r['pending']} for r in rows],
            'adminCount': sum(1 for r in rows if r['is_admin'])})

    def handle_update_user(self, conn, raw_id):
        admin = self.require_admin(conn)
        try:
            user_id = int(raw_id)
        except ValueError:
            raise ApiError('User not found.', 404)
        row = conn.execute('SELECT * FROM users WHERE id=?', (user_id,)).fetchone()
        if not row:
            raise ApiError('User not found.', 404)

        data = self.read_json()
        if 'isAdmin' not in data:
            raise ApiError('Nothing to change.')
        make_admin = 1 if data.get('isAdmin') else 0
        if make_admin == row['is_admin']:
            # Already in that role. Nothing to guard, nothing to write.
            return self.send_json({'id': user_id, 'displayName': row['display_name'],
                                   'isAdmin': bool(make_admin), 'changed': False})

        if not make_admin:
            # Two locks, so the workspace can never be left with nobody to approve.
            if row['id'] == admin['id']:
                raise ApiError('You cannot remove your own administrator access. '
                               'Ask another administrator to do it.')
            if conn.execute('SELECT COUNT(*) c FROM users WHERE is_admin=1').fetchone()['c'] <= 1:
                raise ApiError('This is the only administrator. Promote someone else first.')

        conn.execute('UPDATE users SET is_admin=? WHERE id=?', (make_admin, user_id))
        conn.commit()
        self.send_json({'id': user_id, 'displayName': row['display_name'],
                        'isAdmin': bool(make_admin), 'changed': True})

    # -- static files --------------------------------------------

    def serve_static(self, path):
        # Everything servable lives under static/. Anything that resolves
        # outside it — the database, the source, a ../ climb — is a 404.
        rel = PAGES.get(path, path.lstrip('/'))
        # realpath, not normpath: normpath collapses a ../ climb textually but
        # cannot see through a symlink, so a link planted under static/ would
        # still pass the prefix test and serve whatever it points at.
        root = os.path.realpath(STATIC_DIR)
        full = os.path.realpath(os.path.join(STATIC_DIR, rel))
        if not full.startswith(root + os.sep) or not os.path.isfile(full):
            self.send_error(404, 'Not found')
            return
        ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
        with open(full, 'rb') as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-cache')
        self.send_security_headers()
        self.end_headers()
        self.wfile.write(body)


PROMPT = object()          # --reset-admin with no value: ask, do not read argv


def main():
    ap = argparse.ArgumentParser(description='Roombase room booking server')
    ap.add_argument('--port', type=int, default=8000)
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--reset-admin', nargs='?', const=PROMPT, metavar='PASSWORD',
                    help="set the 'admin' account password and exit; give no "
                         'value to be prompted for it instead of putting it in argv')
    args = ap.parse_args()

    if args.reset_admin:
        # A password passed as an argument is kept in the shell history and is
        # visible in `ps` to every user on the machine for as long as the
        # command runs. Prompting is the default for that reason; the argument
        # form stays for scripts that already rely on it.
        password = args.reset_admin
        if password is PROMPT:
            password = getpass.getpass('New password for admin: ')
            if password != getpass.getpass('Repeat it: '):
                print('Those did not match. Nothing was changed.')
                return
        try:
            check_password(password, 'admin')
        except ApiError as exc:
            print(exc.message)
            return

        init_db(announce=False)
        conn = connect()
        pw_hash, salt = hash_password(password)
        cur = conn.execute("UPDATE users SET password_hash=?, salt=? WHERE username='admin'",
                           (pw_hash, salt))
        conn.execute("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username='admin')")
        conn.commit()
        conn.close()
        print('Admin password updated.' if cur.rowcount else "No 'admin' account found.")
        return

    print('Roombase')
    init_db()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f'  Serving http://{args.host}:{args.port}  (Ctrl+C to stop)')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n  Stopped.')
        server.server_close()


if __name__ == '__main__':
    main()
