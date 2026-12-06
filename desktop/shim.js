// Stands in for Capacitor on Windows: page fetches go through the local server, which has no browser CORS limits,
// and an open connection tells the server a window still shows the app.
(() => {
  const { token } = window.DESKTOP;
  async function request(o) {
    const r = await fetch('/native/http', { method: 'POST', headers: { 'content-type': 'application/json', 'x-session': token }, body: JSON.stringify(o) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  window.Capacitor = { isNativePlatform: () => false, getPlatform: () => 'desktop', Plugins: { CapacitorHttp: { request } } };
  new EventSource(`/desktop/alive?s=${encodeURIComponent(token)}`);
})();
