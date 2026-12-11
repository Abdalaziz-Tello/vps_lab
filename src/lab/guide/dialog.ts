// In-component dialogs of the guide panel: the confirm dialog (Reset) and the "Lab limits" popup.
// Both trap focus while open, close on Esc, and hand focus back to where it was (the terminal keeps working).
// The lab lives in a shadow root: dialogs are appended to a container inside it, never to document.body, and the
// focused element is read from that root (document.activeElement would only be the host element).
import { limitsView, type LimitInfo, type LimitReason } from './limits';
import type { Lang } from './i18n';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The focused element inside the shadow root (or document) that holds `node`. */
export function activeIn(node: Node): Element | null {
  const r = node.getRootNode();
  return r instanceof ShadowRoot || r instanceof Document ? r.activeElement : document.activeElement;
}

/**
 * Esc closes, Tab and Shift+Tab cycle through `items()`. Listens on `target` (the dialog's own overlay, capture) while
 * the dialog is open: focus is kept inside it, so its keys pass there, and nothing is left on the page afterwards.
 */
export function trap(target: HTMLElement, items: () => HTMLElement[], close: () => void): { on(): void; off(): void } {
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); return; }
    if (e.key !== 'Tab') return;
    const list = items();
    const i = list.indexOf(activeIn(target) as HTMLElement);
    e.preventDefault();
    list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length].focus();
  };
  return {
    on: () => target.addEventListener('keydown', onKey, true),
    off: () => target.removeEventListener('keydown', onKey, true),
  };
}

/** Copies text to the clipboard (with a fallback, appended to `host`, for pages without clipboard permission). */
export async function copyText(s: string, host: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(s);
    return;
  } catch { /* fall back below */ }
  const ta = el('textarea');
  ta.value = s;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  host.append(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* nothing more to try */ }
  ta.remove();
}

interface DialogText { id: string; title: string; body: string; yes: string; no: string }
export function confirmDialog(root: HTMLElement, t: DialogText, onYes: () => void): { open(from: HTMLElement): void; isOpen(): boolean } {
  const overlay = el('div', 'lab-overlay');
  overlay.hidden = true;
  const box = el('div', 'lab-dialog');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const title = el('h3', undefined, t.title);
  title.id = `lab-dialog-title-${t.id}`;
  box.setAttribute('aria-labelledby', title.id);
  const text = el('p', undefined, t.body);
  const row = el('div', 'lab-dialog-row');
  const no = el('button', 'lab-btn', t.no);
  no.type = 'button';
  const yes = el('button', 'lab-btn primary', t.yes);
  yes.type = 'button';
  row.append(no, yes);
  box.append(title, text, row);
  overlay.append(box);
  root.append(overlay);

  let from: HTMLElement | null = null;
  const keys = trap(overlay, () => [no, yes], () => close());
  const close = () => {
    overlay.hidden = true;
    keys.off();
    from?.focus();
  };
  no.addEventListener('click', close);
  yes.addEventListener('click', () => { close(); onYes(); });
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  return {
    open(f) {
      from = f;
      overlay.hidden = false;
      keys.on();
      no.focus();
    },
    isOpen: () => !overlay.hidden,
  };
}

/**
 * The "Lab limits" popup, over the whole lab (`host`: the lab's container; the panel may be a collapsed bottom sheet).
 * Built on first use. open(reason) adds a short "what just happened" paragraph on top; open() alone is the plain list
 * from the panel button. `refocus` puts focus back on the terminal when the element focused before is gone.
 */
export function limitsDialog(lang: Lang, host: HTMLElement, refocus: () => void): {
  open(reason?: LimitReason, info?: LimitInfo, from?: HTMLElement | null, auto?: boolean): void;
} {
  let overlay: HTMLDivElement | null = null;
  let box: HTMLDivElement;
  let back: Element | null = null;
  /** When an automatic open happened: a key press already on its way (Enter, Space) must not close it unseen. */
  let autoAt = -Infinity;
  const focusables: HTMLElement[] = [];
  let keys: ReturnType<typeof trap>;

  const close = () => {
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    keys.off();
    // Back to where the student was (usually the terminal), so typing goes on at once.
    if (back instanceof HTMLElement && back.isConnected && host.contains(back)) back.focus();
    else refocus();
  };

  const build = () => {
    overlay = el('div', 'lab-modal');
    overlay.hidden = true;
    overlay.dir = lang === 'ar' ? 'rtl' : 'ltr';
    overlay.lang = lang;
    box = el('div', 'lab-modal-box');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'lab-limits-title');
    overlay.append(box);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    keys = trap(overlay, () => focusables, () => close());
    host.append(overlay);
  };

  const render = (reason?: LimitReason, info?: LimitInfo) => {
    const v = limitsView(lang, reason, info);
    box.textContent = '';
    focusables.length = 0;
    const head = el('div', 'lab-modal-head');
    const h = el('h2', undefined, v.title);
    h.id = 'lab-limits-title';
    const x = el('button', 'lab-modal-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', v.close);
    x.addEventListener('click', close);
    head.append(h, x);

    const scroll = el('div', 'lab-modal-scroll');
    scroll.tabIndex = 0; // keyboard scrolling of a long list
    if (v.intro) {
      const intro = el('p', 'lab-modal-intro', v.intro);
      intro.id = 'lab-limits-intro';
      scroll.append(intro);
      box.setAttribute('aria-describedby', intro.id);
    } else box.removeAttribute('aria-describedby');
    scroll.append(el('p', 'lab-modal-lead', v.lead));
    const list = el('ul', 'lab-limits');
    for (const it of v.items) {
      const li = el('li', `lab-limit${reasonItem(reason) === it.id ? ' hit' : ''}`);
      const top = el('p', 'lab-limit-head');
      top.append(el('strong', undefined, it.name), document.createTextNode(' · '), el('span', 'lab-limit-value', it.value));
      const reached = el('p');
      reached.append(el('span', 'lab-limit-label', `${v.reachedLabel} `), document.createTextNode(it.reached));
      const todo = el('p');
      todo.append(el('span', 'lab-limit-label', `${v.todoLabel} `), document.createTextNode(it.todo));
      li.append(top, reached, todo);
      list.append(li);
    }
    scroll.append(list, el('h3', undefined, v.simulatedTitle));
    const sim = el('ul', 'lab-simulated');
    for (const s of v.simulated) sim.append(el('li', undefined, s));
    scroll.append(sim);

    const row = el('div', 'lab-dialog-row');
    const ok = el('button', 'lab-btn primary', v.gotIt);
    ok.type = 'button';
    // A keyboard click (detail 0) within 400 ms of an automatic open is a key meant for the terminal: ignore it.
    ok.addEventListener('click', (e) => { if (e.detail === 0 && performance.now() - autoAt < 400) return; close(); });
    row.append(ok);
    box.append(head, scroll, row);
    focusables.push(x, scroll, ok);
    return ok;
  };

  return {
    open(reason, info, from, auto = false) {
      if (!overlay) build();
      if (auto) autoAt = performance.now();
      const wasOpen = !overlay!.hidden;
      if (!wasOpen) back = from ?? activeIn(host);
      const ok = render(reason, info);
      overlay!.hidden = false;
      if (!wasOpen) keys.on();
      ok.focus();
    },
  };
}

/** The list entry a reason belongs to (highlighted). */
function reasonItem(reason?: LimitReason): string | null {
  return reason === 'state_too_large' ? 'state' : null;
}
