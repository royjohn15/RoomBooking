const THEME_KEY = 'roombase.theme';
(function initTheme() {
  const saved = localStorage.getItem(THEME_KEY) ||
    (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', saved);
})();

const form = document.getElementById('authForm');
const tabs = document.querySelectorAll('.auth-tab');
const displayNameField = document.getElementById('displayNameField');
const displayNameInput = document.getElementById('displayName');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const passwordHint = document.getElementById('passwordHint');
const authError = document.getElementById('authError');
const authSubmit = document.getElementById('authSubmit');
const authFoot = document.getElementById('authFoot');

let mode = 'login';

function setMode(next) {
  mode = next;
  authError.textContent = '';
  tabs.forEach(t => t.classList.toggle('active', t.dataset.mode === mode));
  const registering = mode === 'register';
  displayNameField.classList.toggle('hidden', !registering);
  displayNameInput.required = registering;
  passwordInput.autocomplete = registering ? 'new-password' : 'current-password';
  passwordHint.textContent = registering
    ? 'At least 8 characters, and not one of the passwords everyone uses.'
    : '';
  authSubmit.textContent = registering ? 'Create account' : 'Sign in';
  authFoot.innerHTML = registering
    ? 'Already registered? <button type="button" class="link-btn" data-switch="login">Sign in</button>'
    : 'First time here? <button type="button" class="link-btn" data-switch="register">Create an account</button>';
  document.title = (registering ? 'Create account' : 'Sign in') + ' · Roombase';
}

tabs.forEach(t => t.addEventListener('click', () => setMode(t.dataset.mode)));
document.addEventListener('click', (e) => {
  const sw = e.target.closest('[data-switch]');
  if (sw) setMode(sw.dataset.switch);
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.textContent = '';
  authSubmit.disabled = true;
  const body = {
    username: usernameInput.value.trim(),
    password: passwordInput.value,
  };
  if (mode === 'register') body.displayName = displayNameInput.value.trim();

  try {
    const res = await fetch('/api/' + (mode === 'register' ? 'register' : 'login'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      authError.textContent = data.error || 'Something went wrong. Please try again.';
      authSubmit.disabled = false;
      return;
    }
    window.location.href = '/index.html';
  } catch (err) {
    authError.textContent = 'Cannot reach the server. Is it running?';
    authSubmit.disabled = false;
  }
});

// Already signed in? Skip straight through.
fetch('/api/me').then(r => { if (r.ok) window.location.replace('/index.html'); });

setMode('login');
usernameInput.focus();
