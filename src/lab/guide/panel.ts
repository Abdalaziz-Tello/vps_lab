// The guide panel. `panelModel` is the pure view-model (what to show); `mountPanel` renders it thinly into the DOM.
import type { Machine } from '../core/machine';
import { evaluate, type Evaluation, type Step } from './progress';
import { STAGE1, lockedWhileActive, LOCKOUT_REASON, labUser, forUser } from './steps-stage1';
import { explainEntry } from './explain';
import { I18N, fmt, type Lang } from './i18n';
import { confirmDialog, copyText, el, limitsDialog } from './dialog';
import type { LimitInfo, LimitReason } from './limits';
import type { CardsHandle } from './card-ui';

export type { Lang };
export interface LastResult { exit: number; stderr: string }
/** A hint command and its one-line explanation in the page language. */
export interface HintView { cmd: string; note: string }
export interface StepView {
  id: string;
  title: string;
  state: 'done' | 'current' | 'todo';
  /** What the step does on the server and why a real server needs it (every step; open steps show them in full). */
  what: string;
  why: string;
  body?: string;
  hints?: string[];
  /** The same commands as `hints`, each with its explanation. */
  hintItems?: HintView[];
  reason?: string;
  warning?: string;
}
export interface PanelView {
  stageTitle: string;
  progress: { n: number; total: number };
  sheetLabel: string;
  status: string;
  steps: StepView[];
  whatHappened: { text: string } | null;
  user: string;
  cwd: string;
  lockoutBanner: string | null;
  showConsole: boolean;
  consoleNote: string;
  /** True once every Stage 1 step is done. */
  complete: boolean;
  /** The end state shown once `complete`: a title and a body saying the server stays open to explore. */
  end: { title: string; body: string } | null;
}

/** What the panel shows right now. Also ticks newly passing steps in `m.s.progress`. */
type Part = Pick<PanelView, 'stageTitle' | 'progress' | 'sheetLabel' | 'status' | 'steps' | 'complete'>;

/** Stage 1: every step in order, the first undone one is current. */
function stage1Part(m: Machine, lang: Lang, steps: Step[], ev: Evaluation): Part {
  const t = I18N[lang];
  const locked = lockedWhileActive(m);
  const views: StepView[] = steps.map((s) => {
    const done = ev.done.includes(s.id);
    const state: StepView['state'] = done ? 'done' : ev.current?.id === s.id ? 'current' : 'todo';
    const v: StepView = { id: s.id, title: s.title[lang], state, what: s.what[lang], why: s.why[lang] };
    if (state === 'current') {
      const user = labUser(m);
      v.body = forUser(s.body[lang], user);
      v.hints = s.hints.map((h) => forUser(h, user));
      v.hintItems = hintItems(s, v.hints, lang).map((h) => ({ ...h, note: forUser(h.note, user) }));
      const r = s.check(m).reason;
      if (r) v.reason = r[lang];
    }
    if (state !== 'done' && locked && s.id === 's1.ufw') v.reason = LOCKOUT_REASON[lang];
    if (ev.warnings.includes(s.id)) v.warning = t.warnNoLonger;
    return v;
  });
  const n = ev.done.length;
  const total = steps.length;
  const complete = ev.current === null;
  return {
    stageTitle: t.stage1, progress: { n, total }, sheetLabel: `${t.stageShort} · ${n}/${total} ▲`, steps: views, complete,
    status: complete ? fmt(t.statusDone, { total }) : fmt(t.statusStep, { n: steps.indexOf(ev.current!) + 1, total, title: ev.current!.title[lang] }),
  };
}

/** Pairs the shown commands with the notes of the step's own hints (same order; the shown ones may name the clone). */
function hintItems(s: Step, shown: string[], lang: Lang): HintView[] {
  return shown.map((cmd, i) => ({ cmd, note: s.hintNotes[s.hints[i]]?.[lang] ?? '' }));
}

/** What the panel shows right now. Also ticks newly passing steps in `m.s.progress`. */
export function panelModel(m: Machine, lang: Lang, last: LastResult, o: { steps?: Step[] } = {}): PanelView {
  const t = I18N[lang];
  const steps = o.steps ?? STAGE1;
  const part = stage1Part(m, lang, steps, evaluate(m, steps));
  const locked = lockedWhileActive(m);

  const text = last.stderr;
  const hit = text ? explainEntry(text) : null;
  // A failed command explains itself; an http error page (curl exits 0) does too.
  const showExplain = hit && (last.exit !== 0 || hit.id.startsWith('http-'));

  // The student really lost the connection when the latest cmd/disconnect event is a disconnect (firewall or sshd).
  let lastDisconnect: 'ufw' | 'sshd' | null = null;
  for (let i = m.s.events.length - 1; i >= 0; i--) {
    const e = m.s.events[i];
    if (e.t === 'disconnect') { lastDisconnect = e.reason; break; }
    if (e.t === 'cmd') break;
  }
  const top = m.s.session.stack[m.s.session.stack.length - 1] ?? { user: 'root', cwd: '/root' };

  return {
    ...part,
    whatHappened: showExplain ? { text: hit[lang] } : null,
    user: top.user,
    cwd: top.cwd,
    lockoutBanner: locked ? LOCKOUT_REASON[lang] : null,
    showConsole: lastDisconnect !== null,
    consoleNote: lastDisconnect === 'sshd' ? t.consoleNoteSshd : t.consoleNote,
    end: part.complete ? { title: t.stage1Complete, body: t.stage1CompleteBody } : null,
  };
}

export interface PanelApi {
  onReset(): void; onConsole(): void;
  /** Focus back to the terminal (after the Lab limits popup, when the previous element is gone). */
  onRefocus?(): void;
}

const ICON = { done: '✓', current: '▶', todo: '○' } as const;

/** Inline `code` spans in step text become <code> elements. */
function richText(parent: HTMLElement, s: string): void {
  s.split(/(`[^`]+`)/).forEach((part) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const c = document.createElement('code');
      c.textContent = part.slice(1, -1);
      parent.append(c);
    } else if (part) parent.append(document.createTextNode(part));
  });
}

export interface PanelHandle {
  update(m: Machine, lastExit: number, lastStderr: string): void;
  /** Opens the "Lab limits" popup with a note on top about the limit just reached (an automatic open). */
  showLimits(reason: LimitReason, info?: LimitInfo): void;
  /** True while a confirm dialog (Reset) is open. */
  dialogOpen(): boolean;
}

/** `host`: the lab's container (inside its shadow root) that popups such as "Lab limits" cover; default the panel. */
export function mountPanel(root: HTMLElement, lang: Lang, api: PanelApi, cards?: CardsHandle, host: HTMLElement = root): PanelHandle {
  const t = I18N[lang];
  root.classList.add('lab-panel');
  root.dir = lang === 'ar' ? 'rtl' : 'ltr';
  root.lang = lang;
  root.setAttribute('role', 'complementary');
  root.setAttribute('aria-label', t.panelLabel);
  root.textContent = '';

  const toggle = el('button', 'lab-sheet-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  const body = el('div', 'lab-panel-body');
  body.id = 'lab-panel-body';
  toggle.setAttribute('aria-controls', body.id);
  const status = el('p', 'lab-status');
  status.setAttribute('aria-live', 'polite');
  const content = el('div', 'lab-content');
  const buttons = el('div', 'lab-buttons');
  body.append(content, buttons);
  root.append(toggle, status, body);

  let open = false;
  let lastLabel = '';
  const setOpen = (v: boolean) => {
    open = v;
    root.classList.toggle('open', v);
    toggle.setAttribute('aria-expanded', String(v));
    toggle.textContent = `${lastLabel.replace('▲', v ? '▼' : '▲')}`;
  };
  toggle.addEventListener('click', () => setOpen(!open));

  // Reset confirmations: in-page dialogs (focus trapped, Esc closes).
  const dialog = confirmDialog(root, { id: 'reset', title: t.resetTitle, body: t.resetBody, yes: t.resetConfirm, no: t.cancel }, () => api.onReset());
  const limits = limitsDialog(lang, host, () => api.onRefocus?.());

  /** A chip that copies a command when clicked. */
  function chip(h: string): HTMLButtonElement {
    const b = el('button', 'lab-chip');
    b.type = 'button';
    b.dir = 'ltr';
    b.title = t.copyHint;
    b.append(el('code', undefined, h));
    b.addEventListener('click', () => {
      void copyText(h, root).then(() => {
        b.classList.add('copied');
        status.textContent = `${t.copied}: ${h}`;
        setTimeout(() => b.classList.remove('copied'), 1200);
      });
    });
    return b;
  }

  /** Chips that copy a command when clicked. */
  function chipsFor(cmds: string[]): HTMLElement {
    const chips = el('div', 'lab-chips');
    chips.dir = 'ltr';
    for (const h of cmds) chips.append(chip(h));
    return chips;
  }

  /** Each chip with its one-line explanation under it (the note follows the page language). */
  let noteSeq = 0;
  function hintList(items: HintView[]): HTMLElement {
    const list = el('ul', 'lab-hint-list');
    for (const x of items) {
      const li = el('li', 'lab-hint');
      const b = chip(x.cmd);
      li.append(b);
      if (x.note) {
        const note = el('span', 'lab-hint-note');
        note.id = `lab-hint-note-${++noteSeq}`;
        richText(note, x.note);
        b.setAttribute('aria-describedby', note.id);
        li.append(note);
      }
      list.append(li);
    }
    return list;
  }

  /** "What this step does" / "Why we need it" as a description list. */
  function whatWhy(s: StepView): HTMLElement {
    const dl = el('dl', 'lab-ww');
    const dd1 = el('dd');
    richText(dd1, s.what);
    const dd2 = el('dd');
    richText(dd2, s.why);
    dl.append(el('dt', undefined, t.whatTitle), dd1, el('dt', undefined, t.whyTitle), dd2);
    return dl;
  }
  /** Steps whose "What and why" the student opened: kept open across re-renders. */
  const openWhy = new Set<string>();

  function render(v: PanelView): void {
    lastLabel = v.sheetLabel;
    toggle.textContent = v.sheetLabel.replace('▲', open ? '▼' : '▲');
    status.textContent = v.status;
    content.textContent = '';

    content.append(el('h2', 'lab-title', v.stageTitle));
    const bar = el('div', 'lab-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', t.progress);
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', String(v.progress.total));
    bar.setAttribute('aria-valuenow', String(v.progress.n));
    const fill = el('div', 'lab-bar-fill');
    fill.style.width = `${Math.round((v.progress.n / v.progress.total) * 100)}%`;
    bar.append(fill);
    const count = el('p', 'lab-count', `${v.progress.n}/${v.progress.total}`);
    count.dir = 'ltr';
    content.append(bar, count);

    if (v.lockoutBanner) {
      const b = el('div', 'lab-banner');
      b.setAttribute('role', 'alert');
      b.append(el('strong', undefined, `⚠ ${t.lockoutTitle}: `), document.createTextNode(v.lockoutBanner));
      content.append(b);
    }

    const list = el('ol', 'lab-steps');
    list.setAttribute('aria-label', t.steps);
    for (const s of v.steps) {
      const li = el('li', `lab-step ${s.state}${s.warning ? ' warn' : ''}`);
      li.dataset.step = s.id;
      if (s.state === 'current') li.setAttribute('aria-current', 'step');
      const head = el('div', 'lab-step-head');
      const icon = el('span', 'lab-icon', s.warning ? '⚠' : ICON[s.state]);
      icon.setAttribute('aria-hidden', 'true');
      const vis = el('span', 'lab-sr', s.state === 'done' ? t.stateDone : s.state === 'current' ? t.stateCurrent : t.stateTodo);
      head.append(icon, vis, el('span', 'lab-step-title', s.title));
      li.append(head);
      if (s.warning) li.append(el('p', 'lab-warn', `${t.warningPrefix} ${s.warning}`));
      if (s.body) {
        const p = el('p', 'lab-step-body');
        richText(p, s.body);
        li.append(p, whatWhy(s));
      } else {
        const more = el('details', 'lab-ww-more');
        more.open = openWhy.has(s.id);
        more.append(el('summary', undefined, t.whatWhy), whatWhy(s));
        more.addEventListener('toggle', () => { if (more.open) openWhy.add(s.id); else openWhy.delete(s.id); });
        li.append(more);
      }
      if (s.reason) {
        const r = el('p', 'lab-reason');
        r.append(el('strong', undefined, `${t.notYet} `));
        richText(r, s.reason);
        li.append(r);
      }
      if (s.hints) {
        li.append(el('p', 'lab-hints-title', t.usefulNow));
        const chips = s.hintItems ? hintList(s.hintItems) : chipsFor(s.hints);
        li.append(chips, el('p', 'lab-copy-hint', t.copyHint));
      }
      list.append(li);
    }
    content.append(list);

    if (v.end) {
      const box = el('section', 'lab-end');
      box.setAttribute('aria-label', v.end.title);
      box.append(el('h3', 'lab-done', v.end.title));
      const p = el('p');
      richText(p, v.end.body);
      box.append(p);
      content.append(box);
    }

    if (v.whatHappened) {
      const box = el('section', 'lab-happened');
      box.append(el('h3', undefined, t.whatHappened));
      const p = el('p');
      richText(p, v.whatHappened.text);
      box.append(p);
      content.append(box);
    }

    const where = el('p', 'lab-where');
    where.dir = lang === 'ar' ? 'rtl' : 'ltr';
    where.append(el('span', undefined, `${t.user}: `), el('code', undefined, v.user), el('span', undefined, `  ${t.folder}: `), el('code', undefined, v.cwd));
    content.append(where);

    if (v.showConsole) {
      const note = el('p', 'lab-console-note');
      richText(note, v.consoleNote);
      content.append(note);
    }

    buttons.textContent = '';
    const reset = el('button', 'lab-btn', t.reset);
    reset.type = 'button';
    reset.addEventListener('click', () => dialog.open(reset));
    buttons.append(reset);
    if (v.showConsole) {
      const c = el('button', 'lab-btn primary', t.console);
      c.type = 'button';
      c.addEventListener('click', () => api.onConsole());
      buttons.append(c);
    }
    const lim = el('button', 'lab-btn lab-limits-btn', t.labLimits);
    lim.type = 'button';
    lim.setAttribute('aria-haspopup', 'dialog');
    lim.addEventListener('click', () => limits.open(undefined, undefined, lim));
    buttons.append(lim);
    if (cards) {
      const { seen, total } = cards.counts();
      const lc = el('button', 'lab-btn lab-cards-btn', `${t.learnCards} (${seen}/${total})`);
      lc.type = 'button';
      lc.setAttribute('aria-haspopup', 'dialog');
      lc.addEventListener('click', () => cards.openLibrary(lc));
      buttons.append(lc);
    }
  }

  return {
    update(m, lastExit, lastStderr) {
      render(panelModel(m, lang, { exit: lastExit, stderr: lastStderr }));
    },
    showLimits(reason, info) { limits.open(reason, info, null, true); },
    dialogOpen: () => dialog.isOpen(),
  };
}
