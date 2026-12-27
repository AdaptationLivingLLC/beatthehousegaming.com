(async () => {
  const wall=window.BTHG.Paywall;
  document.body.classList.add('locked');
  try {
    if (new URLSearchParams(location.search).has('admin')) {
      if (await BTHG.AdminKeygen.initAdminPanel()) return;
    }
    if (!await wall.initPaywall()) return;
    const admin=wall.getAdminToken();
    const res=await fetch('/api/app-code',{
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+(admin||wall.getSessionToken())},
      body:JSON.stringify({admin:!!admin})
    });
    if (!res.ok || !res.headers.get('Content-Type')?.startsWith('text/javascript')) throw new Error();
    const script=document.createElement('script');
    script.textContent=await res.text();
    document.body.classList.remove('locked');
    document.body.appendChild(script);
    await BTHG.App.init();
    // Recheck open tabs, including when the phone wakes or restores from cache.
    let checking=false, last=Date.now();
    const verify=async () => {
      if (checking || document.hidden || Date.now()-last<30000) return;
      checking=true;
      try {
        const ok=admin ? (await fetch('/api/admin/verify',{method:'POST',headers:{Authorization:'Bearer '+admin}})).ok : await wall.checkAccess();
        if (ok) last=Date.now();
        else if (!wall.getSessionToken() || Date.now()-last>300000) location.replace('/app.html');
      } finally {checking=false}
    };
    setInterval(verify,120000);
    document.addEventListener('visibilitychange',verify);
    window.addEventListener('pageshow',verify);
  } catch {
    document.body.classList.add('locked');
    wall.showGateScreen();
    wall.showMessage('Unable to load the app. Please retry before starting a new subscription.','warning');
  }
})();
