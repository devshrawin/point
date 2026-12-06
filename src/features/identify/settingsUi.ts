// "AI identify" provider section for the Settings sheet (self-contained; the sheet only inserts the element).

import './settingsUi.css';
import { el } from '../../ui/dom';
import type { Settings } from '../../state/settings';
import { KEY_WARNING, clearGeminiKey, getGeminiKey, maskKey, setGeminiKey } from './geminiKey';
import { DEFAULT_GEMINI_MODEL, validModelId } from './shared';

type SetFn = <K extends keyof Settings>(k: K, v: Settings[K]) => void;

/** Hint under the identify toggle; '' when the current provider is ready to use. */
export function identifyHint(s: Pick<Settings, 'aiIdentify' | 'identifyProvider' | 'aircraftProxy'>): string {
  if (!s.aiIdentify) return '';
  const ready = s.identifyProvider === 'gemini-key' ? !!getGeminiKey() : !!s.aircraftProxy.trim();
  return ready ? '' : 'Add a Gemini key or proxy in Settings to use Identify';
}

export function createIdentifyProviderSection(s: Settings, set: SetFn): HTMLElement {
  const providerSel = el('select', { 'data-testid': 'set-ai-provider' },
    el('option', { value: 'claude' }, 'Claude via proxy'),
    el('option', { value: 'gemini' }, 'Gemini via proxy'),
    el('option', { value: 'gemini-key' }, 'Gemini with my key'),
  );
  providerSel.value = s.identifyProvider;

  const masked = el('p', { class: 'fine', 'data-testid': 'gemini-key-masked' });
  const keyInput = el('input', {
    type: 'password',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    placeholder: 'Paste Gemini API key',
    'aria-label': 'Gemini API key',
    'data-testid': 'set-gemini-key',
  });
  const clearBtn = el('button', { class: 'btn', type: 'button', 'data-testid': 'gemini-key-clear' }, 'Remove key');
  const model = el('input', {
    type: 'text',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    placeholder: DEFAULT_GEMINI_MODEL,
    value: s.geminiModel,
    'data-testid': 'set-gemini-model',
  });
  const keyBox = el('div', { 'data-testid': 'gemini-key-box' },
    el('label', { class: 'row text' }, el('span', {}, 'Gemini API key'), keyInput),
    el('div', { class: 'id-key-row' }, masked, clearBtn),
    el('p', { class: 'fine id-key-warn', 'data-testid': 'gemini-key-warning' }, KEY_WARNING),
    el('label', { class: 'row text' }, el('span', {}, 'Gemini model'), model),
    el('p', { class: 'fine' }, `Default ${DEFAULT_GEMINI_MODEL}. Only letters, digits, . _ - are accepted.`),
  );

  const notify = (): void => {
    keyBox.dispatchEvent(new Event('change', { bubbles: true })); // lets the sheet refresh its hint
  };
  const render = (): void => {
    const key = getGeminiKey();
    masked.textContent = key ? `Saved key: ${maskKey(key)}` : 'No key saved';
    clearBtn.hidden = !key;
    keyBox.hidden = s.identifyProvider !== 'gemini-key';
  };

  providerSel.addEventListener('change', () => {
    set('identifyProvider', providerSel.value as Settings['identifyProvider']);
    render();
  });
  keyInput.addEventListener('change', () => {
    const v = keyInput.value.trim();
    keyInput.value = '';
    if (!v) return;
    setGeminiKey(v);
    render();
    notify();
  });
  clearBtn.addEventListener('click', () => {
    clearGeminiKey();
    render();
    notify();
  });
  model.addEventListener('change', () => {
    const v = model.value.trim();
    const ok = validModelId(v);
    if (v && !ok) {
      model.value = s.geminiModel;
      return;
    }
    set('geminiModel', ok ?? '');
  });

  render();
  return el('div', { class: 'id-prov', 'data-testid': 'ai-provider-section' },
    el('label', { class: 'row text' }, el('span', {}, 'AI provider'), providerSel),
    keyBox,
  );
}
