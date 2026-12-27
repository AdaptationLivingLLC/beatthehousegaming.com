// ============================================================
// login.js — sign-in page behaviour
//
// The forms on login.html are plain HTML forms that post straight to
// /api/account, so they work without this script and the browser's
// password manager sees a normal sign-in. This script only switches
// between the panes, shows the server's message, and reveals the
// Google / Apple buttons when those are switched on.
// ============================================================
(function() {
  const MESSAGES = {
    check_email: ['ok', 'Check your inbox. We sent a link to confirm your email; open it, then sign in here.'],
    verified: ['ok', 'Email confirmed. Sign in to open the app.'],
    reset_sent: ['ok', 'If that email has an account, a reset link is on its way. It works for one hour.'],
    bad_credentials: ['error', 'Wrong email or password. If you just signed up, confirm your email first.'],
    too_many: ['error', 'Too many attempts. Wait 15 minutes, or reset your password.'],
    bad_email: ['error', 'Enter a valid email address.'],
    weak_password: ['error', 'Use a password of at least 10 characters.'],
    link_invalid: ['error', 'That link has expired or was already used. If your email is already confirmed, just sign in.'],
    provider_off: ['error', 'That sign-in option is not available yet. Use your email and password.'],
    provider_failed: ['error', 'Sign-in was cancelled or could not be confirmed. Try again.'],
    provider_unverified: ['error', 'That account has no confirmed email address, so it cannot be used to sign in here.'],
    trial_needs_account: ['ok', 'Create your account first. Confirm your email and sign in to continue to Stripe. Your trial starts only after checkout.'],
    server_error: ['error', 'Something went wrong on our side. Try again in a moment.'],
  };
  const PANES = ['signin', 'signup', 'forgot', 'reset', 'verify'];
  const params = new URLSearchParams(location.search);
  const trial = params.get('next') === 'trial';
  if (trial) for (const form of document.querySelectorAll('form')) {
    const next = document.createElement('input');
    next.type = 'hidden';
    next.name = 'next';
    next.value = 'trial';
    form.append(next);
  }
  const el = (id) => document.getElementById(id);

  function show(mode) {
    if (!PANES.includes(mode)) mode = 'signin';
    for (const name of PANES) el('pane-' + name).hidden = name !== mode;
    document.title = ({ signin: 'Sign in', signup: 'Create account', forgot: 'Reset password', reset: 'New password', verify: 'Confirm email' })[mode] + ' | Roulette Breaker';
    const first = el('pane-' + mode).querySelector('input:not([type=hidden]), .lg-submit');
    // Leave focus alone when a field is already filled, so autofill is not disturbed.
    if (first && !first.value && matchMedia('(hover: hover)').matches) first.focus();
  }

  const resetToken = params.get('reset');
  let mode = params.get('mode') || 'signin';
  if (resetToken && /^[a-f0-9]{64}$/.test(resetToken)) {
    el('reset-token').value = resetToken;
    mode = 'reset';
  }

  const verifyToken = params.get('verify');
  if (verifyToken && /^[a-f0-9]{64}$/.test(verifyToken)) {
    el('verify-token').value = verifyToken;
    mode = 'verify';
  }

  // Carry the typed email from one pane to the next.
  const email = params.get('email');
  if (email) for (const id of ['signin-email', 'signup-email', 'forgot-email']) el(id).value = email;

  const message = MESSAGES[params.get('msg')];
  if (message) {
    const box = el('lg-msg');
    box.textContent = message[1];
    box.className = 'lg-msg lg-msg-' + message[0];
    box.hidden = false;
  }
  show(mode);

  // Keep the token out of the address bar, history and any later Referer.
  if (params.toString()) history.replaceState(null, '', location.pathname);

  document.addEventListener('click', (event) => {
    const link = event.target.closest('[data-mode]');
    if (link) {
      event.preventDefault();
      const from = document.querySelector('.lg-pane:not([hidden]) input[type=email]');
      const to = el('pane-' + link.dataset.mode).querySelector('input[type=email]');
      if (from && to && from.value) to.value = from.value;
      el('lg-msg').hidden = true;
      show(link.dataset.mode);
      return;
    }
    const toggle = event.target.closest('[data-show]');
    if (toggle) {
      const input = el(toggle.dataset.show);
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      toggle.textContent = reveal ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
    }
  });

  // One submission at a time; passwords always go up as type=password.
  for (const form of document.querySelectorAll('form')) {
    form.addEventListener('submit', () => {
      for (const input of form.querySelectorAll('.lg-pw input')) input.type = 'password';
      const button = form.querySelector('.lg-submit');
      button.disabled = true;
      button.textContent = 'One moment…';
    });
  }
  // Coming back with the Back button must not leave a disabled button behind.
  window.addEventListener('pageshow', () => {
    for (const button of document.querySelectorAll('.lg-submit')) {
      if (button.disabled) location.reload();
    }
  });

  // Already signed in? Go to the app. Otherwise reveal enabled providers.
  fetch('/api/account?action=me', { headers: { Accept: 'application/json' } })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (!data) return;
      if (data.user && mode !== 'reset' && mode !== 'verify') { location.replace(trial && !data.access ? '/billing.html#continue' : '/app.html'); return; }
      const on = data.providers || {};
      for (const group of document.querySelectorAll('.lg-providers')) {
        let any = false;
        for (const link of group.querySelectorAll('[data-provider]')) {
          link.hidden = !on[link.dataset.provider];
          any = any || !link.hidden;
        }
        group.hidden = !any;
      }
    })
    .catch(() => {});
})();
