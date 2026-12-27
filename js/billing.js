(() => {
  const el = id => document.getElementById(id);
  window.addEventListener("hashchange", () => { if (location.hash.startsWith("#checkout=")) location.reload(); });
  const checkout = new URLSearchParams(location.hash.slice(1)).get('checkout');
  const pending = 'bthg_pending_checkout';
  if (checkout) {
    history.replaceState(null,'',location.pathname);
    if (/^cs_live_[a-zA-Z0-9]{16,220}$/.test(checkout)) {
      try { sessionStorage.setItem(pending,checkout); } catch {}
    }
  }
  let session = checkout;
  try { session ||= sessionStorage.getItem(pending); } catch {}
  const show = (title, description) => {
    el('offer').hidden = true;
    el('confirmed').hidden = false;
    el('status').textContent = title;
    el('status-body').textContent = description;
  };
  async function confirm() {
    el('retry').hidden = true;
    show('Confirming access…', 'We’re waiting for Stripe to confirm your membership. Please keep this page open.');
    for (let n=0; n<10; n++) {
      try {
        const res = await fetch('/api/membership',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({checkout:session})});
        const data = await res.json();
        if (res.status === 200 && data.key && data.session) {
          try {
            localStorage.setItem('bthg_session_v2',data.session);
            localStorage.setItem('bthg_session_v2_exp',String(Date.parse(data.expiresAt)));
            sessionStorage.removeItem(pending);
          } catch {}
          // Signed in? Attach the membership to the account (the webhook
          // normally has already; this covers a checkout started signed out).
          fetch('/api/account?action=link',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:data.key})}).catch(()=>{});
          show('Access confirmed', data.state === 'trialing' ?
            'Your free trial ends ' + new Date(data.expiresAt).toLocaleString() + '. Then $44.79 monthly unless you cancel.' :
            'Your Roulette Breaker membership is active.');
          el('access').hidden = false;
          el('member-key').value = data.key;
          return;
        }
        if (res.status !== 202 && res.status !== 503) break;
      } catch {}
      await new Promise(resolve => setTimeout(resolve,2500));
    }
    show('Check membership', 'We could not confirm access yet. Please check again or contact support with your checkout email. Do not start a second subscription.');
    el('retry').hidden = false;
  }
  el('retry').onclick = confirm;
  el('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(el('member-key').value);
      el('copy').textContent = 'Key copied';
    } catch {
      el('member-key').select();
      el('copy').textContent = 'Copy the selected key';
    }
  };
  if (location.hash === '#unavailable') {
    show('Checkout unavailable', 'Please try again later. Existing customers can still manage billing below.');
  } else if (session) confirm();
  else if (location.hash === '#existing') {
    show('Already linked', 'Your account already has access or a subscription. Check your app or manage your existing subscription below.');
    el('open-app').hidden = false;
  }
  else {
    if (location.hash === '#manage') el('manage').focus();
    if (location.hash === '#continue') el('checkout').textContent = 'Continue to Stripe →';
    const displayAccess = result => {
      if (!result) return;
      el('open-app').hidden = false;
      if (result.state === 'owner') {
        show('Owner access', 'You already have access to Roulette Breaker.');
        return;
      }
      const label = result.canceling ? 'Access ends ' : result.state === 'trialing' ? 'Trial ends ' : 'Access through ';
      show(result.state === 'trialing' ? 'Trial active' : 'Access active',label + new Date(result.expiresAt).toLocaleString() + '.');
    };
    fetch('/api/account?action=me').then(r => r.ok ? r.json() : null)
      .then(data => displayAccess(data?.access)).catch(()=>{});
    let token;
    try { token = localStorage.getItem('bthg_session_v2'); } catch {}
    if (token) fetch('/api/verify-session',{method:'POST', headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:'{}'})
      .then(r=>r.ok ? r.json() : null).then(result => {
        if (!result?.valid) return;
        displayAccess(result);
      }).catch(()=>{});
  }
})();
