// ============================================================
// account.js — the signed-in account, as the browser sees it
//
// The login itself is an HttpOnly cookie the page cannot read. This
// module asks the server who is signed in and whether that account has
// app access, and offers sign-out and "attach my membership key".
// ============================================================
(function() {
  const BTHG = window.BTHG || {};
  let state = { user: null, access: null, providers: { google: false, apple: false }, offline: false };

  async function post(action, body) {
    const res = await fetch('/api/account?action=' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* empty body */ }
    return { ok: res.ok, status: res.status, data };
  }

  // Ask the server. On a network failure the last known answer is kept
  // and marked offline, so a dropped connection is not read as "signed out".
  async function load() {
    try {
      const res = await fetch('/api/account?action=me', { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('unavailable');
      const data = await res.json();
      state = { user: data.user || null, access: data.access || null, providers: data.providers || {}, offline: false };
    } catch (e) {
      state = Object.assign({}, state, { offline: true });
    }
    return state;
  }

  async function signOut() {
    try { await post('logout'); } catch (e) { /* cookie expires on its own */ }
    state = Object.assign({}, state, { user: null, access: null });
  }

  // Attach a membership (by its BTHG-M key, or the member session this
  // browser already holds) to the signed-in account.
  async function linkMembership(credential) {
    if (!state.user) return { ok: false };
    try {
      const result = await post('link', credential);
      if (result.ok) state = Object.assign({}, state, { access: result.data.access || null });
      return { ok: result.ok, message: result.data.error };
    } catch (e) {
      return { ok: false, message: 'Network error' };
    }
  }

  BTHG.Account = {
    load,
    signOut,
    linkMembership,
    post,
    get state() { return state; },
    get user() { return state.user; },
    get hasAccess() { return !!(state.user && state.access); },
  };
  window.BTHG = BTHG;
})();
