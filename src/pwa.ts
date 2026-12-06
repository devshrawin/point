// Service worker registration + "new version available" banner (self-contained, scoped .pt-pwa- CSS).

const css = `
.pt-pwa-banner{position:fixed;left:10px;right:10px;bottom:calc(env(safe-area-inset-bottom,0px) + 12px);z-index:10000;display:flex;align-items:center;gap:10px;justify-content:space-between;max-width:420px;margin:0 auto;padding:10px 12px;border-radius:12px;background:#1d2733;border:1px solid #4cc2ff;color:#f2f5f8;font:14px/1.3 system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.5)}
.pt-pwa-btn{min-height:36px;padding:0 12px;border-radius:8px;border:0;background:#4cc2ff;color:#04121c;font:inherit;font-weight:600}
.pt-pwa-x{background:transparent;border:0;color:#9aa7b4;font-size:18px;padding:0 4px}
`;

function showUpdate(worker: ServiceWorker): void {
  if (document.querySelector('.pt-pwa-banner')) return;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  const bar = document.createElement('div');
  bar.className = 'pt-pwa-banner';
  bar.setAttribute('role', 'status');
  const msg = document.createElement('span');
  msg.textContent = 'New version available';
  const reload = document.createElement('button');
  reload.className = 'pt-pwa-btn';
  reload.textContent = 'Reload';
  reload.onclick = () => {
    sessionStorage.setItem('pt-pwa-updating', '1');
    worker.postMessage('SKIP_WAITING');
  };
  const close = document.createElement('button');
  close.className = 'pt-pwa-x';
  close.setAttribute('aria-label', 'Dismiss');
  close.textContent = '×';
  close.onclick = () => bar.remove();
  bar.append(msg, reload, close);
  document.body.appendChild(bar);
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    // Clear a stale flag left by a previous update reload so it cannot trigger surprise reloads.
    sessionStorage.removeItem('pt-pwa-updating');
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`)
      .then((reg) => {
        // Re-check for a new version when the app returns to the foreground (throttled).
        let lastCheck = Date.now();
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState !== 'visible' || Date.now() - lastCheck < 30 * 60_000) return;
          lastCheck = Date.now();
          reg.update().catch(() => {});
        });
        const watch = (w: ServiceWorker | null) => {
          if (!w) return;
          w.addEventListener('statechange', () => {
            if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdate(w);
          });
        };
        if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
        reg.addEventListener('updatefound', () => watch(reg.installing));
      })
      .catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded || !sessionStorage.getItem('pt-pwa-updating')) return;
      reloaded = true;
      location.reload();
    });
  });
}

export {};
