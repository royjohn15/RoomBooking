/* ================= Data =================
 * Rooms, bookings and users all live in the SQLite database behind server.py.
 * This file keeps a local cache of the last fetch so every render function
 * below can stay synchronous.
 */

let ROOMS = [];
let CLASSES = [];        // the standing timetable: one row per class, not per meeting

const THEME_KEY = 'roombase.theme';

/* The calendar draws the whole 24 hours, so a booking at 6 AM or 10 PM is
 * visible rather than silently clipped out of the grid. VIEW_* is only where
 * the scroll opens: the working day, with the rest a scroll away. */
const HOUR_START = 0;
const HOUR_END = 24;
const VIEW_START_HOUR = 8;
const VIEW_END_HOUR = 20;
const HOUR_H = 56;
/* Hour labels are centred on their line, so the first and last would be sliced
 * in half by the edges of the viewport. A few pixels of lead-in and run-out let
 * both boundary hours read whole. */
const VIEW_GUTTER = 10;

const ICONS = {
  edit: '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m2 0-1 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L6 6"/></svg>',
  repeat: '<svg viewBox="0 0 24 24"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
  users: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.2"/><path d="M2.5 20c1.1-3.5 3.4-5.3 6.5-5.3s5.4 1.8 6.5 5.3"/><path d="M16 5.2a3.2 3.2 0 0 1 0 6.2"/><path d="M18.5 14.9c2.2.6 3.5 2.2 4.2 4.6"/></svg>',
  clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
  pin: '<svg viewBox="0 0 24 24"><path d="M12 21s7-6.4 7-12a7 7 0 1 0-14 0c0 5.6 7 12 7 12Z"/><circle cx="12" cy="9" r="2.3"/></svg>',
  shield: '<svg viewBox="0 0 24 24"><path d="M12 2.8 4.5 6v6c0 4.4 3.1 7.9 7.5 9.2 4.4-1.3 7.5-4.8 7.5-9.2V6Z"/><path d="M9 12.5l2.2 2.2L15.5 10"/></svg>',
  arrowUp: '<svg viewBox="0 0 24 24"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
  arrowDown: '<svg viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>',
};

/* ================= State ================= */

const state = {
  activeView: 'dashboard',
  calDate: todayStr(),
  myTab: 'upcoming',
  user: null,
  bookings: [],
  approvals: [],
  people: [],
  adminCount: 0,
  pendingCount: 0,
  approvalLimitMinutes: 180,
  fullDayStart: '08:00',
  fullDayEnd: '20:00',
  // Bookings load as a recent window first; these track whether the rest of
  // the history has been pulled in behind it. See ensureHistory.
  historyLoaded: false,
  historyPending: false,
};

/* ================= Utilities ================= */

function pad2(n) { return n.toString().padStart(2, '0'); }

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toISODate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function addDays(dateStr, delta) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + delta);
  return toISODate(d);
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function nowMinutes() {
  const n = new Date();
  return n.getHours() * 60 + n.getMinutes();
}

function time12(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const period = h < 12 ? 'AM' : 'PM';
  let hh = h % 12;
  if (hh === 0) hh = 12;
  return `${hh}:${pad2(m)} ${period}`;
}

function formatHourLabel(h) {
  return new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
}

function formatDateShort(epochSeconds) {
  if (!epochSeconds) return '—';
  const d = new Date(epochSeconds * 1000);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatDateLong(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

/* Escapes quotes as well as angle brackets. textContent alone leaves " and '
 * untouched, which is fine in element content but lets a value carrying a quote
 * break out of an attribute — `title="Edit ${name}"` becomes an event handler. */
function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getRoom(id) {
  return ROOMS.find(r => r.id === id);
}

function currentUser() {
  return state.user ? state.user.displayName : '';
}

function isAdmin() {
  return !!(state.user && state.user.isAdmin);
}

/* Ownership is by user id — two people may share a display name. */
function isMine(b) {
  return !!(state.user && b.userId === state.user.id);
}

/* Admins can edit or cancel anything; everyone else only their own. */
function canManage(b) {
  return isMine(b) || isAdmin();
}

function durationMinutes(b) {
  return toMinutes(b.endTime) - toMinutes(b.startTime);
}

function formatDuration(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/* Why a request had to go to an admin, in plain words. */
function approvalReasonText(reasons) {
  const parts = [];
  if (reasons.includes('fullday')) parts.push('a full-day booking');
  if (reasons.includes('long')) parts.push(`longer than ${formatDuration(state.approvalLimitMinutes)}`);
  if (reasons.includes('recurring')) parts.push('a recurring series');
  return parts.join(' and ');
}

/* True when the slot is wholly in the past. A slot still running is not past —
 * people book the room they are already standing in. Admins are never stopped:
 * they may enter a meeting that happened but was never booked. */
function isPastSlot(date, endTime) {
  if (isAdmin()) return false;
  const today = todayStr();
  if (date < today) return true;
  return date === today && toMinutes(endTime) <= nowMinutes();
}

function getStatus(b) {
  const now = new Date();
  const start = new Date(`${b.date}T${b.startTime}`);
  const end = new Date(`${b.date}T${b.endTime}`);
  if (now < start) return 'upcoming';
  if (now >= start && now <= end) return 'ongoing';
  return 'past';
}

/* A room only counts as busy for an approved booking — a pending request
 * holds the slot against new bookings but is not a confirmed occupancy. */
function approvedBookings() {
  return state.bookings.filter(b => b.status === 'approved');
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/* Monday = 0, matching what the server stores. Date.getDay() is Sunday = 0,
 * so it has to be rotated rather than used directly. */
function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return (new Date(y, m - 1, d).getDay() + 6) % 7;
}

/* Expand the timetable into the meetings that land on one date. The rows stay
 * compact; a day's classes are worked out when that day is drawn. Each slot
 * carries its own hours, so one class can meet at different times on different
 * days — and twice on one day, a lecture and a lab. */
function classesOn(dateStr, roomId) {
  const wd = weekdayOf(dateStr);
  const out = [];
  CLASSES.forEach(c => {
    if (c.termStart > dateStr || c.termEnd < dateStr) return;
    if (roomId && c.roomId !== roomId) return;
    c.meetings.filter(m => m.weekday === wd).forEach(m => {
      out.push({ ...c, startTime: m.startTime, endTime: m.endTime, weekday: wd });
    });
  });
  return out.sort((a, b) => a.startTime.localeCompare(b.startTime));
}

function classClash(roomId, dateStr, start, end) {
  const s = toMinutes(start), e = toMinutes(end);
  return classesOn(dateStr, roomId).find(
    c => toMinutes(c.startTime) < e && toMinutes(c.endTime) > s) || null;
}

/* How many times a class actually meets across its term — the number that
 * would have been individual bookings if each meeting were booked by hand. */
function meetingCount(meetings, termStart, termEnd) {
  if (!meetings.length || !termStart || !termEnd || termEnd < termStart) return 0;
  const perDay = [0, 0, 0, 0, 0, 0, 0];
  meetings.forEach(m => { perDay[m.weekday]++; });
  const [ys, ms, ds] = termStart.split('-').map(Number);
  const [ye, me, de] = termEnd.split('-').map(Number);
  const cur = new Date(ys, ms - 1, ds), last = new Date(ye, me - 1, de);
  let n = 0;
  while (cur <= last) {
    n += perDay[(cur.getDay() + 6) % 7];
    cur.setDate(cur.getDate() + 1);
  }
  return n;
}

/* "Mon 09:00, Wed 14:00" — the shape of the week in one line. */
function meetingSummary(meetings) {
  return meetings.slice()
    .sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime))
    .map(m => `${WEEKDAYS[m.weekday]} ${time12(m.startTime)}–${time12(m.endTime)}`)
    .join(' · ');
}

function termState(c) {
  const today = todayStr();
  if (c.termEnd < today) return 'past';
  if (c.termStart > today) return 'upcoming';
  return 'current';
}

/* A room the admin has closed. Older payloads have no `active` field, so
 * anything that is not explicitly false counts as open. */
function isBookable(room) {
  return !!room && room.active !== false;
}

function isRoomFreeNow(roomId) {
  const today = todayStr();
  const nm = nowMinutes();
  if (classesOn(today, roomId).some(
        c => toMinutes(c.startTime) <= nm && toMinutes(c.endTime) > nm)) return false;
  return !approvedBookings().some(b => b.roomId === roomId && b.date === today &&
    toMinutes(b.startTime) <= nm && toMinutes(b.endTime) > nm);
}

function toast(message, type = 'default', timeout = 3200) {
  const el = document.createElement('div');
  el.className = 'toast' + (type !== 'default' ? ' ' + type : '');
  el.textContent = message;
  toastStack.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .2s ease';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 200);
  }, timeout);
}

/* ================= Data access ================= */

/* Every call carries the session cookie. A 401 means the session expired,
 * so we hand the user back to the login page rather than failing silently. */
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (res.status === 401) {
    window.location.href = '/login.html';
    throw new Error('Signed out.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed.');
  return data;
}

/* The cache the synchronous render functions read from. */
function getBookings() {
  return state.bookings;
}

/* How far back the first load reaches. Everything from here forward arrives
 * immediately; older bookings are fetched only if someone actually looks at
 * them, which is what ensureHistory is for. */
const HISTORY_WINDOW_DAYS = 90;

function windowStart() {
  return addDays(todayStr(), -HISTORY_WINDOW_DAYS);
}

async function refreshBookings() {
  // Once the full history is in hand, keep asking for all of it — narrowing
  // the window again would make already-visible past bookings disappear on
  // the next refresh.
  const q = state.historyLoaded ? '' : `?from=${windowStart()}`;
  const data = await api('/api/bookings' + q);
  state.bookings = data.bookings;
}

/* Pull in everything older than the window.
 *
 * Deliberately not awaited by its callers: a view renders straight away with
 * what is loaded, and re-renders when the rest lands. Awaiting it instead
 * would make every past-facing click wait on a request, and forgetting to
 * await it anywhere would silently show an empty history — this way the worst
 * case is a list that fills in a moment later. */
function ensureHistory() {
  if (state.historyLoaded || state.historyPending) return;
  state.historyPending = true;
  api('/api/bookings')
    .then((data) => {
      state.bookings = data.bookings;
      state.historyLoaded = true;
      renderActiveView();
    })
    .catch(() => { /* the window we already have stays on screen */ })
    .finally(() => { state.historyPending = false; });
}

async function refreshApprovals() {
  if (!isAdmin()) return;
  const data = await api('/api/approvals');
  state.approvals = data.requests;
  state.pendingCount = data.requests.length;
  updatePendingBadge();
}

async function refreshPeople() {
  if (!isAdmin()) return;
  const data = await api('/api/users');
  state.people = data.users;
  state.adminCount = data.adminCount;
}

async function refreshRooms() {
  const data = await api('/api/rooms');
  ROOMS = data.rooms;
  populateRoomSelects();
}

async function refreshClasses() {
  const data = await api('/api/classes');
  CLASSES = data.classes;
}

/* Roles are decided on the server, so a promotion or demotion made elsewhere
 * has to be picked up here rather than assumed from the last page load. */
async function refreshMe() {
  const res = await fetch('/api/me');
  if (!res.ok) return;
  const me = await res.json();
  const wasAdmin = isAdmin();
  state.user = me.user;
  state.pendingCount = me.pendingCount || 0;
  state.approvalLimitMinutes = me.approvalLimitMinutes || 180;
  state.fullDayStart = me.fullDayStart || '08:00';
  state.fullDayEnd = me.fullDayEnd || '20:00';
  applyUser();
  updatePendingBadge();
  if (wasAdmin !== isAdmin()) {
    toast(isAdmin()
      ? 'You are now an administrator.'
      : 'Your administrator access was removed.', isAdmin() ? 'success' : 'warning', 6000);
    if (!isAdmin() && ['approvals', 'people', 'classes'].includes(state.activeView)) setView('dashboard');
  }
}

async function refreshAll() {
  await refreshBookings();
  await refreshApprovals();
  await refreshPeople();
  renderActiveView();
}

/* ================= DOM refs ================= */

const userAvatar = document.getElementById('userAvatar');
const userNameLabel = document.getElementById('userNameLabel');
const userRoleLabel = document.getElementById('userRoleLabel');
const logoutBtn = document.getElementById('logoutBtn');
const pendingBadge = document.getElementById('pendingBadge');
const approvalsList = document.getElementById('approvalsList');
const decidedList = document.getElementById('decidedList');
const limitLabel = document.getElementById('limitLabel');
const approvalNotice = document.getElementById('approvalNotice');
const themeToggle = document.getElementById('themeToggle');
const themeLabel = document.getElementById('themeLabel');
const newBookingBtn = document.getElementById('newBookingBtn');
const viewTitle = document.getElementById('viewTitle');
const viewSubtitle = document.getElementById('viewSubtitle');
const toastStack = document.getElementById('toastStack');

const statGrid = document.getElementById('statGrid');
const roomAvailGrid = document.getElementById('roomAvailGrid');
const availSummary = document.getElementById('availSummary');
const availHours = document.getElementById('availHours');
const upcomingList = document.getElementById('upcomingList');

const calendarGrid = document.getElementById('calendarGrid');
const calendarScroll = document.getElementById('calendarScroll');
const calDateInput = document.getElementById('calDate');
const prevDayBtn = document.getElementById('prevDay');
const nextDayBtn = document.getElementById('nextDay');
const todayBtn = document.getElementById('todayBtn');

const roomSearch = document.getElementById('roomSearch');
const roomCapacityFilter = document.getElementById('roomCapacityFilter');
const roomCardGrid = document.getElementById('roomCardGrid');

const myTabsEl = document.getElementById('myTabs');
const myBookingsList = document.getElementById('myBookingsList');

const searchInput = document.getElementById('searchInput');
const filterRoom = document.getElementById('filterRoom');
const filterScope = document.getElementById('filterScope');
const bookingsCount = document.getElementById('bookingsCount');
const filterDate = document.getElementById('filterDate');
const filterMine = document.getElementById('filterMine');
const clearFiltersBtn = document.getElementById('clearFilters');
const bookingsList = document.getElementById('bookingsList');

const peopleList = document.getElementById('peopleList');
const peopleSearch = document.getElementById('peopleSearch');
const peopleSummary = document.getElementById('peopleSummary');

const classSearch = document.getElementById('classSearch');
const classTermFilter = document.getElementById('classTermFilter');
const classList = document.getElementById('classList');
const addClassBtn = document.getElementById('addClassBtn');
const classModalOverlay = document.getElementById('classModalOverlay');
const closeClassModalBtn = document.getElementById('closeClassModalBtn');
const cancelClassBtn = document.getElementById('cancelClassBtn');
const deleteClassBtn = document.getElementById('deleteClassBtn');
const classForm = document.getElementById('classForm');
const classFormTitle = document.getElementById('classFormTitle');
const classEditId = document.getElementById('classEditId');
const classTitleInput = document.getElementById('classTitle');
const classInstructorInput = document.getElementById('classInstructor');
const classRoomSelect = document.getElementById('classRoom');
const classSlotsEl = document.getElementById('classSlots');
const addSlotBtn = document.getElementById('addSlotBtn');
const classTermStartInput = document.getElementById('classTermStart');
const classTermEndInput = document.getElementById('classTermEnd');
const classMeetingCount = document.getElementById('classMeetingCount');
const classFormError = document.getElementById('classFormError');
const classSubmitBtn = document.getElementById('classSubmitBtn');

const addRoomBtn = document.getElementById('addRoomBtn');
const roomModalOverlay = document.getElementById('roomModalOverlay');
const closeRoomModalBtn = document.getElementById('closeRoomModalBtn');
const cancelRoomBtn = document.getElementById('cancelRoomBtn');
const deleteRoomBtn = document.getElementById('deleteRoomBtn');
const roomForm = document.getElementById('roomForm');
const roomFormTitle = document.getElementById('roomFormTitle');
const roomEditId = document.getElementById('roomEditId');
const roomNameInput = document.getElementById('roomName');
const roomCodeInput = document.getElementById('roomCode');
const roomCodeHint = document.getElementById('roomCodeHint');
const roomFloorInput = document.getElementById('roomFloor');
const roomCapacityInput = document.getElementById('roomCapacity');
const roomSortInput = document.getElementById('roomSort');
const roomAmenitiesInput = document.getElementById('roomAmenities');
const roomColorInput = document.getElementById('roomColor');
const roomActiveInput = document.getElementById('roomActive');
const roomPreview = document.getElementById('roomPreview');
const roomFormError = document.getElementById('roomFormError');
const roomSubmitBtn = document.getElementById('roomSubmitBtn');

const modalOverlay = document.getElementById('modalOverlay');
const closeModalBtn = document.getElementById('closeModalBtn');
const cancelEditBtn = document.getElementById('cancelEditBtn');
const bookingForm = document.getElementById('bookingForm');
const formTitle = document.getElementById('formTitle');
const bookingIdInput = document.getElementById('bookingId');
const roomSelect = document.getElementById('room');
const roomHint = document.getElementById('roomHint');
const classNotice = document.getElementById('classNotice');
const purposeInput = document.getElementById('purpose');
const dateInput = document.getElementById('date');
const startTimeInput = document.getElementById('startTime');
const endTimeInput = document.getElementById('endTime');
const durationQuick = document.getElementById('durationQuick');
const fullDayCheck = document.getElementById('fullDay');
const fullDayHint = document.getElementById('fullDayHint');
const attendeesInput = document.getElementById('attendees');
const capacityWarning = document.getElementById('capacityWarning');
const recurrenceGroup = document.getElementById('recurrenceGroup');
const recurrenceSelect = document.getElementById('recurrence');
const recurrenceUntilWrap = document.getElementById('recurrenceUntilWrap');
const recurrenceUntilInput = document.getElementById('recurrenceUntil');
const notesInput = document.getElementById('notes');
const formError = document.getElementById('formError');
const submitBtn = document.getElementById('submitBtn');

/* ================= Theme ================= */

function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  themeLabel.textContent = t === 'dark' ? 'Light mode' : 'Dark mode';
  localStorage.setItem(THEME_KEY, t);
}

(function initTheme() {
  const saved = localStorage.getItem(THEME_KEY) ||
    (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(saved);
})();

themeToggle.addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme');
  applyTheme(current === 'dark' ? 'light' : 'dark');
});

/* ================= Session ================= */

function initials(name) {
  return name ? name.trim().split(/\s+/).slice(0, 2).map(w => w[0].toUpperCase()).join('') : '?';
}

function applyUser() {
  const name = currentUser();
  userAvatar.textContent = initials(name);
  userNameLabel.textContent = name || '—';
  userRoleLabel.textContent = isAdmin() ? 'Administrator' : 'Member';
  document.body.classList.toggle('is-admin', isAdmin());
  document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', !isAdmin()));
  limitLabel.textContent = formatDuration(state.approvalLimitMinutes);
}

function updatePendingBadge() {
  pendingBadge.textContent = state.pendingCount;
  pendingBadge.classList.toggle('hidden', state.pendingCount === 0);
}

logoutBtn.addEventListener('click', async () => {
  try { await fetch('/api/logout', { method: 'POST' }); } catch (e) { /* sign out locally anyway */ }
  window.location.href = '/login.html';
});

/* ================= Account =================
 *
 * Until now a password could only ever be set once, when the account was
 * created — there was no way for anyone to change their own, and the admin's
 * could only be reset from a terminal on the server. */

const accountBtn = document.getElementById('accountBtn');
const accountModalOverlay = document.getElementById('accountModalOverlay');
const closeAccountBtn = document.getElementById('closeAccountBtn');
const cancelAccountBtn = document.getElementById('cancelAccountBtn');
const passwordForm = document.getElementById('passwordForm');
const currentPasswordInput = document.getElementById('currentPassword');
const newPasswordInput = document.getElementById('newPassword');
const repeatPasswordInput = document.getElementById('repeatPassword');
const passwordError = document.getElementById('passwordError');
const passwordSubmitBtn = document.getElementById('passwordSubmitBtn');
const logoutAllBtn = document.getElementById('logoutAllBtn');
const accountName = document.getElementById('accountName');
const accountRole = document.getElementById('accountRole');

function openAccountModal() {
  passwordForm.reset();
  passwordError.textContent = '';
  passwordSubmitBtn.disabled = false;
  accountName.textContent = state.user ? state.user.displayName : '';
  accountRole.textContent = isAdmin() ? 'Administrator' : 'Member';
  openDialog(accountModalOverlay, closeAccountModal, currentPasswordInput);
}

function closeAccountModal() {
  closeDialog(accountModalOverlay);
  passwordForm.reset();
  passwordError.textContent = '';
}

accountBtn.addEventListener('click', openAccountModal);
closeAccountBtn.addEventListener('click', closeAccountModal);
cancelAccountBtn.addEventListener('click', closeAccountModal);
accountModalOverlay.addEventListener('click', (e) => {
  if (e.target === accountModalOverlay) closeAccountModal();
});

passwordForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  passwordError.textContent = '';

  // Caught here rather than at the server: a typo in the repeat box is the
  // one failure the browser can diagnose without a round trip.
  if (newPasswordInput.value !== repeatPasswordInput.value) {
    passwordError.textContent = 'The two new passwords do not match.';
    repeatPasswordInput.focus();
    return;
  }

  passwordSubmitBtn.disabled = true;
  try {
    const res = await api('/api/password', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: currentPasswordInput.value,
        newPassword: newPasswordInput.value,
      }),
    });
    closeAccountModal();
    toast(res.signedOut
      ? `Password changed · ${res.signedOut} other session${res.signedOut === 1 ? '' : 's'} signed out`
      : 'Password changed', 'success');
  } catch (err) {
    passwordError.textContent = err.message;
    passwordSubmitBtn.disabled = false;
  }
});

logoutAllBtn.addEventListener('click', async () => {
  if (!await confirmDialog({
    title: 'Sign out everywhere else?',
    body: 'Every other browser signed in as you will have to sign in again.\n' +
          'This session stays open.',
    confirmLabel: 'Sign out everywhere else',
    danger: true,
  })) return;

  logoutAllBtn.disabled = true;
  try {
    const res = await api('/api/logout-all', { method: 'POST' });
    toast(res.signedOut
      ? `${res.signedOut} other session${res.signedOut === 1 ? '' : 's'} signed out`
      : 'There were no other sessions open', res.signedOut ? 'success' : 'default');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    logoutAllBtn.disabled = false;
  }
});

/* ================= Navigation ================= */

const VIEW_META = {
  dashboard: ['Dashboard', "Welcome back — here's what's happening today."],
  calendar: ['Calendar', 'Visualize every room, all in one day.'],
  rooms: ['Rooms', 'Browse rooms, amenities and live availability.'],
  my: ['My Bookings', "Everything you've booked, past and upcoming."],
  all: ['All Bookings', 'Search and manage every booking in the workspace.'],
  approvals: ['Approvals', 'Requests waiting on an administrator decision.'],
  people: ['People', 'Everyone with an account, and what they can do.'],
  classes: ['Classes', 'The standing timetable. One entry per class, not per meeting.'],
};

function setView(view) {
  if (['approvals', 'people', 'classes'].includes(view) && !isAdmin()) view = 'dashboard';
  state.activeView = view;
  document.querySelectorAll('.nav-item').forEach(el => {
    const on = el.dataset.view === view;
    el.classList.toggle('active', on);
    // The highlight is a colour change, which says nothing to a screen reader.
    if (on) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('active', el.id === 'view-' + view));
  const [title, subtitle] = VIEW_META[view];
  viewTitle.textContent = title;
  viewSubtitle.textContent = subtitle;
  renderActiveView();
}

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => setView(btn.dataset.view));
});

document.querySelectorAll('[data-view-link]').forEach(btn => {
  btn.addEventListener('click', () => setView(btn.dataset.viewLink));
});

/* ================= Rendering: shared booking card ================= */

/* A recurring series arrives as one booking row per date — nine rows for a
 * weekly meeting over two months. Rolled into one entry it stays one line in
 * the list, and the individual dates are there when they are wanted. */
function groupBookings(items) {
  const groups = new Map();
  items.forEach(b => {
    const key = b.recurringId || b.id;
    if (!groups.has(key)) groups.set(key, { key, series: !!b.recurringId, items: [] });
    groups.get(key).items.push(b);
  });
  return [...groups.values()].map(g => {
    g.items.sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
    // The row speaks for the next date still to come; a wholly past series
    // speaks for its last one.
    const upcoming = g.items.filter(b => getStatus(b) !== 'past');
    g.lead = upcoming[0] || g.items[g.items.length - 1];
    g.upcomingCount = upcoming.length;
    g.pendingCount = g.items.filter(b => b.status === 'pending').length;
    return g;
  });
}

function seriesCadence(items) {
  if (items.length < 2) return 'Repeats';
  const a = new Date(items[0].date + 'T00:00:00');
  const b = new Date(items[1].date + 'T00:00:00');
  const days = Math.round((b - a) / 86400000);
  if (days === 1) return 'Daily';
  if (days === 7) return 'Weekly';
  return `Every ${days} days`;
}

/* One row for a whole series, expandable to its dates. */
function createSeriesCardEl(group) {
  const b = group.lead;
  const room = getRoom(b.roomId);
  const items = group.items;
  const manageable = canManage(b);

  const wrap = document.createElement('div');
  wrap.className = 'series-card';
  wrap.innerHTML = `
    <div class="booking-card series-head${b.status !== 'approved' ? ' ' + b.status : ''}">
      <div class="swatch" style="background:${escapeHtml(room ? room.color : '#999')}"></div>
      <div class="booking-info">
        <div class="booking-title-row">
          <strong>${escapeHtml(b.purpose)}</strong>
          <span class="recurring-badge">${ICONS.repeat} ${seriesCadence(items)} · ${items.length} dates</span>
          ${group.pendingCount ? `<span class="status-pill pending">${group.pendingCount} awaiting approval</span>` : ''}
        </div>
        <div class="booking-meta">
          <span>${escapeHtml(room ? room.name : 'Unknown room')}</span>
          <span>&middot;</span>
          <span>${time12(b.startTime)}–${time12(b.endTime)}</span>
          <span>&middot;</span>
          <span>${formatDateLong(items[0].date)} → ${formatDateLong(items[items.length - 1].date)}</span>
          <span>&middot;</span>
          <span>${escapeHtml(b.bookedBy)}${isMine(b) ? ' (you)' : ''}</span>
        </div>
        <div class="series-next">${group.upcomingCount
          ? `Next: ${formatDateLong(b.date)} · ${group.upcomingCount} still to come`
          : 'All dates have passed'}</div>
      </div>
      <div class="booking-actions">
        <button type="button" class="btn ghost series-toggle" aria-expanded="false">Show dates</button>
        ${manageable ? `<button type="button" class="icon-btn cancel-series-btn" title="Cancel the whole series" aria-label="Cancel the whole series: ${escapeHtml(b.purpose)}">${ICONS.trash}</button>` : ''}
      </div>
    </div>
    <div class="series-dates hidden"></div>
  `;

  const datesEl = wrap.querySelector('.series-dates');
  const toggle = wrap.querySelector('.series-toggle');
  toggle.addEventListener('click', () => {
    const open = !datesEl.classList.toggle('hidden');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Hide dates' : 'Show dates';
    if (open && !datesEl.childElementCount) {
      items.forEach(item => datesEl.appendChild(createBookingCardEl(item, true)));
    }
  });

  const cancelAll = wrap.querySelector('.cancel-series-btn');
  if (cancelAll) cancelAll.addEventListener('click', () => cancelBooking(b.id, true));
  return wrap;
}

function createBookingCardEl(b, inSeries = false) {
  const room = getRoom(b.roomId);
  const timeStatus = getStatus(b);
  const mine = isMine(b);
  const manageable = canManage(b);

  /* An unresolved approval outranks the time-based pill: knowing a booking is
   * still pending matters more than knowing it is upcoming. */
  const pill = b.status === 'approved'
    ? `<span class="status-pill ${timeStatus}">${timeStatus}</span>`
    : `<span class="status-pill ${b.status}">${b.status === 'pending' ? 'awaiting approval' : 'rejected'}</span>`;

  const card = document.createElement('div');
  card.className = 'booking-card' + (b.status !== 'approved' ? ' ' + b.status : '')
    + (inSeries ? ' booking-occurrence' : '');
  card.innerHTML = `
    <div class="swatch" style="background:${escapeHtml(room ? room.color : '#999')}"></div>
    <div class="booking-info">
      <div class="booking-title-row">
        <strong>${escapeHtml(b.purpose)}</strong>
        ${pill}
        ${b.recurringId && !inSeries ? `<span class="recurring-badge" title="Part of a recurring series">${ICONS.repeat} repeating</span>` : ''}
      </div>
      <div class="booking-meta">
        <span>${escapeHtml(room ? room.name : 'Unknown room')}</span>
        <span>&middot;</span>
        <span>${formatDateLong(b.date)}</span>
        <span>&middot;</span>
        <span>${time12(b.startTime)}–${time12(b.endTime)}</span>
        <span>&middot;</span>
        <span>${formatDuration(durationMinutes(b))}</span>
        <span>&middot;</span>
        <span>${escapeHtml(b.bookedBy)}${mine ? ' (you)' : ''}</span>
        ${b.attendees ? `<span>&middot;</span><span>${b.attendees} attendee${b.attendees == 1 ? '' : 's'}</span>` : ''}
      </div>
      ${b.status === 'rejected' && b.decisionNote
        ? `<div class="decision-note">Declined by ${escapeHtml(b.decidedBy || 'an admin')}: ${escapeHtml(b.decisionNote)}</div>` : ''}
    </div>
    <div class="booking-actions">
      ${manageable ? `<button type="button" class="icon-btn edit-btn" title="Edit" aria-label="Edit ${escapeHtml(b.purpose)} on ${formatDateLong(b.date)}">${ICONS.edit}</button>
                  <button type="button" class="icon-btn cancel-btn" title="Cancel" aria-label="Cancel ${escapeHtml(b.purpose)} on ${formatDateLong(b.date)}">${ICONS.trash}</button>` : ''}
    </div>
  `;
  if (manageable) {
    card.querySelector('.edit-btn').addEventListener('click', () => startEdit(b.id));
    card.querySelector('.cancel-btn').addEventListener('click', () => cancelBooking(b.id));
  }
  return card;
}

/* ================= Rendering: dashboard ================= */

function renderStatGrid() {
  const bookings = getBookings();
  const today = todayStr();
  const todaysBookings = approvedBookings().filter(b => b.date === today);
  const myPending = bookings.filter(b => isMine(b) && b.status === 'pending').length;
  const openRooms = ROOMS.filter(isBookable);
  const roomsFree = openRooms.filter(r => isRoomFreeNow(r.id)).length;
  const myUpcoming = bookings.filter(b => isMine(b) && getStatus(b) !== 'past').length;

  const counts = {};
  todaysBookings.forEach(b => { counts[b.roomId] = (counts[b.roomId] || 0) + 1; });
  let busiestId = null, busiestCount = 0;
  Object.entries(counts).forEach(([id, c]) => { if (c > busiestCount) { busiestCount = c; busiestId = id; } });
  const busiestRoom = busiestId ? getRoom(busiestId) : null;

  statGrid.innerHTML = `
    <div class="stat-card">
      <div class="stat-icon violet">${ICONS.clock}</div>
      <div class="stat-label">Today's bookings</div>
      <div class="stat-value">${todaysBookings.length}</div>
      <div class="stat-sub">across ${openRooms.length} room${openRooms.length === 1 ? '' : 's'}${
        ROOMS.length - openRooms.length ? ` · ${ROOMS.length - openRooms.length} out of service` : ''}</div>
    </div>
    <div class="stat-card">
      <div class="stat-icon green">${ICONS.pin}</div>
      <div class="stat-label">Rooms free now</div>
      <div class="stat-value">${roomsFree} / ${openRooms.length}</div>
      <div class="stat-sub">updated live</div>
    </div>
    <div class="stat-card">
      <div class="stat-icon blue">${ICONS.users}</div>
      <div class="stat-label">Your upcoming</div>
      <div class="stat-value">${myUpcoming}</div>
      <div class="stat-sub">bookings ahead${myPending ? ` · ${myPending} awaiting approval` : ''}</div>
    </div>
    ${isAdmin() ? `
    <div class="stat-card ${state.pendingCount ? 'attention' : ''}">
      <div class="stat-icon amber">${ICONS.clock}</div>
      <div class="stat-label">Awaiting your approval</div>
      <div class="stat-value">${state.pendingCount}</div>
      <div class="stat-sub">${state.pendingCount ? 'request' + (state.pendingCount === 1 ? '' : 's') + ' to review' : 'queue is clear'}</div>
    </div>` : `
    <div class="stat-card">
      <div class="stat-icon amber">${ICONS.repeat}</div>
      <div class="stat-label">Busiest room today</div>
      <div class="stat-value" style="font-size:1.15rem;">${busiestRoom ? escapeHtml(busiestRoom.name) : '—'}</div>
      <div class="stat-sub">${busiestRoom ? busiestCount + ' booking' + (busiestCount === 1 ? '' : 's') : 'nothing booked yet'}</div>
    </div>`}
  `;
}

/* Today's occupancy for one room, as ordered, merged busy spans. Classes and
 * bookings both hold a room, so they are the same kind of block here. */
function daySpans(roomId, date) {
  const spans = [
    ...classesOn(date, roomId).map(c => ({ from: c.startTime, to: c.endTime, label: c.title, kind: 'class' })),
    ...approvedBookings().filter(b => b.roomId === roomId && b.date === date)
        .map(b => ({ from: b.startTime, to: b.endTime, label: b.purpose, kind: 'booking' })),
  ].sort((a, b) => a.from.localeCompare(b.from));
  return spans;
}

/* The bar shows the working day end to end, so "busy until 3" and "busy all
 * afternoon" look different at a glance instead of reading as the same words. */
function renderDayBar(spans, nm) {
  const dayStart = HOUR_START * 60, dayEnd = HOUR_END * 60, span = dayEnd - dayStart;
  const pct = (min) => ((Math.max(dayStart, Math.min(min, dayEnd)) - dayStart) / span) * 100;
  const blocks = spans.map(s => {
    const a = pct(toMinutes(s.from)), b = pct(toMinutes(s.to));
    if (b <= a) return '';
    return `<span class="daybar-block ${s.kind}" style="left:${a.toFixed(2)}%;width:${(b - a).toFixed(2)}%"
             title="${escapeHtml(s.label)} · ${time12(s.from)}–${time12(s.to)}"></span>`;
  }).join('');
  const nowMark = (nm >= dayStart && nm <= dayEnd)
    ? `<span class="daybar-now" style="left:${pct(nm).toFixed(2)}%"></span>` : '';
  return `<div class="daybar" aria-hidden="true">${blocks}${nowMark}</div>`;
}

function renderRoomAvailGrid() {
  const today = todayStr();
  const nm = nowMinutes();

  const rows = ROOMS.map(room => {
    const spans = daySpans(room.id, today);
    const now = spans.find(s => toMinutes(s.from) <= nm && toMinutes(s.to) > nm);
    const next = spans.find(s => toMinutes(s.from) > nm);
    let state, headline, detail;

    if (!isBookable(room)) {
      state = 'closed';
      headline = 'Out of service';
      detail = 'Not bookable';
    } else if (now) {
      state = 'busy';
      headline = `Free at ${time12(now.to)}`;
      detail = now.label;
    } else if (next) {
      state = 'free';
      headline = `Free for ${formatDuration(toMinutes(next.from) - nm)}`;
      detail = `then ${escapeHtml(next.label)} at ${time12(next.from)}`;
    } else {
      state = 'free';
      headline = 'Free rest of day';
      detail = spans.length ? 'nothing more booked' : 'nothing booked today';
    }
    return { room, spans, state, headline, detail };
  });

  const free = rows.filter(r => r.state === 'free').length;
  const open = rows.filter(r => r.state !== 'closed').length;

  availSummary.innerHTML = `<strong>${free}</strong> of ${open} free right now` +
    (rows.length - open ? ` · ${rows.length - open} out of service` : '');

  roomAvailGrid.innerHTML = rows.map(({ room, spans, state, headline, detail }) => `
    <div class="avail-row avail-${state}">
      <div class="avail-plate" style="--plate:${escapeHtml(room.color)}">${escapeHtml(room.id)}</div>
      <div class="avail-body">
        <div class="avail-top">
          <span class="avail-name">${escapeHtml(room.name)}</span>
          <span class="avail-headline">${headline}</span>
        </div>
        ${renderDayBar(spans, nm)}
        <div class="avail-detail">${detail}</div>
      </div>
    </div>
  `).join('');
}

function renderUpcomingList() {
  const items = getBookings()
    .filter(b => isMine(b) && getStatus(b) !== 'past' && b.status !== 'rejected')
    .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime))
    .slice(0, 5);

  if (items.length === 0) {
    upcomingList.innerHTML = `<p class="empty-state">No upcoming bookings. Hit "New Booking" to reserve a room.</p>`;
    return;
  }

  upcomingList.innerHTML = '';
  items.forEach(b => {
    const room = getRoom(b.roomId);
    const el = document.createElement('div');
    el.className = 'mini-item';
    el.innerHTML = `
      <div class="swatch" style="background:${escapeHtml(room ? room.color : '#999')}"></div>
      <div class="mini-info">
        <div class="mini-title">${escapeHtml(b.purpose)}</div>
        <div class="mini-meta">${escapeHtml(room ? room.name : '')} &middot; ${formatDateLong(b.date)} &middot; ${time12(b.startTime)}–${time12(b.endTime)}</div>
      </div>
    `;
    upcomingList.appendChild(el);
  });
}

/* ================= Rendering: calendar ================= */

function renderCalendar() {
  calDateInput.value = state.calDate;
  // Emptying the grid resets the scroll to the top, so the position is carried
  // across the redraw the periodic refresh triggers. Only the first draw of a
  // session snaps to the working day.
  const prevScroll = calendarScroll.scrollTop;
  const firstDraw = !calendarScroll.dataset.drawn;
  calendarGrid.innerHTML = '';
  calendarGrid.style.gridTemplateColumns = `64px repeat(${ROOMS.length}, minmax(150px, 1fr))`;

  const corner = document.createElement('div');
  corner.className = 'cal-corner';
  calendarGrid.appendChild(corner);

  ROOMS.forEach(r => {
    const head = document.createElement('div');
    head.className = 'cal-room-head' + (isBookable(r) ? '' : ' cal-room-head-closed');
    head.innerHTML = `<span class="room-dot" style="background:${escapeHtml(r.color)}"></span>${escapeHtml(r.name)}` +
      (isBookable(r) ? '' : '<span class="cal-closed-tag">closed</span>');
    calendarGrid.appendChild(head);
  });

  const totalHeight = (HOUR_END - HOUR_START) * HOUR_H;

  const timeCol = document.createElement('div');
  timeCol.className = 'cal-time-col';
  timeCol.style.height = totalHeight + 'px';
  for (let h = HOUR_START; h <= HOUR_END; h++) {
    const lbl = document.createElement('div');
    lbl.className = 'cal-hour-label';
    lbl.style.top = ((h - HOUR_START) * HOUR_H) + 'px';
    lbl.textContent = formatHourLabel(h);
    timeCol.appendChild(lbl);
  }
  calendarGrid.appendChild(timeCol);

  const dayBookings = getBookings().filter(b => b.date === state.calDate && b.status !== 'rejected');
  const isToday = state.calDate === todayStr();
  const nm = nowMinutes();

  ROOMS.forEach(room => {
    const col = document.createElement('div');
    col.className = 'cal-room-col' + (isBookable(room) ? '' : ' cal-room-col-closed');
    col.style.height = totalHeight + 'px';
    col.style.setProperty('--hour-h', HOUR_H + 'px');

    col.addEventListener('click', (e) => {
      if (e.target !== col) return;
      if (!isBookable(room)) { toast(`${room.name} is out of service.`, 'warning'); return; }
      const rect = col.getBoundingClientRect();
      const offsetY = e.clientY - rect.top;
      let totalMin = HOUR_START * 60 + (offsetY / HOUR_H) * 60;
      totalMin = Math.round(totalMin / 30) * 30;
      totalMin = Math.max(HOUR_START * 60, Math.min(totalMin, HOUR_END * 60 - 30));
      const startStr = `${pad2(Math.floor(totalMin / 60))}:${pad2(totalMin % 60)}`;
      const endMin = Math.min(totalMin + 60, HOUR_END * 60);
      const endStr = `${pad2(Math.floor(endMin / 60))}:${pad2(endMin % 60)}`;
      const busy = classClash(room.id, state.calDate, startStr, endStr);
      if (busy) { toast(`${busy.title} runs then in ${room.name}.`, 'warning'); return; }
      if (isPastSlot(state.calDate, endStr)) {
        toast('That slot has already passed.', 'warning'); return;
      }
      openModal({ roomId: room.id, date: state.calDate, startTime: startStr, endTime: endStr });
    });

    /* Classes are drawn first, as a standing background the day is laid over.
     * They are scenery, not entries: no click target, no status, no crowding of
     * the booking blocks that people actually act on. */
    classesOn(state.calDate, room.id).forEach(c => {
      const clampedStart = Math.max(toMinutes(c.startTime), HOUR_START * 60);
      const clampedEnd = Math.min(toMinutes(c.endTime), HOUR_END * 60);
      if (clampedEnd <= clampedStart) return;
      const band = document.createElement('div');
      band.className = 'cal-class-band';
      band.style.top = (((clampedStart - HOUR_START * 60) / 60) * HOUR_H) + 'px';
      band.style.height = Math.max(((clampedEnd - clampedStart) / 60) * HOUR_H, 18) + 'px';
      // The tooltip carries the whole week, since each day may differ.
      band.title = `${c.title}${c.instructor ? ' — ' + c.instructor : ''}\n` +
        `${time12(c.startTime)}–${time12(c.endTime)} today\n` +
        `This term: ${meetingSummary(c.meetings)}`;
      band.innerHTML = `<span class="cband-title">${escapeHtml(c.title)}</span>` +
        (c.instructor ? `<span class="cband-who">${escapeHtml(c.instructor)}</span>` : '');
      col.appendChild(band);
    });

    dayBookings.filter(b => b.roomId === room.id).forEach(b => {
      const startMin = toMinutes(b.startTime);
      const endMin = toMinutes(b.endTime);
      const clampedStart = Math.max(startMin, HOUR_START * 60);
      const clampedEnd = Math.min(endMin, HOUR_END * 60);
      if (clampedEnd <= clampedStart) return;
      const top = ((clampedStart - HOUR_START * 60) / 60) * HOUR_H;
      const height = Math.max(((clampedEnd - clampedStart) / 60) * HOUR_H, 20);

      const block = document.createElement('div');
      block.className = 'cal-block' + (b.status === 'pending' ? ' pending' : '');
      block.style.top = top + 'px';
      block.style.height = height + 'px';
      block.style.background = room.color;
      block.title = `${b.purpose} — ${b.bookedBy}\n${time12(b.startTime)}–${time12(b.endTime)}` +
        (b.status === 'pending' ? '\nAwaiting admin approval' : '');
      block.innerHTML = `<span class="cb-title">${escapeHtml(b.purpose)}</span>` +
        `<span class="cb-meta">${time12(b.startTime)}–${time12(b.endTime)}${b.status === 'pending' ? ' · pending' : ''}</span>`;
      block.addEventListener('click', (e) => {
        e.stopPropagation();
        if (canManage(b)) {
          startEdit(b.id);
        } else {
          toast(`${b.purpose} — booked by ${b.bookedBy}` + (b.status === 'pending' ? ' (awaiting approval)' : ''));
        }
      });
      col.appendChild(block);
    });

    if (isToday && nm >= HOUR_START * 60 && nm <= HOUR_END * 60) {
      const line = document.createElement('div');
      line.className = 'cal-now-line';
      line.style.top = (((nm - HOUR_START * 60) / 60) * HOUR_H) + 'px';
      col.appendChild(line);
    }

    calendarGrid.appendChild(col);
  });

  /* The grid is a full 24 hours tall; the box around it is only as tall as the
   * working day, which is what makes 8 AM-8 PM the default view and everything
   * outside it a scroll rather than a deletion. The header row is measured
   * rather than assumed so the twelve hours below it are all fully visible. */
  const headHeight = corner.offsetHeight || 40;
  calendarScroll.style.maxHeight =
    (headHeight + (VIEW_END_HOUR - VIEW_START_HOUR) * HOUR_H + VIEW_GUTTER * 2) + 'px';
  calendarScroll.scrollTop =
    firstDraw ? VIEW_START_HOUR * HOUR_H - VIEW_GUTTER : prevScroll;
  calendarScroll.dataset.drawn = '1';
}

prevDayBtn.addEventListener('click', () => { state.calDate = addDays(state.calDate, -1); guardCalendarDate(); renderCalendar(); });
nextDayBtn.addEventListener('click', () => { state.calDate = addDays(state.calDate, 1); renderCalendar(); });
todayBtn.addEventListener('click', () => { state.calDate = todayStr(); renderCalendar(); });
calDateInput.addEventListener('change', () => { state.calDate = calDateInput.value || todayStr(); guardCalendarDate(); renderCalendar(); });

/* ================= Rendering: rooms ================= */

function renderRoomCards() {
  const q = roomSearch.value.trim().toLowerCase();
  const minCap = parseInt(roomCapacityFilter.value) || 0;
  const today = todayStr();
  const nm = nowMinutes();
  const todaysBookings = approvedBookings().filter(b => b.date === today);

  const filtered = ROOMS.filter(r => {
    const haystack = `${r.name} ${r.floor} ${r.amenities.join(' ')}`.toLowerCase();
    return haystack.includes(q) && r.capacity >= minCap;
  });

  if (filtered.length === 0) {
    roomCardGrid.innerHTML = `<p class="empty-state">No rooms match your search.</p>`;
    return;
  }

  roomCardGrid.innerHTML = '';
  filtered.forEach(room => {
    const inUse = todaysBookings.find(b => b.roomId === room.id && toMinutes(b.startTime) <= nm && toMinutes(b.endTime) > nm);
    const open = isBookable(room);
    const free = open && !inUse;
    const card = document.createElement('div');
    card.className = 'room-card' + (open ? '' : ' room-card-closed');
    // A closed room keeps its place in the grid rather than vanishing: the
    // admin needs to see it to reopen it, and everyone else needs to know
    // the room exists but is shut.
    const status = !open
      ? '<span class="room-status closed">Out of service</span>'
      : `<span class="room-status ${free ? 'free' : 'busy'}">${free ? 'Free now' : 'Busy'}</span>`;
    card.innerHTML = `
      <div class="room-card-top">
        <div class="room-plate" style="--plate:${escapeHtml(room.color)}">${escapeHtml(room.id)}</div>
        <div>
          <h3>${escapeHtml(room.name)}</h3>
          <div class="room-floor">${escapeHtml(room.floor)}</div>
        </div>
        ${status}
      </div>
      <div class="room-capacity">${ICONS.users} Seats ${room.capacity}</div>
      <div class="amenity-tags">${room.amenities.map(a => `<span class="amenity-tag">${escapeHtml(a)}</span>`).join('')}</div>
      <div class="room-card-actions">
        <button type="button" class="btn primary book-btn" ${open ? '' : 'disabled'}>
          ${open ? 'Book this room' : 'Closed for booking'}
        </button>
        ${isAdmin() ? `<button type="button" class="btn ghost toggle-room-btn">${open ? 'Disable' : 'Enable'}</button>` : ''}
        ${isAdmin() ? `<button type="button" class="icon-btn edit-room-btn" title="Edit ${escapeHtml(room.name)}" aria-label="Edit ${escapeHtml(room.name)}">${ICONS.edit}</button>` : ''}
      </div>
    `;
    const bookBtn = card.querySelector('.book-btn');
    if (open) bookBtn.addEventListener('click', () => openModal({ roomId: room.id, date: todayStr() }));
    const toggleBtn = card.querySelector('.toggle-room-btn');
    if (toggleBtn) toggleBtn.addEventListener('click', () => setRoomActive(room, !open, toggleBtn));
    const editBtn = card.querySelector('.edit-room-btn');
    if (editBtn) editBtn.addEventListener('click', () => openRoomModal(room));
    roomCardGrid.appendChild(card);
  });
}

roomSearch.addEventListener('input', renderRoomCards);
roomCapacityFilter.addEventListener('change', renderRoomCards);

/* ================= Rendering: my bookings ================= */

myTabsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  state.myTab = btn.dataset.tab;
  myTabsEl.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === btn));
  renderMyBookings();
});

function renderMyBookings() {
  let items = getBookings().filter(b => isMine(b));
  if (state.myTab === 'upcoming') {
    items = items.filter(b => getStatus(b) !== 'past').sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  } else {
    ensureHistory();
    items = items.filter(b => getStatus(b) === 'past').sort((a, b) => (b.date + b.startTime).localeCompare(a.date + a.startTime));
  }

  myBookingsList.innerHTML = '';
  if (items.length === 0) {
    myBookingsList.innerHTML = `<p class="empty-state">No ${state.myTab} bookings.</p>`;
    return;
  }
  renderBookingGroups(myBookingsList, items, state.myTab === 'past');
}

/* Shared by both lists: series collapse to one row, single bookings render as
 * they always did, and the whole thing is broken up by day so a long list can
 * be scanned rather than read. */
function renderBookingGroups(container, items, newestFirst = false) {
  const groups = groupBookings(items);
  groups.sort((a, b) => {
    const ka = a.lead.date + a.lead.startTime, kb = b.lead.date + b.lead.startTime;
    return newestFirst ? kb.localeCompare(ka) : ka.localeCompare(kb);
  });

  let lastDay = null;
  groups.forEach(g => {
    // A series spans many days, so it is filed under the date it next occurs.
    const day = g.lead.date;
    if (day !== lastDay) {
      lastDay = day;
      const h = document.createElement('div');
      h.className = 'day-heading';
      h.innerHTML = `<span>${formatDateLong(day)}</span><span class="day-rule"></span>`;
      container.appendChild(h);
    }
    container.appendChild(g.series && g.items.length > 1
      ? createSeriesCardEl(g)
      : createBookingCardEl(g.items[0]));
  });
}

/* ================= Rendering: all bookings ================= */

function renderAllBookings() {
  const q = searchInput.value.trim().toLowerCase();
  let items = getBookings().slice().sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));

  // The list used to open on every booking ever made. What is still to come is
  // what anyone actually wants; history is a deliberate click away.
  const scope = filterScope.value;
  const today = todayStr();
  if (scope === 'upcoming') items = items.filter(b => getStatus(b) !== 'past');
  else if (scope === 'today') items = items.filter(b => b.date === today);
  else if (scope === 'week') {
    const end = addDaysStr(today, 7);
    items = items.filter(b => b.date >= today && b.date <= end);
  } else if (scope === 'past') {
    ensureHistory();
    items = items.filter(b => getStatus(b) === 'past');
  } else if (scope === 'all') ensureHistory();

  if (filterRoom.value) items = items.filter(b => b.roomId === filterRoom.value);
  if (filterDate.value) items = items.filter(b => b.date === filterDate.value);
  if (filterMine.checked) items = items.filter(b => isMine(b));
  if (q) {
    items = items.filter(b => {
      const room = getRoom(b.roomId);
      return b.purpose.toLowerCase().includes(q) ||
        b.bookedBy.toLowerCase().includes(q) ||
        (room && room.name.toLowerCase().includes(q));
    });
  }

  bookingsList.innerHTML = '';
  if (items.length === 0) {
    bookingsList.innerHTML = `<p class="empty-state">No bookings match these filters.</p>`;
    bookingsCount.textContent = '';
    return;
  }

  const groups = groupBookings(items);
  const series = groups.filter(g => g.series && g.items.length > 1).length;
  bookingsCount.textContent =
    `${groups.length} entr${groups.length === 1 ? 'y' : 'ies'} · ${items.length} booking${items.length === 1 ? '' : 's'}` +
    (series ? ` · ${series} series collapsed` : '');

  renderBookingGroups(bookingsList, items, scope === 'past');
}

function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + n);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

[filterRoom, filterDate, filterMine, filterScope].forEach(el => el.addEventListener('change', renderAllBookings));
searchInput.addEventListener('input', renderAllBookings);
clearFiltersBtn.addEventListener('click', () => {
  filterRoom.value = '';
  filterDate.value = '';
  filterMine.checked = false;
  filterScope.value = 'upcoming';
  searchInput.value = '';
  renderAllBookings();
});

/* ================= Rendering: class timetable ================= */

function renderClasses() {
  const q = classSearch.value.trim().toLowerCase();
  const term = classTermFilter.value;

  let items = CLASSES.slice().sort((a, b) =>
    (a.startTime + a.title).localeCompare(b.startTime + b.title));
  if (term) items = items.filter(c => termState(c) === term);
  if (q) {
    items = items.filter(c => {
      const room = getRoom(c.roomId);
      return c.title.toLowerCase().includes(q) ||
        c.instructor.toLowerCase().includes(q) ||
        (room && room.name.toLowerCase().includes(q));
    });
  }

  if (!items.length) {
    classList.innerHTML = `<p class="empty-state">${
      CLASSES.length ? 'No classes match this filter.'
                     : 'No classes on the timetable yet. Add one to reserve a room for a whole term.'
    }</p>`;
    return;
  }

  classList.innerHTML = '';
  items.forEach(c => {
    const room = getRoom(c.roomId);
    const meetings = meetingCount(c.meetings, c.termStart, c.termEnd);
    const days = new Set(c.meetings.map(m => m.weekday));
    const st = termState(c);
    const row = document.createElement('div');
    row.className = 'class-row class-' + st;
    row.innerHTML = `
      <div class="class-main">
        <div class="class-title-line">
          <strong>${escapeHtml(c.title)}</strong>
          ${st === 'past' ? '<span class="class-term-tag past">Finished</span>' : ''}
          ${st === 'upcoming' ? '<span class="class-term-tag upcoming">Upcoming</span>' : ''}
        </div>
        <div class="class-sub">
          ${room ? `<span class="keyplate" style="--plate:${escapeHtml(room.color)}">
            <span class="keyplate-code">${escapeHtml(room.id)}</span>
          </span>` : '<span class="class-missing-room">room removed</span>'}
          <span>${room ? escapeHtml(room.name) : ''}</span>
          ${c.instructor ? `<span class="class-instructor">${escapeHtml(c.instructor)}</span>` : ''}
        </div>
      </div>
      <div class="class-when">
        <div class="class-days">${WEEKDAYS.map((d, i) =>
          `<span class="class-day ${days.has(i) ? 'on' : ''}">${d[0]}</span>`).join('')}</div>
        <div class="class-slots">${c.meetings.slice()
          .sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime))
          .map(m => `<span class="class-slot"><b>${WEEKDAYS[m.weekday]}</b>${
            time12(m.startTime)}–${time12(m.endTime)}</span>`).join('')}</div>
      </div>
      <div class="class-term">
        <div class="class-term-dates">${c.termStart} → ${c.termEnd}</div>
        <div class="class-meetings">${meetings} meeting${meetings === 1 ? '' : 's'}</div>
      </div>
      <button type="button" class="icon-btn edit-class-btn" title="Edit ${escapeHtml(c.title)}" aria-label="Edit ${escapeHtml(c.title)}">${ICONS.edit}</button>
    `;
    row.querySelector('.edit-class-btn').addEventListener('click', () => openClassModal(c));
    classList.appendChild(row);
  });
}

[classSearch, classTermFilter].forEach(el => {
  el.addEventListener('input', renderClasses);
  el.addEventListener('change', renderClasses);
});

/* ================= Master render ================= */

/* The calendar goes to any date the user types, including one before the
 * loaded window — without this it would draw that day as empty rather than as
 * whatever was actually booked. */
function guardCalendarDate() {
  if (state.calDate < windowStart()) ensureHistory();
}

function renderActiveView() {
  renderStatGrid();
  renderRoomAvailGrid();
  renderUpcomingList();
  if (state.activeView === 'calendar') { guardCalendarDate(); renderCalendar(); }
  if (state.activeView === 'rooms') renderRoomCards();
  if (state.activeView === 'my') renderMyBookings();
  if (state.activeView === 'all') renderAllBookings();
  if (state.activeView === 'approvals') renderApprovals();
  if (state.activeView === 'people') renderPeople();
  if (state.activeView === 'classes') renderClasses();
}

/* ================= Modal / booking form ================= */

function populateRoomSelects() {
  // The booking form keeps closed rooms in the list but greys them out — an
  // option that vanishes would silently retarget a booking being edited.
  roomSelect.innerHTML = ROOMS.map(r => {
    const open = isBookable(r);
    return `<option value="${r.id}"${open ? '' : ' disabled'}>` +
      `${escapeHtml(r.name)} · seats ${r.capacity}${open ? '' : ' · out of service'}</option>`;
  }).join('');
  // The filter runs over bookings that already exist, so every room counts.
  filterRoom.innerHTML = `<option value="">All rooms</option>` +
    ROOMS.map(r => `<option value="${r.id}">${escapeHtml(r.name)} · seats ${r.capacity}</option>`).join('');
}

function updateRoomHint() {
  const room = getRoom(roomSelect.value);
  roomHint.textContent = room ? `${room.floor} · Seats ${room.capacity} · ${room.amenities.join(', ')}` : '';
  // Editing an old booking can land on a room that has since closed. Say so
  // rather than letting the save fail against the server's check.
  const closed = room && !isBookable(room);
  roomHint.classList.toggle('warning', !!closed);
  if (closed) roomHint.textContent = `${room.name} is out of service — pick another room to save this booking.`;
  submitBtn.disabled = !!closed;
  updateCapacityWarning();
}

function updateCapacityWarning() {
  const room = getRoom(roomSelect.value);
  const attendees = parseInt(attendeesInput.value) || 0;
  if (room && attendees > room.capacity) {
    capacityWarning.textContent = `Exceeds room capacity of ${room.capacity}.`;
    capacityWarning.classList.remove('hidden');
  } else {
    capacityWarning.classList.add('hidden');
  }
}

/* A class holding the slot is a hard refusal on the server, so say so while
 * the form is still open rather than after a failed submit. */
function updateClassNotice() {
  const room = getRoom(roomSelect.value);
  const date = dateInput.value;
  const start = startTimeInput.value;
  const end = endTimeInput.value;
  if (!room || !date || !start || !end || toMinutes(end) <= toMinutes(start)) {
    classNotice.classList.add('hidden');
    return false;
  }
  const hit = classClash(room.id, date, start, end);
  if (!hit) { classNotice.classList.add('hidden'); return false; }
  classNotice.innerHTML = `${ICONS.clock} <strong>${escapeHtml(hit.title)}</strong> runs ` +
    `${time12(hit.startTime)}–${time12(hit.endTime)} in ${escapeHtml(room.name)} on this day. ` +
    'Pick another time or room.';
  classNotice.classList.remove('hidden');
  return true;
}

/* Tell the user up front that this request will need an admin, so a pending
 * result is never a surprise after they submit. */
function updateFullDayHint() {
  fullDayHint.textContent =
    `Reserves ${time12(state.fullDayStart)}\u2013${time12(state.fullDayEnd)}. ` +
    (isAdmin() ? 'Approved straight away, since you are an administrator.'
               : 'An administrator has to approve it.');
}

function updateApprovalNotice() {
  if (isAdmin()) { approvalNotice.classList.add('hidden'); return; }
  const start = startTimeInput.value;
  const end = endTimeInput.value;
  const reasons = [];
  if (start === state.fullDayStart && end === state.fullDayEnd) {
    reasons.push('fullday');
  } else if (start && end && toMinutes(end) > toMinutes(start) &&
      toMinutes(end) - toMinutes(start) > state.approvalLimitMinutes) {
    reasons.push('long');
  }
  if (!recurrenceGroup.classList.contains('hidden') && recurrenceSelect.value !== 'none') reasons.push('recurring');

  if (!reasons.length) { approvalNotice.classList.add('hidden'); return; }
  approvalNotice.innerHTML = `${ICONS.clock} This booking is ${approvalReasonText(reasons)}, ` +
    `so it will be held for an administrator to approve.`;
  approvalNotice.classList.remove('hidden');
}

roomSelect.addEventListener('change', () => { updateRoomHint(); updateClassNotice(); });
dateInput.addEventListener('change', updateClassNotice);
attendeesInput.addEventListener('input', updateCapacityWarning);
[startTimeInput, endTimeInput].forEach(el => el.addEventListener('input', () => {
  updateApprovalNotice();
  updateClassNotice();
}));

recurrenceSelect.addEventListener('change', () => {
  recurrenceUntilWrap.classList.toggle('hidden', recurrenceSelect.value === 'none');
  updateApprovalNotice();
});

/* Ticking "full day" takes the times over: it writes the working day into the
 * fields and locks them, so what will be booked stays visible rather than
 * hiding behind a flag. Unticking hands back whatever was there before. */
let timesBeforeFullDay = null;

function applyFullDay(on) {
  if (on) {
    timesBeforeFullDay = { start: startTimeInput.value, end: endTimeInput.value };
    startTimeInput.value = state.fullDayStart;
    endTimeInput.value = state.fullDayEnd;
  } else if (timesBeforeFullDay) {
    startTimeInput.value = timesBeforeFullDay.start;
    endTimeInput.value = timesBeforeFullDay.end;
    timesBeforeFullDay = null;
  }
  startTimeInput.disabled = on;
  endTimeInput.disabled = on;
  durationQuick.querySelectorAll('button').forEach(b => { b.disabled = on; });
  updateApprovalNotice();
  updateClassNotice();
}

fullDayCheck.addEventListener('change', () => applyFullDay(fullDayCheck.checked));

durationQuick.querySelectorAll('button').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!startTimeInput.value) return;
    const mins = parseInt(btn.dataset.mins);
    const total = Math.min(toMinutes(startTimeInput.value) + mins, 23 * 60 + 59);
    endTimeInput.value = `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
    updateApprovalNotice();
  });
});

function resetForm() {
  bookingForm.reset();
  bookingIdInput.value = '';
  formTitle.textContent = 'New Booking';
  submitBtn.textContent = 'Book Room';
  formError.textContent = '';
  attendeesInput.value = 1;
  capacityWarning.classList.add('hidden');
  recurrenceSelect.value = 'none';
  recurrenceUntilWrap.classList.add('hidden');
  recurrenceGroup.classList.remove('hidden');
  approvalNotice.classList.add('hidden');
  classNotice.classList.add('hidden');
  // An admin may record a meeting that already happened, so the floor on the
  // date picker is lifted for them; for everyone else it stays at today, and
  // the past-slot check below covers today's hours the picker cannot express.
  dateInput.min = isAdmin() ? '' : todayStr();
  fullDayCheck.checked = false;
  timesBeforeFullDay = null;
  startTimeInput.disabled = false;
  endTimeInput.disabled = false;
  durationQuick.querySelectorAll('button').forEach(b => { b.disabled = false; });
  updateFullDayHint();
  submitBtn.disabled = false;
  // form.reset() lands on the first option, which may be a closed room.
  const firstOpen = ROOMS.find(isBookable);
  if (firstOpen) roomSelect.value = firstOpen.id;
  updateRoomHint();
}

/* ================= Dialogs =================
 *
 * Every overlay in the app goes through here so all four behave the same way
 * for someone not using a mouse: focus moves into the dialog when it opens,
 * Tab cycles inside it instead of wandering off behind it, Escape closes the
 * topmost one, and focus returns to whatever opened it. A stack, not a single
 * slot, because a confirmation can open on top of a form. */

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])',
  'select:not([disabled])', 'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const dialogStack = [];

function focusablesIn(overlay) {
  return [...overlay.querySelectorAll(FOCUSABLE)]
    .filter(el => el.offsetParent !== null || el === document.activeElement);
}

function openDialog(overlay, onEscape, focusTarget) {
  dialogStack.push({ overlay, onEscape, restoreTo: document.activeElement });
  overlay.classList.add('open');
  overlay.removeAttribute('aria-hidden');
  const target = focusTarget || focusablesIn(overlay)[0];
  if (target) target.focus();
}

function closeDialog(overlay) {
  const i = dialogStack.findIndex(d => d.overlay === overlay);
  overlay.classList.remove('open');
  overlay.setAttribute('aria-hidden', 'true');
  if (i === -1) return;
  const [entry] = dialogStack.splice(i, 1);
  // Returning focus is the half people forget: without it, closing a dialog
  // drops the caret back at the top of the document and a keyboard user has
  // to tab all the way down to where they were.
  if (entry.restoreTo && document.contains(entry.restoreTo)) entry.restoreTo.focus();
}

document.addEventListener('keydown', (e) => {
  const top = dialogStack[dialogStack.length - 1];
  if (!top) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    top.onEscape();
    return;
  }
  if (e.key !== 'Tab') return;
  const items = focusablesIn(top.overlay);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  } else if (!top.overlay.contains(document.activeElement)) {
    e.preventDefault();
    first.focus();
  }
});

/* An in-app replacement for window.confirm.
 *
 * The native one blocks the page, ignores the theme, cannot say which of two
 * things it is about to do, and gives a destructive action exactly the same
 * weight as a harmless one. This returns a promise for the answer, so the call
 * sites read almost as they did: `if (!await confirmDialog({...})) return;` */
function confirmDialog({ title, body = '', confirmLabel = 'Confirm',
                         cancelLabel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay confirm-overlay';
    overlay.innerHTML = `
      <div class="modal confirm-modal" role="alertdialog" aria-modal="true"
           aria-labelledby="confirmTitle" aria-describedby="confirmBody">
        <div class="modal-head">
          <h2 id="confirmTitle">${escapeHtml(title)}</h2>
        </div>
        <div class="confirm-body" id="confirmBody">${
          String(body).split('\n').filter(l => l.trim())
              .map(line => `<p>${escapeHtml(line.trim())}</p>`).join('')
        }</div>
        <div class="form-actions">
          <button type="button" class="btn ghost" data-act="cancel">${escapeHtml(cancelLabel)}</button>
          <button type="button" class="btn ${danger ? 'danger' : 'primary'}"
                  data-act="ok">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const finish = (answer) => {
      closeDialog(overlay);
      overlay.remove();
      resolve(answer);
    };
    overlay.querySelector('[data-act="ok"]').addEventListener('click', () => finish(true));
    overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => finish(false));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false); });

    // Cancel takes focus, not confirm: the dialog exists to make a destructive
    // action deliberate, so Enter on arrival must never perform it.
    openDialog(overlay, () => finish(false),
               overlay.querySelector('[data-act="cancel"]'));
  });
}

/* Some questions are not yes/no. Cancelling one occurrence of a weekly
 * meeting has three answers — this one, all of them, or neither — and the
 * native confirm could only offer two, which is why it had to explain itself
 * with "OK = cancel the ENTIRE series". Each answer gets its own button here,
 * and backing out is always available. Resolves the chosen value, or null. */
function chooseDialog({ title, body = '', options }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay confirm-overlay';
    overlay.innerHTML = `
      <div class="modal confirm-modal" role="alertdialog" aria-modal="true"
           aria-labelledby="chooseTitle" aria-describedby="chooseBody">
        <div class="modal-head"><h2 id="chooseTitle">${escapeHtml(title)}</h2></div>
        <div class="confirm-body" id="chooseBody">${
          String(body).split('\n').filter(l => l.trim())
              .map(line => `<p>${escapeHtml(line.trim())}</p>`).join('')
        }</div>
        <div class="form-actions choice-actions">
          <button type="button" class="btn ghost" data-choice="">Keep it</button>
          ${options.map((o, i) => `<button type="button" class="btn ${
              o.danger ? 'danger' : 'primary'}" data-choice="${i}">${
              escapeHtml(o.label)}</button>`).join('')}
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const finish = (value) => { closeDialog(overlay); overlay.remove(); resolve(value); };
    overlay.querySelectorAll('[data-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = btn.dataset.choice;
        finish(i === '' ? null : options[Number(i)].value);
      });
    });
    overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(null); });
    openDialog(overlay, () => finish(null), overlay.querySelector('[data-choice=""]'));
  });
}

function openModal(prefill = {}) {
  resetForm();
  if (prefill.roomId) roomSelect.value = prefill.roomId;
  if (prefill.date) dateInput.value = prefill.date;
  if (prefill.startTime) startTimeInput.value = prefill.startTime;
  if (prefill.endTime) endTimeInput.value = prefill.endTime;
  updateRoomHint();
  updateApprovalNotice();
  updateClassNotice();
  openDialog(modalOverlay, closeModal, purposeInput);
}

function closeModal() {
  closeDialog(modalOverlay);
}

newBookingBtn.addEventListener('click', () => openModal({ date: state.calDate }));
closeModalBtn.addEventListener('click', closeModal);
cancelEditBtn.addEventListener('click', closeModal);
modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
function startEdit(id) {
  const booking = getBookings().find(b => b.id === id);
  if (!booking) return;
  if (!canManage(booking)) return;
  resetForm();
  bookingIdInput.value = booking.id;
  roomSelect.value = booking.roomId;
  purposeInput.value = booking.purpose;
  dateInput.value = booking.date;
  dateInput.min = '';
  startTimeInput.value = booking.startTime;
  endTimeInput.value = booking.endTime;
  if (booking.startTime === state.fullDayStart && booking.endTime === state.fullDayEnd) {
    fullDayCheck.checked = true;
    applyFullDay(true);
  }
  attendeesInput.value = booking.attendees || 1;
  notesInput.value = booking.notes || '';
  formTitle.textContent = 'Edit Booking';
  submitBtn.textContent = 'Save Changes';
  recurrenceGroup.classList.add('hidden');
  updateRoomHint();
  updateApprovalNotice();
  modalOverlay.classList.add('open');
}

async function cancelBooking(id, wholeSeries = false) {
  const booking = getBookings().find(b => b.id === id);
  if (!booking || !canManage(booking)) return;

  let scope = 'one';
  // The series row's own button says what it does, so it asks a plain question
  // rather than the three-way one a single occurrence needs.
  if (wholeSeries && booking.recurringId) {
    const n = getBookings().filter(b => b.recurringId === booking.recurringId).length;
    if (!await confirmDialog({
      title: `Cancel all ${n} occurrences?`,
      body: `Every date of “${booking.purpose}” will be cancelled.\nThis cannot be undone.`,
      confirmLabel: `Cancel all ${n}`,
      cancelLabel: 'Keep them',
      danger: true,
    })) return;
    scope = 'series';
  } else if (booking.recurringId) {
    const series = getBookings().filter(b => b.recurringId === booking.recurringId);
    if (series.length > 1) {
      const choice = await chooseDialog({
        title: `Cancel “${booking.purpose}”?`,
        body: `This date is one of ${series.length} in a repeating series.\n` +
              `You are looking at ${formatDateLong(booking.date)}, ` +
              `${time12(booking.startTime)}–${time12(booking.endTime)}.`,
        options: [
          { label: 'Just this date', value: 'one' },
          { label: `All ${series.length} dates`, value: 'series', danger: true },
        ],
      });
      if (!choice) return;
      scope = choice;
    }
  } else if (!await confirmDialog({
    title: `Cancel “${booking.purpose}”?`,
    body: `${formatDateLong(booking.date)}, ` +
          `${time12(booking.startTime)}–${time12(booking.endTime)}.\nThis cannot be undone.`,
    confirmLabel: 'Cancel booking',
    cancelLabel: 'Keep it',
    danger: true,
  })) {
    return;
  }

  api(`/api/bookings/${id}?scope=${scope}`, { method: 'DELETE' })
    .then(res => {
      if (bookingIdInput.value === id) closeModal();
      toast(res.deleted > 1 ? `Cancelled ${res.deleted} occurrences` : 'Booking cancelled', 'success');
      return refreshAll();
    })
    .catch(err => toast(err.message, 'error'));
}

bookingForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  formError.textContent = '';

  const payload = {
    roomId: roomSelect.value,
    purpose: purposeInput.value.trim(),
    date: dateInput.value,
    startTime: startTimeInput.value,
    endTime: endTimeInput.value,
    attendees: parseInt(attendeesInput.value) || 1,
    notes: notesInput.value.trim(),
  };
  const editingId = bookingIdInput.value;

  if (!payload.roomId) { formError.textContent = 'Please select a room.'; return; }
  if (!payload.purpose) { formError.textContent = 'Please give the booking a title.'; return; }
  if (!payload.date || !payload.startTime || !payload.endTime) {
    formError.textContent = 'Please fill in date and time.'; return;
  }
  if (toMinutes(payload.endTime) <= toMinutes(payload.startTime)) {
    formError.textContent = 'End time must be after start time.'; return;
  }
  if (isPastSlot(payload.date, payload.endTime)) {
    formError.textContent = 'That time slot has already passed. Please choose a later time.';
    return;
  }

  if (!editingId && recurrenceSelect.value !== 'none') {
    payload.recurrence = recurrenceSelect.value;
    payload.recurrenceUntil = recurrenceUntilInput.value;
    if (!payload.recurrenceUntil) {
      formError.textContent = 'Please choose an end date for the recurring booking.'; return;
    }
    if (payload.recurrenceUntil < payload.date) {
      formError.textContent = 'Repeat-until date must be on or after the start date.'; return;
    }
  }

  submitBtn.disabled = true;
  try {
    /* The server, not the browser, decides whether this needs approval —
     * it owns the rule and the database. */
    const res = editingId
      ? await api(`/api/bookings/${editingId}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await api('/api/bookings', { method: 'POST', body: JSON.stringify(payload) });

    closeModal();
    if (res.status === 'pending') {
      const what = res.count > 1 ? `${res.count} occurrences` : 'Booking';
      toast(`${what} submitted — awaiting admin approval (${approvalReasonText(res.reasons)}).`, 'warning', 5200);
    } else if (editingId) {
      toast('Booking updated', 'success');
    } else {
      toast(res.count > 1 ? `Booked ${res.count} occurrences` : 'Room booked', 'success');
    }
    await refreshAll();
  } catch (err) {
    formError.textContent = err.message;
  } finally {
    submitBtn.disabled = false;
  }
});

/* ================= Approvals (admin) ================= */

function renderApprovals() {
  if (!isAdmin()) return;

  if (state.approvals.length === 0) {
    approvalsList.innerHTML = `<p class="empty-state">Nothing waiting. Every request has been decided.</p>`;
  } else {
    approvalsList.innerHTML = '';
    state.approvals.forEach(req => approvalsList.appendChild(createApprovalCardEl(req)));
  }

  const decided = getBookings()
    .filter(b => b.decidedAt)
    .sort((a, b) => b.decidedAt - a.decidedAt);
  const seen = new Set();
  const unique = decided.filter(b => {
    const key = b.recurringId || b.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 6);

  if (unique.length === 0) {
    decidedList.innerHTML = `<p class="empty-state">No decisions yet.</p>`;
    return;
  }
  decidedList.innerHTML = unique.map(b => {
    const room = getRoom(b.roomId);
    return `
      <div class="mini-item">
        <div class="swatch" style="background:${escapeHtml(room ? room.color : '#999')}"></div>
        <div class="mini-info">
          <div class="mini-title">${escapeHtml(b.purpose)}
            <span class="status-pill ${b.status}">${b.status}</span></div>
          <div class="mini-meta">${escapeHtml(b.bookedBy)} &middot; ${escapeHtml(room ? room.name : '')}
            &middot; ${formatDateLong(b.date)}${b.decidedBy ? ' &middot; by ' + escapeHtml(b.decidedBy) : ''}</div>
        </div>
      </div>`;
  }).join('');
}

function createApprovalCardEl(req) {
  const room = getRoom(req.roomId);
  const dates = req.dates.slice().sort();
  const el = document.createElement('div');
  el.className = 'approval-card';
  el.innerHTML = `
    <div class="swatch" style="background:${escapeHtml(room ? room.color : '#999')}"></div>
    <div class="approval-body">
      <div class="approval-head">
        <strong>${escapeHtml(req.purpose)}</strong>
        ${req.reasons.map(r => `<span class="reason-pill ${r}">${r === 'long'
            ? formatDuration(req.durationMinutes) + ' — over the limit'
            : dates.length + ' dates — recurring'}</span>`).join('')}
      </div>
      <div class="approval-meta">
        <span>${escapeHtml(room ? room.name : 'Unknown room')}</span>
        <span>&middot;</span>
        <span>${time12(req.startTime)}–${time12(req.endTime)}</span>
        <span>&middot;</span>
        <span>${req.attendees} attendee${req.attendees == 1 ? '' : 's'}</span>
        <span>&middot;</span>
        <span>requested by ${escapeHtml(req.requestedBy)}</span>
      </div>
      <div class="approval-dates">
        ${dates.map(d => `<span class="date-chip">${formatDateLong(d)}</span>`).join('')}
      </div>
      ${req.notes ? `<div class="approval-notes">${escapeHtml(req.notes)}</div>` : ''}
      <div class="approval-controls">
        <input type="text" class="decision-note-input" placeholder="Reason (shown to the requester)">
        <button type="button" class="btn ghost danger reject-btn">Decline</button>
        <button type="button" class="btn primary approve-btn">Approve${dates.length > 1 ? ' all ' + dates.length : ''}</button>
      </div>
    </div>`;

  const noteInput = el.querySelector('.decision-note-input');
  const decide = async (action, btn) => {
    el.querySelectorAll('button').forEach(b => (b.disabled = true));
    try {
      const res = await api('/api/approvals', {
        method: 'POST',
        body: JSON.stringify({ key: req.key, action, note: noteInput.value.trim() }),
      });
      toast(action === 'approve'
        ? `Approved — ${res.count} booking${res.count === 1 ? '' : 's'} confirmed.`
        : `Declined — ${res.count} booking${res.count === 1 ? '' : 's'} released.`,
        action === 'approve' ? 'success' : 'default');
      await refreshAll();
    } catch (err) {
      toast(err.message, 'error', 5000);
      el.querySelectorAll('button').forEach(b => (b.disabled = false));
    }
  };
  el.querySelector('.approve-btn').addEventListener('click', (e) => decide('approve', e.target));
  el.querySelector('.reject-btn').addEventListener('click', (e) => decide('reject', e.target));
  return el;
}


/* ================= People (admin) ================= */

/* A person's role decides what the app lets them do, so the row states the
 * role plainly and the button says exactly what pressing it will do. */
function renderPeople() {
  if (!isAdmin()) return;

  const q = peopleSearch.value.trim().toLowerCase();
  const people = state.people.filter(p =>
    `${p.displayName} ${p.username}`.toLowerCase().includes(q));

  const admins = state.people.filter(p => p.isAdmin).length;
  peopleSummary.textContent =
    `${state.people.length} ${state.people.length === 1 ? 'person' : 'people'} · ` +
    `${admins} ${admins === 1 ? 'administrator' : 'administrators'}`;

  if (people.length === 0) {
    peopleList.innerHTML = `<p class="empty-state">No one matches that search.</p>`;
    return;
  }

  peopleList.innerHTML = '';
  people.forEach(p => peopleList.appendChild(createPersonRowEl(p)));
}

function createPersonRowEl(p) {
  const isSelf = !!(state.user && p.id === state.user.id);
  const lastAdmin = p.isAdmin && state.adminCount <= 1;
  // The server enforces both of these; the button explains them up front.
  const blocked = p.isAdmin && (isSelf || lastAdmin);

  const row = document.createElement('div');
  row.className = 'person-row' + (p.isAdmin ? ' is-admin' : '');
  row.innerHTML = `
    <span class="person-avatar">${escapeHtml(initials(p.displayName))}</span>
    <div class="person-identity">
      <div class="person-name">${escapeHtml(p.displayName)}${isSelf ? '<span class="you-tag">you</span>' : ''}</div>
      <div class="person-handle">@${escapeHtml(p.username)}</div>
    </div>
    <span class="role-pill ${p.isAdmin ? 'admin' : 'member'}">
      ${p.isAdmin ? ICONS.shield + 'Administrator' : 'Member'}
    </span>
    <div class="person-stat">
      <span class="person-stat-value">${p.bookingCount}</span>
      <span class="person-stat-label">booking${p.bookingCount === 1 ? '' : 's'}</span>
    </div>
    <div class="person-stat">
      <span class="person-stat-value">${formatDateShort(p.createdAt)}</span>
      <span class="person-stat-label">joined</span>
    </div>
    <div class="person-action"></div>`;

  const action = row.querySelector('.person-action');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn ' + (p.isAdmin ? 'ghost' : 'primary') + ' role-btn';
  btn.innerHTML = (p.isAdmin ? ICONS.arrowDown : ICONS.arrowUp) +
    (p.isAdmin ? 'Make member' : 'Make administrator');

  if (blocked) {
    btn.disabled = true;
    btn.title = isSelf
      ? 'You cannot remove your own administrator access. Ask another administrator to do it.'
      : 'This is the only administrator. Promote someone else first.';
  }

  btn.addEventListener('click', () => setRole(p, !p.isAdmin, btn));
  action.appendChild(btn);
  return row;
}

async function setRole(person, makeAdmin, btn) {
  if (!await confirmDialog(makeAdmin ? {
    title: `Make ${person.displayName} an administrator?`,
    body: 'They will be able to approve bookings, edit rooms, and promote or demote anyone here.',
    confirmLabel: 'Make administrator',
  } : {
    title: `Remove ${person.displayName}'s administrator access?`,
    body: 'They keep their account and their bookings, but can no longer approve ' +
          'requests or edit rooms.',
    confirmLabel: 'Make member',
    danger: true,
  })) return;

  btn.disabled = true;
  try {
    const res = await api(`/api/users/${person.id}`, {
      method: 'PUT',
      body: JSON.stringify({ isAdmin: makeAdmin }),
    });
    toast(res.changed
      ? `${res.displayName} is now ${res.isAdmin ? 'an administrator' : 'a member'}.`
      : `${res.displayName} was already ${res.isAdmin ? 'an administrator' : 'a member'}.`,
      'success');
    await refreshPeople();
    renderPeople();
  } catch (err) {
    toast(err.message, 'error', 5200);
    btn.disabled = false;
  }
}

peopleSearch.addEventListener('input', renderPeople);

/* ================= Rooms (admin) ================= */

function slugifyRoomName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
}

function renderRoomPreview() {
  const color = roomColorInput.value || '#1c4b73';
  const code = roomCodeInput.value.trim() || slugifyRoomName(roomNameInput.value) || 'room';
  roomPreview.innerHTML = `
    <div class="keyplate" style="--plate:${escapeHtml(color)}">
      <span class="keyplate-code">${escapeHtml(code)}</span>
    </div>
    <div class="room-preview-text">
      <strong>${escapeHtml(roomNameInput.value || 'Untitled room')}</strong>
      <span>${escapeHtml(roomFloorInput.value || 'No floor set')} · seats ${parseInt(roomCapacityInput.value) || 0}</span>
    </div>`;
}

[roomNameInput, roomCodeInput, roomFloorInput, roomCapacityInput,
 roomColorInput].forEach(el => el.addEventListener('input', renderRoomPreview));

function openRoomModal(room) {
  roomForm.reset();
  roomFormError.textContent = '';
  const editing = !!room;
  roomEditId.value = editing ? room.id : '';
  roomFormTitle.textContent = editing ? 'Edit room' : 'Add room';
  roomSubmitBtn.textContent = editing ? 'Save changes' : 'Add room';
  roomNameInput.value = editing ? room.name : '';
  roomCodeInput.value = editing ? room.id : '';
  roomCodeInput.disabled = editing;
  roomCodeHint.textContent = editing
    ? 'Existing bookings point at this code, so it cannot change.'
    : 'Letters, numbers, dash and underscore. Leave it blank to build one from the name.';
  roomFloorInput.value = editing ? room.floor : '';
  roomCapacityInput.value = editing ? room.capacity : 4;
  roomSortInput.value = editing ? (room.sort || 0) : 0;
  roomAmenitiesInput.value = editing ? room.amenities.join(', ') : '';
  roomColorInput.value = editing ? room.color : '#1c4b73';
  roomActiveInput.checked = editing ? room.active !== false : true;
  deleteRoomBtn.classList.toggle('hidden', !editing);
  renderRoomPreview();
  openDialog(roomModalOverlay, closeRoomModal, roomNameInput);
}

async function setRoomActive(room, active, btn) {
  if (!active) {
    const upcoming = getBookings().filter(
      b => b.roomId === room.id && b.date >= todayStr() && b.status !== 'rejected').length;
    const warning = upcoming
      ? `\n${upcoming} upcoming booking${upcoming === 1 ? '' : 's'} in this room ` +
        'will be kept. Cancel those separately if the room is really unavailable.'
      : '';
    if (!await confirmDialog({
      title: `Take ${room.name} out of service?`,
      body: `No one will be able to book it until you enable it again.${warning}`,
      confirmLabel: 'Take out of service',
      cancelLabel: 'Leave it open',
      danger: true,
    })) return;
  }

  btn.disabled = true;
  try {
    const res = await api(`/api/rooms/${room.id}/active`, {
      method: 'POST',
      body: JSON.stringify({ active }),
    });
    let note = active ? `${res.name} is open for booking` : `${res.name} is out of service`;
    if (!active && res.pending) {
      note += ` · ${res.pending} request${res.pending === 1 ? '' : 's'} still awaiting your decision`;
    }
    toast(note, active ? 'success' : 'warning');
    await refreshRooms();
    await refreshAll();
  } catch (err) {
    toast(err.message, 'error');
    btn.disabled = false;
  }
}

function closeRoomModal() {
  closeDialog(roomModalOverlay);
}

addRoomBtn.addEventListener('click', () => openRoomModal(null));
closeRoomModalBtn.addEventListener('click', closeRoomModal);
cancelRoomBtn.addEventListener('click', closeRoomModal);
roomModalOverlay.addEventListener('click', (e) => {
  if (e.target === roomModalOverlay) closeRoomModal();
});

roomForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  roomFormError.textContent = '';

  const editingId = roomEditId.value;
  const payload = {
    name: roomNameInput.value.trim(),
    floor: roomFloorInput.value.trim(),
    capacity: parseInt(roomCapacityInput.value) || 0,
    amenities: roomAmenitiesInput.value.split(',').map(a => a.trim()).filter(Boolean),
    color: (roomColorInput.value || '').toLowerCase(),
    sort: parseInt(roomSortInput.value) || 0,
    active: roomActiveInput.checked,
  };
  if (!editingId) payload.id = roomCodeInput.value.trim().toLowerCase();

  if (!payload.name) { roomFormError.textContent = 'Please give the room a name.'; return; }
  if (!payload.floor) { roomFormError.textContent = 'Please say which floor the room is on.'; return; }

  roomSubmitBtn.disabled = true;
  try {
    const res = editingId
      ? await api(`/api/rooms/${editingId}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await api('/api/rooms', { method: 'POST', body: JSON.stringify(payload) });
    closeRoomModal();
    toast(editingId ? `${res.name} updated` : `${res.name} added`, 'success');
    await refreshRooms();
    await refreshAll();
  } catch (err) {
    roomFormError.textContent = err.message;
  } finally {
    roomSubmitBtn.disabled = false;
  }
});

deleteRoomBtn.addEventListener('click', async () => {
  const id = roomEditId.value;
  const room = getRoom(id);
  if (!room) return;
  if (!await confirmDialog({
    title: `Delete ${room.name}?`,
    body: 'This cannot be undone.\nA room with bookings against it cannot be deleted ' +
          'until those bookings are cancelled.',
    confirmLabel: 'Delete room',
    danger: true,
  })) return;

  deleteRoomBtn.disabled = true;
  try {
    await api(`/api/rooms/${id}`, { method: 'DELETE' });
    closeRoomModal();
    toast(`${room.name} deleted`, 'success');
    await refreshRooms();
    await refreshAll();
  } catch (err) {
    roomFormError.textContent = err.message;
  } finally {
    deleteRoomBtn.disabled = false;
  }
});

/* ================= Class timetable modal ================= */

/* One row per meeting: its day, and its own hours. */
function addSlotRow(slot) {
  const row = document.createElement('div');
  row.className = 'slot-row';
  row.innerHTML = `
    <select class="slot-day" aria-label="Day">
      ${WEEKDAYS.map((d, i) =>
        `<option value="${i}"${slot && slot.weekday === i ? ' selected' : ''}>${d}</option>`).join('')}
    </select>
    <input type="time" class="slot-start" aria-label="From" value="${slot ? slot.startTime : '09:00'}" required>
    <span class="slot-dash">–</span>
    <input type="time" class="slot-end" aria-label="To" value="${slot ? slot.endTime : '10:00'}" required>
    <button type="button" class="icon-btn slot-remove" title="Remove this meeting" aria-label="Remove this meeting">
      <svg viewBox="0 0 24 24"><line x1="6" y1="6" x2="18" y2="18"/><line x1="6" y1="18" x2="18" y2="6"/></svg>
    </button>
  `;
  classSlotsEl.appendChild(row);
}

function renderSlotEditor(meetings) {
  classSlotsEl.innerHTML = '';
  const list = (meetings && meetings.length) ? meetings.slice()
    .sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime)) : [null];
  list.forEach(addSlotRow);
}

function currentSlots() {
  return [...classSlotsEl.querySelectorAll('.slot-row')].map(r => ({
    weekday: Number(r.querySelector('.slot-day').value),
    startTime: r.querySelector('.slot-start').value,
    endTime: r.querySelector('.slot-end').value,
  })).filter(m => m.startTime && m.endTime);
}

addSlotBtn.addEventListener('click', () => {
  // A new row copies the last one's hours: most classes repeat a time on
  // several days, and the ones that do not are a two-field edit away.
  const rows = classSlotsEl.querySelectorAll('.slot-row');
  const last = rows[rows.length - 1];
  addSlotRow(last ? {
    weekday: (Number(last.querySelector('.slot-day').value) + 1) % 7,
    startTime: last.querySelector('.slot-start').value,
    endTime: last.querySelector('.slot-end').value,
  } : null);
  updateMeetingCount();
});

classSlotsEl.addEventListener('click', (e) => {
  if (!e.target.closest('.slot-remove')) return;
  if (classSlotsEl.querySelectorAll('.slot-row').length <= 1) {
    toast('A class needs at least one meeting.', 'warning');
    return;
  }
  e.target.closest('.slot-row').remove();
  updateMeetingCount();
});

classSlotsEl.addEventListener('change', updateMeetingCount);

/* Shows what the timetable is saving: the number of rows this class would have
 * cost if every meeting were booked individually. */
function updateMeetingCount() {
  const n = meetingCount(currentSlots(), classTermStartInput.value, classTermEndInput.value);
  classMeetingCount.textContent = n
    ? `${n} meetings across the term — held as this one entry, not ${n} bookings.`
    : '';
}

[classTermStartInput, classTermEndInput].forEach(
  el => el.addEventListener('change', updateMeetingCount));

function openClassModal(cls) {
  classForm.reset();
  classFormError.textContent = '';
  const editing = !!cls;
  classEditId.value = editing ? cls.id : '';
  classFormTitle.textContent = editing ? 'Edit class' : 'Add class';
  classSubmitBtn.textContent = editing ? 'Save changes' : 'Add class';

  // Only open rooms can take a new class; the room a class already sits in
  // stays listed even if it has since been closed, so editing does not move it.
  classRoomSelect.innerHTML = ROOMS
    .filter(r => isBookable(r) || (editing && r.id === cls.roomId))
    .map(r => `<option value="${r.id}">${escapeHtml(r.name)} · seats ${r.capacity}</option>`)
    .join('');

  classTitleInput.value = editing ? cls.title : '';
  classInstructorInput.value = editing ? cls.instructor : '';
  if (editing) classRoomSelect.value = cls.roomId;
  classTermStartInput.value = editing ? cls.termStart : todayStr();
  classTermEndInput.value = editing ? cls.termEnd : '';
  renderSlotEditor(editing ? cls.meetings : null);
  deleteClassBtn.classList.toggle('hidden', !editing);
  updateMeetingCount();
  openDialog(classModalOverlay, closeClassModal, classTitleInput);
}

function closeClassModal() {
  closeDialog(classModalOverlay);
}

addClassBtn.addEventListener('click', () => openClassModal(null));
closeClassModalBtn.addEventListener('click', closeClassModal);
cancelClassBtn.addEventListener('click', closeClassModal);
classModalOverlay.addEventListener('click', (e) => {
  if (e.target === classModalOverlay) closeClassModal();
});

classForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  classFormError.textContent = '';

  const editingId = classEditId.value;
  const payload = {
    roomId: classRoomSelect.value,
    title: classTitleInput.value.trim(),
    instructor: classInstructorInput.value.trim(),
    meetings: currentSlots(),
    termStart: classTermStartInput.value,
    termEnd: classTermEndInput.value,
  };
  if (!payload.title) { classFormError.textContent = 'Please give the class a title.'; return; }
  if (!payload.meetings.length) { classFormError.textContent = 'Please add at least one meeting.'; return; }

  classSubmitBtn.disabled = true;
  try {
    const path = editingId ? `/api/classes/${editingId}` : '/api/classes';
    const method = editingId ? 'PUT' : 'POST';
    let res;
    try {
      res = await api(path, { method, body: JSON.stringify(payload) });
    } catch (err) {
      // The server refuses rather than quietly evicting bookings that already
      // sit in those hours. Put that decision to the admin.
      if (!/existing booking/.test(err.message)) throw err;
      if (!await confirmDialog({
        title: editingId ? 'Move the class anyway?' : 'Schedule the class anyway?',
        body: `${err.message}\nThose bookings stay exactly as they are — nothing is ` +
              'cancelled for you.',
        confirmLabel: editingId ? 'Move it anyway' : 'Schedule it anyway',
        cancelLabel: 'Go back',
      })) {
        classSubmitBtn.disabled = false;
        return;
      }
      res = await api(path, { method, body: JSON.stringify({ ...payload, force: true }) });
    }
    closeClassModal();
    let note = editingId ? `${res.title} updated` : `${res.title} added to the timetable`;
    if (res.clashes) note += ` · ${res.clashes} existing booking${res.clashes === 1 ? '' : 's'} left in place`;
    toast(note, res.clashes ? 'warning' : 'success');
    await refreshClasses();
    await refreshAll();
  } catch (err) {
    classFormError.textContent = err.message;
  } finally {
    classSubmitBtn.disabled = false;
  }
});

deleteClassBtn.addEventListener('click', async () => {
  const id = classEditId.value;
  const cls = CLASSES.find(c => c.id === id);
  if (!cls) return;
  if (!await confirmDialog({
    title: `Remove ${cls.title} from the timetable?`,
    body: 'The room is freed for the whole term.\nThis cannot be undone.',
    confirmLabel: 'Remove class',
    danger: true,
  })) return;

  deleteClassBtn.disabled = true;
  try {
    await api(`/api/classes/${id}`, { method: 'DELETE' });
    closeClassModal();
    toast(`${cls.title} removed`, 'success');
    await refreshClasses();
    await refreshAll();
  } catch (err) {
    classFormError.textContent = err.message;
  } finally {
    deleteClassBtn.disabled = false;
  }
});

/* ================= Init ================= */

async function boot() {
  let me;
  try {
    const res = await fetch('/api/me');
    if (!res.ok) { window.location.href = '/login.html'; return; }
    me = await res.json();
  } catch (err) {
    document.body.innerHTML =
      '<p style="padding:3rem;font:600 1rem Inter,sans-serif">' +
      'Cannot reach the Roombase server. Start it with <code>python3 server.py</code>.</p>';
    return;
  }

  state.user = me.user;
  state.pendingCount = me.pendingCount || 0;
  state.approvalLimitMinutes = me.approvalLimitMinutes || 180;
  state.fullDayStart = me.fullDayStart || '08:00';
  state.fullDayEnd = me.fullDayEnd || '20:00';
  applyUser();
  updatePendingBadge();

  const roomData = await api('/api/rooms');
  ROOMS = roomData.rooms;
  populateRoomSelects();

  await refreshClasses();
  await refreshBookings();
  await refreshApprovals();
  await refreshPeople();

  dateInput.min = todayStr();
  availHours.textContent = `${formatHourLabel(HOUR_START)} – ${formatHourLabel(HOUR_END)}`;
  setView('dashboard');

  // Keep "now" markers and the pending queue current.
  setInterval(() => {
    refreshMe().then(refreshAll).catch(() => {});
  }, 60000);
}

boot();
