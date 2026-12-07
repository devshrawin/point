// "What is that?" button + answer card. Vanilla DOM, textContent only, scoped `.pt-id-` CSS.

import { trapDialog, type DialogHandle } from '../../ui/a11y';
import { matchPoi, type CandidatePoi } from './context';
import { IdentifyError, type IdentifyResult } from './identify';

export const CONSENT_KEY = 'point.identify.consent';
export const CONSENT_TEXT = 'Sends this camera frame and your location to your configured AI proxy.';
/** Consent wording that names where the data really goes. */
export function consentText(provider?: string): string {
  return provider === 'gemini-key' ? 'Sends this camera frame and your location directly to Google (Gemini), using your own API key.' : CONSENT_TEXT.replace('your configured AI proxy', 'your configured helper');
}

const STYLE_ID = 'pt-id-style';
const CSS = `
.pt-id-btn,.pt-id-card button{min-height:44px;min-width:44px;padding:0 16px;border:0;border-radius:22px;font:600 15px/1 system-ui,sans-serif;cursor:pointer;touch-action:manipulation}
.pt-id-btn{display:inline-flex;align-items:center;gap:8px;background:rgba(20,20,28,.78);color:#fff;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:0 2px 10px rgba(0,0,0,.35)}
.pt-id-btn[disabled]{opacity:.6;cursor:progress}
.pt-id-card{position:fixed;left:8px;right:8px;bottom:calc(env(safe-area-inset-bottom,0px) + 8px);max-width:520px;margin:0 auto;z-index:50;padding:14px;border-radius:16px;background:rgba(18,18,26,.92);color:#f2f2f6;font:14px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.5);max-height:60vh;overflow:auto}
.pt-id-card[hidden],.pt-id-consent[hidden]{display:none}
.pt-id-title{margin:0 0 6px;font-size:18px;font-weight:700}
.pt-id-kind{font-size:12px;opacity:.7;margin-left:6px;font-weight:400}
.pt-id-conf{display:flex;align-items:center;gap:8px;font-size:12px;opacity:.9;margin-bottom:8px}
.pt-id-bar{flex:1;height:6px;border-radius:3px;background:rgba(255,255,255,.18);overflow:hidden}
.pt-id-bar>i{display:block;height:100%;background:#5ec27a}
.pt-id-summary{margin:0 0 8px}
.pt-id-facts{margin:0 0 8px;padding-left:18px}
.pt-id-chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}
.pt-id-chip{padding:3px 8px;border-radius:10px;background:rgba(255,255,255,.12);font-size:11px}
.pt-id-actions{display:flex;gap:8px;justify-content:flex-end}
.pt-id-primary{background:#1f5fd6;color:#fff}
.pt-id-secondary{background:rgba(255,255,255,.14);color:#fff}
.pt-id-error{color:#ffb4a8;margin:0 0 10px}
.pt-id-shimmer{display:grid;gap:8px;margin-bottom:10px}
.pt-id-shimmer>i{display:block;height:14px;border-radius:7px;background:linear-gradient(90deg,rgba(255,255,255,.08) 25%,rgba(255,255,255,.24) 50%,rgba(255,255,255,.08) 75%);background-size:200% 100%;animation:pt-id-shine 1.2s linear infinite}
.pt-id-shimmer>i:nth-child(1){width:55%;height:20px}.pt-id-shimmer>i:nth-child(3){width:80%}
@keyframes pt-id-shine{to{background-position:-200% 0}}
@media(prefers-reduced-motion:reduce){.pt-id-shimmer>i{animation:none}}
.pt-id-consent{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.55)}
.pt-id-consent>div{max-width:360px;padding:18px;border-radius:16px;background:#1c1c26;color:#f2f2f6;font:15px/1.4 system-ui,sans-serif}
.pt-id-consent p{margin:0 0 14px}
.pt-id-consent h2{margin:0 0 8px;font-size:17px}
.pt-id-sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.pt-id-consent button{min-height:44px;min-width:44px;padding:0 16px;border:0;border-radius:22px;font:600 15px/1 system-ui,sans-serif;cursor:pointer}
`;

function ensureStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  document.head.appendChild(s);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Consent is per destination: '1:claude' (your helper), '1:gemini' (helper, Gemini), '1:gemini-key' (Google directly). */
export const consentValue = (provider?: string): string => `1:${provider ?? 'claude'}`;

export function hasConsent(provider?: string): boolean {
  try {
    return localStorage.getItem(CONSENT_KEY) === consentValue(provider);
  } catch {
    return false;
  }
}

export interface IdentifyButtonDeps {
  /** Called on each accepted press (after the one-time privacy confirmation). */
  onPress: () => void;
  /** Current identify provider, so the consent dialog says where the data goes. */
  getProvider?: () => string;
}

export interface IdentifyButton {
  readonly el: HTMLButtonElement;
  setBusy(busy: boolean): void;
  destroy(): void;
}

export function createIdentifyButton(container: HTMLElement, deps: IdentifyButtonDeps): IdentifyButton {
  ensureStyle();
  const btn = el('button', 'pt-id-btn');
  btn.type = 'button';
  btn.setAttribute('aria-label', 'What is that?');
  btn.append(el('span', undefined, '✨'), el('span', undefined, 'What is that?'));

  const askConsent = (): Promise<boolean> =>
    new Promise((resolve) => {
      const overlay = el('div', 'pt-id-consent');
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-labelledby', 'pt-id-consent-title');
      overlay.setAttribute('aria-describedby', 'pt-id-consent-text');
      const box = el('div');
      const heading = el('h2', undefined, deps.getProvider?.() === 'gemini-key' ? 'Send data to Google?' : 'Send data to your helper?');
      heading.id = 'pt-id-consent-title';
      const para = el('p', undefined, consentText(deps.getProvider?.()));
      para.id = 'pt-id-consent-text';
      let dlg: DialogHandle | null = null;
      const row = el('div', 'pt-id-actions');
      const cancel = el('button', 'pt-id-secondary', 'Cancel');
      const ok = el('button', 'pt-id-primary', 'Continue');
      const done = (v: boolean) => {
        dlg?.release();
        overlay.remove();
        resolve(v);
      };
      cancel.type = ok.type = 'button';
      cancel.onclick = () => done(false);
      ok.onclick = () => {
        try {
          localStorage.setItem(CONSENT_KEY, consentValue(deps.getProvider?.()));
        } catch {
          /* private mode: ask again next time */
        }
        done(true);
      };
      row.append(cancel, ok);
      box.append(heading, para, row);
      overlay.append(box);
      document.body.appendChild(overlay);
      dlg = trapDialog(overlay, () => done(false), { initialFocus: ok, opener: btn });
    });

  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    if (hasConsent(deps.getProvider?.())) return deps.onPress();
    void askConsent().then((yes) => yes && deps.onPress());
  });
  container.appendChild(btn);
  return {
    el: btn,
    setBusy: (busy) => {
      btn.disabled = busy;
      btn.setAttribute('aria-busy', String(busy));
    },
    destroy: () => btn.remove(),
  };
}

export interface IdentifyCardDeps {
  /** Candidate POIs (e.g. the ones sent as context); a name match enables "Set as target". */
  getPois?: () => readonly CandidatePoi[];
  onSetTarget?: (poi: CandidatePoi) => void;
  onClose?: () => void;
}

export interface IdentifyCard {
  readonly el: HTMLElement;
  showLoading(): void;
  showResult(result: IdentifyResult): void;
  showError(err: unknown): void;
  hide(): void;
  destroy(): void;
}

export function errorMessage(err: unknown): string {
  if (err instanceof IdentifyError) {
    switch (err.kind) {
      case 'no-proxy':
        return 'Add a Gemini key or proxy in Settings to use Identify';
      case 'rate-limited':
        return `Too many requests. Try again in ${err.retryAfterSec ?? 10} s.`;
      case 'network':
        return err.message === 'Timed out' ? 'The AI took too long. Try again.' : err.message === 'Could not reach Google' ? 'Could not reach Google. Check your connection.' : 'Could not reach the proxy. Check your connection.';
      case 'capture':
        return err.message || 'Camera is not ready yet.';
      case 'aborted':
        return 'Cancelled.';
      default:
        return err.message;
    }
  }
  return 'Something went wrong.';
}

export function createIdentifyCard(container: HTMLElement, deps: IdentifyCardDeps = {}): IdentifyCard {
  ensureStyle();
  const card = el('div', 'pt-id-card');
  card.hidden = true;
  // Non-modal dialog (the camera stays usable). Announcements go through a separate polite live region.
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'false');
  card.setAttribute('aria-label', 'Identification');
  const live = el('div', 'pt-id-sr');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  container.append(live, card);
  let dlg: DialogHandle | null = null;
  const release = (): void => {
    dlg?.release();
    dlg = null;
  };
  /** Move focus into the card once content is ready (not while loading, so the busy button keeps context). */
  const enter = (): void => {
    if (!dlg) dlg = trapDialog(card, close, { modal: false, opener: document.querySelector<HTMLElement>('.pt-id-btn') });
    else dlg.refocus();
  };

  function close(): void {
    card.hidden = true;
    release();
    live.textContent = '';
    deps.onClose?.();
  }
  const closeBtn = () => {
    const b = el('button', 'pt-id-secondary', 'Close');
    b.type = 'button';
    b.onclick = close;
    return b;
  };
  const reset = () => {
    card.replaceChildren();
    card.removeAttribute('aria-labelledby');
    card.hidden = false;
  };

  return {
    el: card,
    showLoading() {
      reset();
      const sh = el('div', 'pt-id-shimmer');
      sh.append(el('i'), el('i'), el('i'));
      sh.setAttribute('aria-hidden', 'true');
      const cancelBtn = el('button', 'pt-id-secondary', 'Cancel');
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('aria-label', 'Cancel identification');
      cancelBtn.setAttribute('data-testid', 'identify-cancel');
      cancelBtn.onclick = close;
      const acts = el('div', 'pt-id-actions');
      acts.append(cancelBtn);
      card.append(sh, acts);
      live.textContent = 'Identifying…';
    },
    showError(err) {
      reset();
      const row = el('div', 'pt-id-actions');
      row.append(closeBtn());
      card.append(el('p', 'pt-id-error', errorMessage(err)), row);
      live.textContent = errorMessage(err);
      enter();
    },
    showResult(r) {
      reset();
      const title = el('h3', 'pt-id-title', r.name ?? 'Not sure');
      title.id = 'pt-id-title';
      card.setAttribute('aria-labelledby', 'pt-id-title');
      if (r.kind) title.append(el('span', 'pt-id-kind', r.kind));
      card.append(title);

      const pct = Math.round(r.confidence * 100);
      const conf = el('div', 'pt-id-conf');
      const bar = el('div', 'pt-id-bar');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(pct));
      bar.setAttribute('aria-label', 'Confidence');
      const fill = el('i');
      fill.style.width = `${pct}%`;
      bar.append(fill);
      conf.append(el('span', undefined, 'Confidence'), bar, el('span', undefined, `${pct}%`));
      card.append(conf, el('p', 'pt-id-summary', r.summary));

      if (r.facts.length) {
        const ul = el('ul', 'pt-id-facts');
        for (const f of r.facts) ul.append(el('li', undefined, f));
        card.append(ul);
      }
      if (r.usedContext.length) {
        const chips = el('div', 'pt-id-chips');
        chips.setAttribute('role', 'group');
        chips.setAttribute('aria-label', 'Used context');
        for (const c of r.usedContext) chips.append(el('span', 'pt-id-chip', c));
        card.append(chips);
      }

      const row = el('div', 'pt-id-actions');
      const match = matchPoi(r.name, deps.getPois?.() ?? []);
      if (match && deps.onSetTarget) {
        const set = el('button', 'pt-id-primary', 'Set as target');
        set.type = 'button';
        set.onclick = () => {
          deps.onSetTarget?.(match);
          close();
        };
        row.append(set);
      }
      row.append(closeBtn());
      card.append(row);
      live.textContent = `${r.name ?? 'Not sure'}${r.kind ? `, ${r.kind}` : ''}. ${Math.round(r.confidence * 100)} percent confidence. ${r.summary}`;
      enter();
    },
    hide: () => {
      card.hidden = true;
      release();
      live.textContent = '';
    },
    destroy: () => {
      release();
      live.remove();
      card.remove();
    },
  };
}
