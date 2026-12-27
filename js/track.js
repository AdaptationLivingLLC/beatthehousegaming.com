// track.js — counts a page view for the site's own analytics (admin portal).
// Sends the page path, where the visitor came from, and a utm_source tag
// if the link carried one. No cookies, nothing stored in the browser.
(function() {
  try {
    if (navigator.webdriver) return;
    var data = JSON.stringify({
      p: location.pathname,
      r: document.referrer || '',
      s: new URLSearchParams(location.search).get('utm_source') || ''
    });
    var url = '/api/account?action=hit';
    var sent = navigator.sendBeacon && navigator.sendBeacon(url, new Blob([data], { type: 'application/json' }));
    if (!sent) fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data, keepalive: true }).catch(function() {});
  } catch (e) { /* analytics must never break a page */ }
})();
