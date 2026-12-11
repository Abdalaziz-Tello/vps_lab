// Learning cards in the lab: a non-modal toast for the card of the moment (it never takes focus, so typing a password
// or a command goes on), and the "Learning cards" library popup opened from the panel or from the toast. Both live in
// `host`, the lab's container inside its shadow root; the toast is positioned within that box, not the viewport.
import { CARD_IDS, CARD_UI, CardQueue, SeenCards, card, type Card, type CardId, type KV } from './cards';
import { POS_STEP, loadPos, savePos, toFraction, toPixels, type CardPos } from './card-pos';
import { activeIn, copyText, el, trap } from './dialog';
import type { Lang } from './i18n';

export interface CardsHandle {
  /** Queues cards that just became relevant; the first unseen one shows at once. */
  push(ids: CardId[]): void;
  /** Opens the library popup (focus moves into it and comes back to `from`, or the terminal). */
  openLibrary(from?: HTMLElement | null): void;
  /** True while the library popup is open (the limits popup waits). */
  libraryOpen(): boolean;
  /** Seen / total, for the panel button. */
  counts(): { seen: number; total: number };
  /** Called whenever the seen count changes. */
  onChange(cb: () => void): void;
  /** Shrinks the card to one line (title + Read + Got it), e.g. while something under it must stay visible. */
  setCompact(on: boolean): void;
  /** Stops watching the container's size (the elements go with the container). */
  destroy(): void;
}

function storage(): KV | null {
  try { return window.localStorage; } catch { return null; }
}

/** Body paragraphs and the try-it chip of one card. */
function cardBody(lang: Lang, c: Card, into: HTMLElement, host: HTMLElement): void {
  const ui = CARD_UI[lang];
  for (const p of c.body) into.append(el('p', undefined, p));
  if (c.try) {
    const row = el('p', 'lab-card-try');
    const chip = el('button', 'lab-chip');
    chip.type = 'button';
    chip.dir = 'ltr';
    chip.append(el('code', undefined, c.try));
    chip.addEventListener('click', () => {
      void copyText(c.try!, host).then(() => { chip.classList.add('copied'); chip.title = ui.copied; });
    });
    row.append(el('span', 'lab-card-try-label', `${ui.tryIt} `), chip);
    into.append(row);
  }
}

export function mountCards(lang: Lang, refocus: () => void, host: HTMLElement): CardsHandle {
  const ui = CARD_UI[lang];
  const seen = new SeenCards(storage());
  const queue = new CardQueue(seen);
  const listeners: (() => void)[] = [];
  const changed = () => { for (const cb of listeners) cb(); };
  const dir = lang === 'ar' ? 'rtl' : 'ltr';

  // ---- Toast ----
  const toast = el('section', 'lab-card');
  toast.dir = dir;
  toast.lang = lang;
  toast.hidden = true;
  toast.setAttribute('aria-live', 'polite');
  toast.setAttribute('aria-label', ui.label);
  host.append(toast);

  // ---- Position: the student can move the card anywhere in the lab; the place is remembered. ----
  // left/top are relative to `host` (the toast is absolutely positioned in it); pointer and rect values are viewport ones.
  let pos: CardPos | null = loadPos(storage());
  const view = () => ({ vw: host.clientWidth, vh: host.clientHeight });
  const place = () => {
    if (toast.hidden) return;
    if (!pos) { toast.classList.remove('placed'); toast.style.left = ''; toast.style.top = ''; return; }
    toast.classList.add('placed');
    const r = toast.getBoundingClientRect();
    const { left, top } = toPixels(pos, { w: r.width, h: r.height, ...view() });
    toast.style.left = `${left}px`;
    toast.style.top = `${top}px`;
  };
  const moveTo = (left: number, top: number) => {
    const r = toast.getBoundingClientRect();
    const h = host.getBoundingClientRect();
    pos = toFraction(left - h.left, top - h.top, { w: r.width, h: r.height, ...view() });
    place();
  };
  const resetPos = () => { pos = null; savePos(storage(), null); place(); };
  const sizeWatch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => place());
  sizeWatch?.observe(host);
  const grip = (head: HTMLElement) => {
    const g = el('button', 'lab-card-grip', '⠿');
    g.type = 'button';
    g.title = ui.move;
    g.setAttribute('aria-label', ui.move);
    g.addEventListener('keydown', (e) => {
      const r = toast.getBoundingClientRect();
      const d: Record<string, [number, number]> = { ArrowLeft: [-POS_STEP, 0], ArrowRight: [POS_STEP, 0], ArrowUp: [0, -POS_STEP], ArrowDown: [0, POS_STEP] };
      if (e.key === 'Home') { e.preventDefault(); resetPos(); return; }
      const m = d[e.key];
      if (!m) return;
      e.preventDefault();
      moveTo(r.left + m[0], r.top + m[1]);
      savePos(storage(), pos);
    });
    g.addEventListener('dblclick', resetPos);
    // Drag by the whole head (title area), not by the buttons in the card.
    let drag: { dx: number; dy: number; id: number } | null = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || (e.target instanceof Element && e.target.closest('button') && e.target !== g)) return;
      const r = toast.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, id: e.pointerId };
      head.setPointerCapture(e.pointerId);
      toast.classList.add('dragging');
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => { if (drag && e.pointerId === drag.id) moveTo(e.clientX - drag.dx, e.clientY - drag.dy); });
    const end = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      toast.classList.remove('dragging');
      savePos(storage(), pos);
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
    return g;
  };

  // One line while something under it must stay visible (setCompact); Read opens this card fully.
  let compact = false;
  let expanded = false;
  const applyCompact = () => {
    toast.classList.toggle('compact', compact && !expanded);
    place();
  };

  let showing: CardId | null = null;
  const showNext = () => {
    const id = queue.next();
    showing = id;
    expanded = false;
    if (!id) { toast.hidden = true; return; }
    const c = card(lang, id);
    toast.textContent = '';
    const head = el('div', 'lab-card-head');
    const titles = el('div', 'lab-card-titles');
    titles.append(el('span', 'lab-card-kicker', ui.label), el('h2', undefined, c.title));
    head.append(titles, grip(head));
    const body = el('div', 'lab-card-body');
    cardBody(lang, c, body, host);
    const row = el('div', 'lab-card-row');
    const all = el('button', 'lab-btn ghost', ui.all);
    all.type = 'button';
    all.setAttribute('aria-haspopup', 'dialog');
    all.addEventListener('click', () => { hideToast(); api.openLibrary(null); });
    const ok = el('button', 'lab-btn primary', ui.gotIt);
    ok.type = 'button';
    ok.addEventListener('click', () => { const hadFocus = toast.contains(activeIn(toast)); showNext(); if (toast.hidden && hadFocus) refocus(); });
    const read = el('button', 'lab-btn ghost lab-card-read', ui.read);
    read.type = 'button';
    read.addEventListener('click', () => { expanded = true; applyCompact(); });
    row.append(read, all, ok);
    toast.append(head, body, row);
    toast.hidden = false;
    applyCompact();
    changed();
  };
  const hideToast = () => { toast.hidden = true; showing = null; };

  // ---- Library ----
  let overlay: HTMLDivElement | null = null;
  let box: HTMLDivElement;
  let back: Element | null = null;
  const focusables: HTMLElement[] = [];
  let keys: ReturnType<typeof trap>;
  const closeLibrary = () => {
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    keys.off();
    if (back instanceof HTMLElement && back.isConnected && host.contains(back)) back.focus();
    else refocus();
  };
  const build = () => {
    overlay = el('div', 'lab-modal');
    overlay.hidden = true;
    overlay.dir = dir;
    overlay.lang = lang;
    box = el('div', 'lab-modal-box');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'lab-cards-title');
    overlay.append(box);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeLibrary(); });
    keys = trap(overlay, () => focusables, () => closeLibrary());
    host.append(overlay);
  };
  const renderLibrary = (): HTMLElement => {
    box.textContent = '';
    focusables.length = 0;
    const head = el('div', 'lab-modal-head');
    const h = el('h2', undefined, ui.library);
    h.id = 'lab-cards-title';
    const x = el('button', 'lab-modal-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', ui.close);
    x.addEventListener('click', closeLibrary);
    head.append(h, x);
    const scroll = el('div', 'lab-modal-scroll');
    scroll.tabIndex = 0;
    scroll.append(el('p', 'lab-modal-lead', ui.libraryLead));
    const list = el('ul', 'lab-cards');
    for (const id of CARD_IDS) {
      const c = card(lang, id);
      const li = el('li', `lab-card-item${seen.has(id) ? '' : ' unseen'}`);
      const title = el('h3', undefined, c.title);
      if (!seen.has(id)) title.append(el('span', 'lab-card-new', ui.isNew));
      li.append(title);
      cardBody(lang, c, li, host);
      list.append(li);
    }
    scroll.append(list);
    const row = el('div', 'lab-dialog-row');
    const ok = el('button', 'lab-btn primary', ui.close);
    ok.type = 'button';
    ok.addEventListener('click', closeLibrary);
    row.append(ok);
    box.append(head, scroll, row);
    focusables.push(x, scroll, ...Array.from(list.querySelectorAll<HTMLElement>('button')), ok);
    return ok;
  };

  const api: CardsHandle = {
    push(ids) {
      const current = toast.hidden ? null : showing;
      if (queue.push(ids, current)) showNext();
    },
    openLibrary(from) {
      if (!overlay) build();
      const wasOpen = !overlay!.hidden;
      if (!wasOpen) back = from ?? activeIn(host);
      const ok = renderLibrary();
      overlay!.hidden = false;
      if (!wasOpen) keys.on();
      ok.focus();
    },
    libraryOpen: () => !!overlay && !overlay.hidden,
    counts: () => ({ seen: CARD_IDS.filter((id) => seen.has(id)).length, total: CARD_IDS.length }),
    onChange(cb) { listeners.push(cb); },
    setCompact(on) { if (on === compact) return; compact = on; if (!on) expanded = false; applyCompact(); },
    destroy() { sizeWatch?.disconnect(); },
  };
  return api;
}
