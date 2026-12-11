// <vps-lab>: the lab as a custom element. Everything (styles, terminal, guide, cards, dialogs) lives in its shadow
// root, so the host page's CSS cannot restyle it and it cannot restyle the page.
//
//   <script type="module" src="vps-lab.js"></script>
//   <vps-lab lang="en" storage-key="vps-lab" height="600px"></vps-lab>
//
// Attributes: lang (en | ar), storage-key (localStorage key, default vps-lab), height (CSS size, default 600px).
// data-theme="light" | "dark" picks the theme (default: the visitor's colour-scheme preference).
import xtermCss from '@xterm/xterm/css/xterm.css?inline';
import labCss from './styles/lab.css?inline';
import { bootLab, type LabHandle } from './lab/main';
import { createLocalStore, type LabStore } from './lab/store';
import { UI } from './lab/ui/texts';
import { I18N, type Lang } from './lab/guide/i18n';
import { confirmDialog } from './lab/guide/dialog';

export const DEFAULT_STORAGE_KEY = 'vps-lab';

const langOf = (v: string | null): Lang => ((v ?? '').toLowerCase().startsWith('ar') ? 'ar' : 'en');
/** `600` is taken as pixels; anything else is used as a CSS size. */
const sizeOf = (v: string | null): string | null => {
  const s = (v ?? '').trim();
  if (!s) return null;
  return /^\d+(\.\d+)?$/.test(s) ? `${s}px` : s;
};

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The markup the lab boots into (no login, Server view or log out). */
function labMarkup(lang: Lang): { app: HTMLElement; undo: HTMLButtonElement; reset: HTMLButtonElement } {
  const u = UI[lang];
  const t = I18N[lang];
  const app = h('div', { id: 'lab-app', class: 'lab-app', lang });
  const toolbar = h('div', { class: 'lab-toolbar' });
  const actions = h('div', { class: 'lab-actions' });
  const undo = h('button', { type: 'button', id: 'lab-undo', class: 'lab-btn ghost', 'aria-label': u.undoLabel, title: u.undo });
  undo.disabled = true;
  undo.append(h('span', { 'aria-hidden': 'true' }, '↶ '), u.undo);
  const reset = h('button', { type: 'button', id: 'lab-reset', class: 'lab-btn ghost', 'aria-haspopup': 'dialog' }, t.reset);
  actions.append(undo, reset);
  toolbar.append(actions);
  const banners = h('div', { id: 'lab-banners' });
  const split = h('div', { class: 'lab-split', dir: 'ltr' });
  const wrap = h('div', { class: 'lab-term-wrap' });
  wrap.append(
    h('div', { id: 'lab-terminal', dir: 'ltr', role: 'group', 'aria-label': u.termLabel }),
    Object.assign(h('div', { id: 'lab-overlay', class: 'lab-overlay' }), { hidden: true }),
  );
  split.append(wrap, h('aside', { id: 'lab-panel' }));
  app.append(toolbar, banners, split);
  return { app, undo, reset };
}

export class VpsLabElement extends HTMLElement {
  static get observedAttributes(): string[] { return ['lang', 'storage-key', 'height']; }

  #root: ShadowRoot | null = null;
  #store: LabStore | null = null;
  #storeKey = '';
  #handle: (LabHandle & { destroy(): void }) | null = null;
  /** Boots and tear-downs run one after another, so a quick lang change never leaves two terminals. */
  #queue: Promise<void> = Promise.resolve();

  /** The running lab (null while booting or when not connected). */
  get lab(): LabHandle | null { return this.#handle; }

  connectedCallback(): void {
    this.#applyHeight();
    this.#schedule();
  }

  disconnectedCallback(): void {
    this.#schedule();
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    if (old === value) return;
    if (name === 'height') { this.#applyHeight(); return; }
    // lang or storage-key: the same saved server, mounted again (attributes set before connecting just wait for it).
    if (this.#root && this.isConnected) this.#schedule();
  }

  #applyHeight(): void {
    const v = sizeOf(this.getAttribute('height'));
    if (v) this.style.setProperty('--vps-lab-height', v);
    else this.style.removeProperty('--vps-lab-height');
  }

  #schedule(): void {
    this.#queue = this.#queue.then(() => this.#sync()).catch((e: unknown) => { console.error('[vps-lab]', e); });
  }

  /** Brings the element in line with its state: torn down when disconnected, otherwise (re)booted. */
  async #sync(): Promise<void> {
    this.#handle?.destroy();
    this.#handle = null;
    if (!this.isConnected) return;
    const root = this.#attach();
    const lang = langOf(this.getAttribute('lang'));
    const key = this.getAttribute('storage-key') || DEFAULT_STORAGE_KEY;
    if (!this.#store || this.#storeKey !== key) {
      this.#store = createLocalStore({ key });
      this.#storeKey = key;
    }
    root.getElementById('lab-app')?.remove();
    const { app, undo, reset } = labMarkup(lang);
    root.append(app);
    let handle: LabHandle & { destroy(): void };
    let confirm: ReturnType<typeof confirmDialog> | null = null;
    try {
      handle = await bootLab(root, { lang, store: this.#store, isBlocked: () => confirm?.isOpen() ?? false });
    } catch (e) {
      app.replaceChildren(h('p', { class: 'lab-loading', role: 'alert' }, UI[lang].loadFailed));
      throw e;
    }
    this.#handle = handle;

    undo.addEventListener('click', () => handle.undo());
    handle.onUndoState((s) => {
      undo.disabled = !s.enabled;
      undo.title = s.enabled && s.line ? `${UI[lang].undo}: ${s.line.split('\n')[0]}` : UI[lang].undo;
    });
    // Reset asks inside the lab (never window.confirm), then starts a fresh server under the same storage key.
    const t = I18N[lang];
    confirm = confirmDialog(app, { id: 'toolbar-reset', title: t.resetTitle, body: t.resetBody, yes: t.resetConfirm, no: t.cancel }, () => handle.reset());
    const overlay = app.querySelector<HTMLElement>(':scope > .lab-overlay');
    if (overlay) overlay.dir = lang === 'ar' ? 'rtl' : 'ltr';
    reset.addEventListener('click', () => confirm?.open(reset));
  }

  #attach(): ShadowRoot {
    if (this.#root) return this.#root;
    const root = this.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `${xtermCss}\n${labCss}`;
    root.append(style);
    this.#root = root;
    return root;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('vps-lab')) customElements.define('vps-lab', VpsLabElement);

declare global {
  interface HTMLElementTagNameMap { 'vps-lab': VpsLabElement }
}
