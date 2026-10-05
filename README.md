# Roombase

A room booking app with a real database, user accounts, and an administrator
who signs off on the bookings that need a second pair of eyes.

Runs on the Python 3 standard library alone — `http.server` and `sqlite3`.
There is nothing to `pip install`, and nothing is fetched from the internet at
runtime: the fonts ship with the app, so it looks the same on a machine that has
never been online.

---

## Start, stop, status

**Start it (foreground — Ctrl+C stops it):**

```bash
cd "/home/royjohn/Desktop/Room Booking"
python3 server.py
```

Then open <http://127.0.0.1:8000> in your browser.

**Start it in the background:**

```bash
cd "/home/royjohn/Desktop/Room Booking"
nohup python3 server.py > run/roombase.log 2>&1 &
echo $! > run/roombase.pid
```

**Check it is running:**

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8000/login.html
# 200 = running.  000 = not running.
```

**Stop the background server:**

```bash
kill $(cat "/home/royjohn/Desktop/Room Booking/run/roombase.pid")
rm -f "/home/royjohn/Desktop/Room Booking/run/roombase.pid"
```

**Other options:**

```bash
python3 server.py --port 9000         # serve on a different port
python3 server.py --host 0.0.0.0      # let other machines on the LAN reach it
python3 server.py --reset-admin           # change the admin password (prompts for it)
python3 server.py --reset-admin hunter2   # ...or pass it directly, for scripts
```

Prefer the prompting form. A password typed as an argument is written to your
shell history and is visible in `ps` to every user on the machine while the
command runs.

---

## Signing in

The first run creates `data/roombase.db` and one administrator account,
`admin`, with a **randomly generated password printed once to the console**:

```
  Created the administrator account.
    username: admin
    password: 7Kd2-vQx9LmT
  Write this down now — it is shown once and cannot be recovered.
```

There is no shipped default password, and the credentials are never displayed
in the browser. If you lose it, set a new one:

```bash
python3 server.py --reset-admin      # asks for the new password, twice
```

Everyone else signs up themselves on the login page ("Create account"). New
accounts are ordinary members. Any administrator can promote a member from the
**People** view — see *Administration* below.

### Your account

Click your own name in the top right to open **Your account**. From there you can:

- **Change your password.** It asks for the current one first, so a session
  someone else has borrowed cannot be used to lock you out of your own account.
  Changing it signs out every *other* session you have open.
- **Sign out everywhere else** — closes every session but the one you are using,
  for when you have signed in on a machine you no longer trust.

This applies to the administrator too; `--reset-admin` is now only needed when
nobody can sign in at all.

### How sign-in is protected

- Passwords are stored as PBKDF2-SHA256 hashes (200,000 rounds) with a random
  per-user salt — never as plain text, and compared with `secrets.compare_digest`.
- A password must be at least 8 characters, and may not be your username or one
  of the few dozen passwords that get guessed first. Checked whenever a password
  is *set*, so an older account is never locked out by the rule arriving.
- A failed sign-in costs the same whether or not the username exists: the server
  hashes against a dummy salt for unknown users, so response time does not reveal
  which accounts are real.
- Sign-in attempts are rate limited — 8 failures per username and 50 per client
  address in a 5-minute window, after which the attempt is refused with `429`.
  The per-address ceiling is deliberately loose so a shared address or proxy
  cannot lock out a whole office.
- Sessions are `HttpOnly`, `SameSite=Lax` cookies holding a 256-bit random token,
  expiring after 14 days. `SameSite=Lax` is what blocks cross-site request forgery.
- The database stores only the **SHA-256 of that token**, never the token itself,
  so a copy of `roombase.db` yields no usable cookie. (No salt and no stretching:
  the token is full-entropy random, not a guessable secret.)
- Creating an account is rate limited too — 5 per client address per hour.
  Registration is open by design, which is exactly why it needs a ceiling.

The cookie is **not** marked `Secure`, because the server speaks plain HTTP. On a
trusted LAN that is fine. Do not expose this to the internet with `--host 0.0.0.0`
without putting HTTPS in front of it.

---

## Administration

Administrators see two extra places in the sidebar. Everything here is enforced
on the server, so a member cannot reach it by other means.

### People

**People** lists everyone with an account: their role, how many bookings they
have made, and when they joined. Each row has one button that says exactly what
it will do — *Make administrator* or *Make member*.

An administrator can approve bookings, add and edit rooms, and promote or demote
anyone in this list.

Two demotions are refused, so the app can never be left with nobody in charge:

| Attempt | Result |
|---------|--------|
| Removing your **own** administrator access | Refused — ask another administrator to do it |
| Removing the **last** administrator | Refused — promote someone else first |

The button is disabled with an explanation in those two cases, and the server
refuses them again if they are somehow attempted anyway.

A role change takes effect on the person's next request. If they have the app
open, their sidebar updates within a minute and they are told what changed.

### Rooms

Administrators get **Add room** on the Rooms view, and a pencil button on every
room card.

| Field | Notes |
|-------|-------|
| Room name | Shown everywhere. Required |
| Room code | The database key. Built from the name if you leave it blank |
| Floor | Required |
| Seats | 1–500 |
| Order | Where the room sits in lists and calendar columns |
| Amenities | Comma separated |
| Colour | The room's colour on the calendar and its keyplate |

The **room code cannot be changed after the room is created** — every booking
points at it, so renaming a room is safe but re-coding one would orphan its
history. The name, floor, capacity, amenities and colour can all be edited
freely at any time.

A room is identified visually by its **keyplate** — the room code set in mono
against a bar of the room's colour. There are no emoji: the code is what is
written on the actual door, and it stays legible at any size and in any font.

Deleting a room is refused while any booking still references it; the message
says how many. The last remaining room cannot be deleted either.

---

## What needs approval

A booking is confirmed instantly **unless** it trips one of three rules:

| Rule | Result |
|------|--------|
| **Full day** — the whole working day, 08:00–20:00 | Held as *pending* |
| Longer than **3 hours** (more than 180 minutes) | Held as *pending* |
| **Recurring** — any daily or weekly series | Held as *pending*, the whole series together |

Everything else — a 30-minute stand-up, a 2-hour workshop, an exactly-3-hour
session — is booked immediately with no admin involvement.

**Full day** is the *Book the full day* tick-box on the booking form. It fills in
08:00–20:00 and locks the time fields, so what is being reserved stays on screen
rather than hiding behind a flag. The rule is written against the hours, not the
tick-box, so booking 08:00–20:00 by hand is the same request and goes to an admin
just the same. A full-day booking reports *full-day* as its reason rather than
also reporting *longer than 3 hours* — one fault, not two.

The person booking sees the warning *before* they submit, so a pending result
is never a surprise.

Admins are the approvers, so their own bookings never queue behind themselves —
a full-day booking made by an admin is approved the moment it is made.

## Booking in the past

A slot that has **already finished** cannot be booked. The form refuses it and so
does the API, which matters because the date field's `min` attribute only ever
stopped past *days* — it could not express "earlier today", and it bound nothing
outside the browser.

- A slot **still running** is bookable: people book the room they are standing in.
- **Admins are exempt**, so a meeting that happened but was never booked can still
  be entered into the record after the fact.

### How it flows

1. A member requests a 5-hour boardroom slot, or a stand-up every Monday.
2. The booking is saved with status `pending` and **holds the slot**, so nobody
   else can take it while it waits.
3. The admin sees it under **Approvals**, with a badge in the sidebar showing
   how many requests are waiting.
4. The admin approves or declines. A recurring series is decided in one click —
   all of its dates at once.
5. A decline can carry a short reason, and the requester sees it on their own
   booking card.

The admin's own bookings skip the queue — they are the approver, so there is
nobody for them to wait on.

---

## The database

Everything lives in `roombase.db` (SQLite) next to `server.py`.

| Table | Holds |
|-------|-------|
| `users` | accounts, salted password hashes, the admin flag |
| `sessions` | login cookies |
| `rooms` | the bookable rooms, their capacity, amenities and whether they are open |
| `bookings` | every booking, its approval status and who decided it |
| `class_schedules` | the standing timetable — one row per class, not per meeting |
| `class_meetings` | when each class meets: a day and its own hours, one row per slot |

Rooms are seeded on first run. After that, add and edit them from the **Rooms**
view while signed in as an administrator — there is no need to touch the
database by hand.

### Regular classes

Classrooms run the same class week after week for a whole term. Booking those
as ordinary bookings would bury everything else: a Mon/Wed/Fri class across a
16-week term is **48 rows**, which is 48 blocks in the calendar and 48 lines in
All Bookings — and past the 60-occurrence cap on recurring bookings anyway.

So a class is not a booking. It is stored **once**, as the rule that generates
its meetings:

| | |
|---|---|
| Room | Conference Room B |
| Class | Operating Systems — Dr Iyer |
| Term | 2026-08-01 → 2026-12-15 |
| Meets | Mon 10:00–11:00 |
| | Wed 14:00–15:30 |
| | Fri 08:00–09:00 |

**Each meeting carries its own day and hours** — a class rarely runs at the same
time all week, and the Monday lecture, the Wednesday double period and the
Friday early slot are three different things. A class may also meet twice on one
day: a lecture in the morning and a lab in the afternoon.

That one class plus its three slots replaces 48 bookings. The meetings are
worked out only when a day is actually drawn, so each day resolves to its own
hours: 14:30 in that room is refused on a Wednesday and free on a Monday.

Manage the timetable from the **Classes** view (administrators only). What a
class does:

- **holds its room** for its hours, on its days, for the length of its term. A
  booking that overlaps one is refused with a `409` naming the class — for
  members and administrators alike, on single and recurring bookings, and again
  at approval time in case a class was timetabled while a request sat in the
  queue;
- **stays out of the bookings list entirely.** All Bookings and My Bookings
  are ad-hoc requests only;
- **is drawn in the calendar as a hatched band behind the booking blocks** —
  visible as the fixed shape of the day, but not competing with the entries
  people actually click;
- **expires with its term.** No cleanup: once `termEnd` passes, the class stops
  appearing and stops holding the room.

Scheduling a class over bookings that already exist is refused; confirm and the
class is created with those bookings left standing, so nothing is silently
evicted. Cancel them yourself if the room really is not available.

A room cannot be deleted while classes reference it, and a room that is out of
service cannot take a new class.

### Taking a room out of service

An administrator can close a room for booking without deleting it — for
maintenance, a broken projector, a room lent to someone else for a week. On the
**Rooms** view each card carries a **Disable** / **Enable** button, and the room
form has an **Open for booking** checkbox.

A closed room:

- takes no new bookings, and no existing booking can be moved into it — the
  server refuses either with a `409`, so this holds even for an administrator
  and even against a direct API call;
- **keeps the bookings it already has.** Disabling is about what may be booked
  next, not about cancelling what was already agreed. Anything still standing in
  the room has to be cancelled separately, and the app tells you how many there
  are when you close it;
- stays visible everywhere — greyed out on the Rooms view, hatched in the
  calendar, listed as *out of service* in the booking form — rather than
  disappearing, so people can see the room exists and is shut;
- drops out of the "rooms free now" count on the dashboard, because it is not
  free, it is closed.

The last open room cannot be closed; enable another one first.

**Back up** by copying the one file:

```bash
cp data/roombase.db "data/roombase-backup-$(date +%F).db"
```

**Start over** by deleting it — the next run rebuilds the schema, the rooms and
the admin account:

```bash
rm data/roombase.db
```

---

## Files

| File | What it is |
|------|------------|
| `server.py` | the whole backend: database, login, approval rules, JSON API |
| `static/html/login.html` | sign in / create account |
| `static/html/index.html` | the app shell |
| `static/js/login.js` | the sign-in / register form |
| `static/js/script.js` | the app: dashboard, calendar, rooms, bookings, approvals, people |
| `static/css/style.css` | all styling — the light "vellum" and dark "blueprint" themes |
| `static/fonts/` | Archivo and IBM Plex, bundled as woff2 with their `@font-face` rules |
| `data/roombase.db` | the database (created on first run — not in version control) |
| `run/` | the log and pid file of a backgrounded server |

Everything under `static/` is served; nothing outside it is. The pages keep
their flat URLs — `/login.html` and `/index.html` — so the folders are an
arrangement on disk only, invisible from the browser.

---

## Reading the lists

Two things used to bury these views: a recurring series arrived as one row per
date, and All Bookings opened on every booking ever made.

**A series is one entry.** A weekly meeting booked across two months is nine
bookings in the database but a single row in the list, showing its cadence, its
date range, and how many dates are still to come. **Show dates** expands it to
the individual occurrences, each still editable and cancellable on its own; the
trash button on the series row cancels the whole thing after confirming.

**All Bookings opens on what is still to come.** The scope selector offers
Upcoming (the default), Today, Next 7 days, Past and All time, alongside the
existing room, date, mine-only and search filters. A count above the list says
how many entries you are looking at, how many bookings they represent, and how
many series were collapsed.

**Both lists are broken up by day**, so a long stretch is scannable rather than
one unbroken run of cards. A series is filed under the date it next occurs.

## Keyboard and screen readers

Everything is reachable without a mouse.

- **Dialogs trap focus.** Opening one moves focus into it, Tab cycles within it
  rather than wandering to the page behind, Escape closes the topmost one, and
  focus returns to whatever opened it.
- **Destructive dialogs open on the safe button.** Pressing Enter the moment a
  "Delete room?" appears cancels it; it never deletes.
- **Nothing is a bare icon.** Every icon-only button carries a name that says
  which thing it acts on — *Cancel Journal club on Tue, Sep 1*, not *Cancel*.
- **Toasts and errors are announced**, through live regions rather than only
  appearing on screen.

Confirmations are the app's own dialogs, not `window.confirm`. That matters
beyond looks: a question with three answers — cancel this date, cancel the whole
series, or cancel nothing — cannot be asked with the two buttons the browser
gives you.

## How much is loaded

The bookings list is fetched as a **90-day window plus everything still to come**,
not the entire history. Looking at *Past* or *All time*, or scrolling the
calendar back before the window, quietly pulls the rest in and redraws. Nothing
is hidden — a view renders with what is loaded and fills in when the rest lands,
so the worst case is a list that completes a moment later.

## The calendar day

The calendar draws **all 24 hours** and opens on the **working day, 8 AM to 8 PM**.
Hours outside that are a scroll away, up to midnight at either end — never
missing. Before this, the grid was built for 7 AM–9 PM only and any booking
wholly outside those hours was silently dropped from the drawing while still
sitting in the database.

The scroll position is kept when the calendar redraws on refresh or when the day
changes, so a periodic refresh cannot yank the view back to 8 AM while it is
being read. Only the first draw of a session snaps to the working day.

## The availability panel

The dashboard panel gives each room the whole working day as a bar rather than a
line of text. Bookings are solid, classes are hatched — the same language the
calendar uses — and a red line marks the current time. The words beside it say
what changes next (*Free at 3:00 PM*, *Free for 2h 15m*, *Free rest of day*);
the bar says how the rest of the day looks, so "busy for ten minutes" and "busy
all afternoon" no longer read identically. The panel header counts how many
rooms are free right now.

---

## Security notes

What the server does, and what it deliberately does not:

| Concern | How it is handled |
|---|---|
| SQL injection | Every query is parameterised; no string-built SQL anywhere |
| Cross-site scripting | All values are escaped on render, quotes included, so a value cannot break out of an HTML attribute. CSP forbids inline and third-party script |
| Cross-site request forgery | `SameSite=Lax` session cookie; state-changing calls are POST/PUT/DELETE |
| Path traversal | Static files are resolved with `realpath` and must land under `static/`; anything outside it is a 404 — including through a symlink, so the database and the source are unreachable over HTTP |
| Brute force | Login rate limited per username and per address; registration and password changes are limited too |
| Stolen session tokens | The `sessions` table holds only the SHA-256 of each token, so a leaked database cannot be turned into a valid cookie |
| Lost or shared passwords | Anyone can change their own password and close every other session from **Your account** |
| Username enumeration | Failed logins take the same time whether or not the account exists |
| Request flooding | Bodies over 256 KB are refused before being read; every free-text field has a length ceiling |
| Double booking | The conflict check and the write happen inside one `BEGIN IMMEDIATE` transaction, so two simultaneous requests for one slot cannot both succeed |
| Privilege escalation | Every admin route re-reads the role from the database per request; an admin cannot demote themselves or the last remaining admin |
| Error disclosure | Unexpected exceptions log server-side and return a bare `Server error.` |
| Header stripping on errors | 404s and malformed requests carry the same CSP and `nosniff` headers as any other response |
| Third-party requests | The app loads nothing from any other origin: fonts are served from `static/fonts/`, and the CSP names only `'self'` |

**Not provided, by design:** HTTPS, and open registration is open to anyone who
can reach the port. This is a tool for a trusted network. Put it behind a reverse
proxy with TLS before exposing it more widely.

---

## The API

Every endpoint below `/api/` needs a valid session cookie.

| Method | Path | Who | Does |
|--------|------|-----|------|
| POST | `/api/register` | anyone | create an account and sign in |
| POST | `/api/login` | anyone | sign in |
| POST | `/api/logout` | anyone | sign out |
| POST | `/api/password` | member | change your own password (needs the current one) |
| POST | `/api/logout-all` | member | close every session except this one |
| GET | `/api/me` | member | current user, pending count, approval limit |
| GET | `/api/rooms` | member | the room list |
| GET | `/api/bookings` | member | live bookings, plus your own declined ones; `?from=` / `?to=` limit it to a date window |
| POST | `/api/bookings` | member | create a booking or a recurring series |
| PUT | `/api/bookings/<id>` | owner or admin | edit a booking |
| DELETE | `/api/bookings/<id>?scope=one\|series` | owner or admin | cancel |
| GET | `/api/approvals` | **admin** | the pending queue, grouped by request |
| POST | `/api/approvals` | **admin** | approve or decline one request |
| POST | `/api/rooms` | **admin** | add a room |
| PUT | `/api/rooms/<id>` | **admin** | edit a room (the code itself is fixed) |
| POST | `/api/rooms/<id>/active` | **admin** | open a room for booking, or take it out of service |
| GET | `/api/classes` | member | the timetable; add `?date=YYYY-MM-DD` for that day's meetings |
| POST | `/api/classes` | **admin** | add a class to the timetable |
| PUT | `/api/classes/<id>` | **admin** | edit a class |
| DELETE | `/api/classes/<id>` | **admin** | remove a class, freeing the room for the term |
| DELETE | `/api/rooms/<id>` | **admin** | delete a room with no bookings |
| GET | `/api/users` | **admin** | everyone, with role and booking counts |
| PUT | `/api/users/<id>` | **admin** | promote or demote (`{"isAdmin": true\|false}`) |

---

## Notes

- The server binds to `127.0.0.1` by default, so it is reachable only from this
  machine. Use `--host 0.0.0.0` to open it to the local network.
- Conflicts are checked on the server: a room cannot be double-booked, and a
  pending request holds its slot until it is decided.
- A recurring series is capped at 60 occurrences.
