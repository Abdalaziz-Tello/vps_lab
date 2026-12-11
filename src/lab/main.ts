// Lab boot: terminal + guide panel inside the shadow root of a <vps-lab> element (element.ts builds the markup), saved
// in this browser by a LabStore (store.ts).
//
// This started as a copy of the portfolio's main.ts. What the portfolio has and this lab leaves out is marked with
// "(portfolio: ...)" where it used to plug in, so it can come back as optional hooks: the Server view panel, Stage 2
// (repository picker, restart, repository downloads), the server sync (command log, conflicts, online/offline, daily
// limits) and the page's login banners.
import './commands/index'; // register commands before Machine.fresh() seeds /usr/bin
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Shell } from './shell/exec';
import { XtermTty } from './tty/xterm-tty';
import { makeCompleter } from './tty/complete';
import { readCommand } from './tty/read-command';
import { lastLoginLine } from './tty/login';
import { loginBanner, tryReconnect, looseSshKeys } from './commands/ssh';
import { sshPort } from './sim/sshd';
import { onReboot } from './commands/system';
import { formatShellError } from './shell/parser';
import { mountPanel } from './guide/panel';
import type { Lang } from './guide/i18n';
import { stripAnsi } from './tty/scripted-tty';
import type { LabStore, Notice, NoticeInfo } from './store';
import { UI, noticeRole, noticeText } from './ui/texts';
import { termTheme } from './ui/theme';
import { onLabLimit } from './core/limits';
import type { LimitInfo, LimitReason } from './guide/limits';
import { AutoOpenQueue } from './guide/auto-open';
import { mountCards } from './guide/card-ui';
import { cardsAfter, cardsBefore } from './guide/cards';
import { UndoStack } from './core/undo';

/** System monospace fonts only: nothing is downloaded, and the cell size is measured right away. */
export const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace';

/** The Undo button: `line` is the command the next press undoes. */
export interface UndoState { enabled: boolean; line?: string }
export interface LabHandle {
  /** Saves now; `ok` when nothing unsaved is left. */
  flushAll(): Promise<{ ok: boolean }>;
  /** Undo the last command typed at the login shell's prompt (does nothing unless undoState().enabled). */
  undo(): void;
  /** Called whenever the Undo button should change (enabled or not, which command). */
  onUndoState(cb: (s: UndoState) => void): void;
  /** A fresh server: forgets the saved copy, keeps the command history and the terminal. Asks nothing (callers confirm). */
  reset(): void;
}
export interface LabOptions {
  lang: Lang;
  store: LabStore;
  /** True while a dialog outside the lab's own panel (the toolbar's Reset confirm) is open: limits popups wait. */
  isBlocked?: () => boolean;
}

/**
 * Boots the lab in `root`, which must hold the markup element.ts builds (#lab-app, #lab-banners, #lab-terminal,
 * #lab-overlay, #lab-panel). Resolves once the terminal is up; the shell loop keeps running in the background.
 * `destroy()` saves the current machine, disposes the terminal and removes every listener the lab added outside `root`.
 */
export async function bootLab(root: ShadowRoot, o: LabOptions): Promise<LabHandle & { destroy(): void }> {
  const { lang, store } = o;
  const u = UI[lang];
  const host = root.host as HTMLElement;
  const $ = (id: string) => root.getElementById(id) as HTMLElement | null;
  const app = $('lab-app')!;
  const el = $('lab-terminal')!;
  /** Undo what the lab registered outside its own markup (window, document, module hooks). */
  const cleanups: (() => void)[] = [];
  let destroyed = false;

  // (portfolio: waited for the self-hosted IBM Plex Mono here; the component uses system fonts.)
  const term = new Terminal({
    convertEol: false, // XtermTty.write converts \n itself
    cursorBlink: true,
    scrollback: 5000,
    fontSize: 14,
    fontFamily: MONO_FONT,
    theme: termTheme(host, app),
  });
  // Theme: the element's data-theme attribute, else the visitor's colour-scheme preference.
  const applyTheme = () => { term.options.theme = termTheme(host, app); };
  const themeWatch = new MutationObserver(applyTheme);
  themeWatch.observe(host, { attributes: true, attributeFilter: ['data-theme'] });
  cleanups.push(() => themeWatch.disconnect());
  const scheme = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null;
  scheme?.addEventListener('change', applyTheme);
  cleanups.push(() => scheme?.removeEventListener('change', applyTheme));
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  fit.fit();
  // The container is keyboard focusable and hands focus to the terminal.
  el.tabIndex = 0;
  el.addEventListener('focus', () => term.focus());

  try {
    const loaded = await store.load();
    let m = loaded.m;
    // (portfolio: re-downloaded the files of cloned repositories here and printed a line for each that failed.)
    const history = m.s.session.history;
    // The shell is created after the tty, the completer reads it lazily.
    let shell: Shell;
    const tty = new XtermTty(term, fit, { history, complete: (l, c) => makeCompleter(shell)(l, c) });
    // The element's height (or the page around it) changes: fit the terminal to its box, after layout settles.
    let fitFrame = 0;
    const sizeWatch = new ResizeObserver(() => {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(() => { if (!destroyed) tty.refit(); });
    });
    sizeWatch.observe(el);
    cleanups.push(() => { sizeWatch.disconnect(); cancelAnimationFrame(fitFrame); });

    // ---- Banners above the terminal (load and save notices) ----
    const bannersEl = $('lab-banners');
    const banner = (kind: Notice, info?: NoticeInfo) => {
      if (!bannersEl) return;
      bannersEl.querySelector(`[data-kind="${kind}"]`)?.remove();
      const b = document.createElement('div');
      b.className = 'lab-notice' + (noticeRole(kind) === 'alert' ? ' alert' : '');
      b.dataset.kind = kind;
      b.setAttribute('role', noticeRole(kind));
      b.dir = lang === 'ar' ? 'rtl' : 'ltr';
      const text = document.createElement('span');
      text.textContent = noticeText(kind, lang, info);
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'lab-btn ghost';
      close.textContent = u.dismiss;
      close.addEventListener('click', () => { b.remove(); term.focus(); });
      b.append(text, close);
      bannersEl.append(b);
    };

    // The guide panel (right-hand side). Its text follows `lang`, the terminal stays English.
    const panelEl = $('lab-panel');
    // Learning cards: a card explains a surprising behaviour the first time it happens (never takes focus).
    const cards = mountCards(lang, () => term.focus(), app);
    cleanups.push(() => cards.destroy());
    let askedSecret = false; // a password prompt appeared during the running command
    let sudoAsked = false; // sudo asked for a password at some point in this page session
    let cmdCount = 0;
    tty.onSecretPrompt((p) => {
      askedSecret = true;
      if (p.startsWith('[sudo]')) sudoAsked = true;
      cards.push(['password']);
    });
    let lastExit = 0;
    let lastOut = '';

    /** A fresh server. The saved copy is forgotten first, so no save of the old machine can bring it back. */
    const reset = () => {
      store.reset();
      // A fresh machine; the command history array is kept (same reference as the editor's).
      m = store.fresh();
      m.s.session.history = history;
      undos.clear();
      store.changed(m);
      void store.saveNow(); // Reset saves immediately
      shell = newShell();
      lastExit = 0; lastOut = '';
      tty.write('\r\n\x1b[2m[lab] environment reset: fresh server\x1b[0m\r\n');
      panel?.update(m, 0, '');
      if (tty.editor.reading) term.input('\x03'); // ends the pending prompt so the new shell's prompt shows
      refreshUndo();
      term.focus();
    };
    const panel = panelEl
      ? mountPanel(panelEl, lang, {
          onReset: reset,
          // (portfolio: onRestartStage2 and onRepo, the Stage 2 controls.)
          onRefocus() { term.focus(); },
          onConsole() {
            shell.reconnect('root', { console: true });
            store.changed(m);
            tty.write('\x1b[2m[lab] provider web console\x1b[0m\n\n');
          },
        }, cards, app)
      : null;
    cards.onChange(() => panel?.update(m, lastExit, lastOut));
    // (portfolio: the Server view panel was mounted here, and the card shrank while it was on screen.)

    const newShell = () => new Shell(m, tty, {
      // (portfolio: both hooks also recorded the command in the server's command log.)
      onRepl: () => { if (!destroyed) store.changed(m); },
      onCommand: (line, exit, _secrets, output) => {
        if (destroyed) return; // a command that outlives destroy() must not save the old machine again
        store.changed(m);
        lastExit = exit;
        lastOut = stripAnsi(output);
        panel?.update(m, exit, lastOut);
        cards.push(cardsAfter({ line, exit, output: lastOut, askedSecret, sudoAskedBefore: sudoAsked, count: cmdCount, sshLoose: looseSshKeys(m) }));
      },
    });
    shell = newShell();
    // Page hide: save now (always the current machine: Reset replaces it).
    const onPageHide = () => store.flushOnHide(m);
    const onVisibility = () => { if (document.visibilityState === 'hidden') store.flushOnHide(m); };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    cleanups.push(() => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
    });
    term.focus();

    if (loaded.notice) banner(loaded.notice);
    // The "Lab limits" popup explains what happened (once per occurrence: the store raises state_too_large once until a
    // save works again). It never opens mid-typing: it waits for an empty shell prompt (no command running, no password
    // prompt, no other dialog).
    let atMainPrompt = false; // false at a `> ` continuation line: a command is still being typed

    // Undo: a snapshot before each command typed in the login shell (memory only). The button works only at that
    // shell's own prompt: not while a command runs (editors, pagers, password prompts), not in su/ssh/container shells.
    const undos = new UndoStack();
    const undoCbs: ((s: UndoState) => void)[] = [];
    let undoState: UndoState = { enabled: false };
    const refreshUndo = () => {
      const enabled = undos.size > 0 && tty.editor.atPrompt && atMainPrompt && !shell.closed && shell.atTopLevel;
      const next: UndoState = enabled ? { enabled, line: undos.peek() } : { enabled: false };
      if (next.enabled === undoState.enabled && next.line === undoState.line) return;
      undoState = next;
      for (const cb of undoCbs) { try { cb(next); } catch { /* a UI callback never breaks the lab */ } }
    };
    const undo = () => {
      refreshUndo();
      if (!undoState.enabled) return;
      const r = undos.pop(Date.now, history);
      if (!r) return;
      m = r.m;
      // (portfolio: m.fetchRepo = sync.fetchRepo. Left unset here, so `git clone` prints its offline note.)
      shell = newShell();
      r.restoreShell(shell);
      store.changed(m);
      lastExit = 0; lastOut = '';
      tty.editor.abort(); // the loop shows a fresh prompt of the restored shell
      const shown = r.line.includes('\n') ? r.line.slice(0, r.line.indexOf('\n')) + ' …' : r.line;
      tty.write(`\n\x1b[2m${u.undoNote(shown)}\x1b[0m\n`);
      panel?.update(m, 0, '');
      refreshUndo();
      term.focus();
    };
    const popups = new AutoOpenQueue<{ reason: LimitReason; info?: LimitInfo }>(
      () => tty.editor.atEmptyPrompt && atMainPrompt && !panel?.dialogOpen() && !cards.libraryOpen() && !o.isBlocked?.(),
      ({ reason, info }) => panel?.showLimits(reason, info),
    );
    cleanups.push(() => popups.cancel());
    tty.editor.onIdle(() => { if (!destroyed) popups.flush(); });
    store.onNotice((n, info) => {
      if (destroyed) return;
      banner(n, info);
      if (n === 'state_too_large') popups.request({ reason: n, info });
    });
    cleanups.push(onLabLimit((e) => popups.request({ reason: e.kind, info: e })));
    // (portfolio: sync.onConflict and sync.onOnline banners.)

    const motd = m.fs.readFile('/run/motd.dynamic', { uid: 0, gid: 0, groups: [0] });
    tty.write(motd.endsWith('\n') ? motd : motd + '\n');
    // A first-ever login has no "Last login" line.
    const last = lastLoginLine(m.s.session, m.now());
    if (last) tty.write(last + '\n');
    tty.write('\n');
    panel?.update(m, 0, '');
    cards.push(['prompt']);

    // Disconnect overlay: shown while the shell is closed (exit, logout, reboot, ssh lockout).
    const overlay = $('lab-overlay');
    let rebootedAt = 0;
    cleanups.push(onReboot(() => { rebootedAt = Date.now(); }));
    let wake: (() => void) | null = null;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    cleanups.push(() => { for (const t of timers) { clearTimeout(t); clearInterval(t); } });
    const showOverlay = (failed: boolean) => {
      if (!overlay) return;
      overlay.textContent = '';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-label', u.disconnected);
      const p = document.createElement('p');
      p.textContent = u.disconnected;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lab-btn';
      btn.textContent = u.reconnect;
      btn.addEventListener('click', () => wake?.());
      overlay.append(p, btn);
      if (failed) {
        const sub = document.createElement('p');
        sub.className = 'lab-sub';
        sub.textContent = u.reconnectFailed;
        sub.dir = lang === 'ar' ? 'rtl' : 'ltr';
        overlay.append(sub);
      }
      overlay.hidden = false;
      // A reboot takes a moment before ssh answers again.
      const wait = rebootedAt + 2000 - Date.now();
      if (wait > 0) {
        btn.disabled = true;
        btn.textContent = u.rebooting;
        const t = setTimeout(() => { timers.delete(t); btn.disabled = false; btn.textContent = u.reconnect; btn.focus(); }, wait);
        timers.add(t);
      } else btn.focus();
    };
    const hideOverlay = () => { if (overlay) overlay.hidden = true; };

    /** Resolves when the student clicks Reconnect or opens the provider console from the panel. */
    const waitForUser = () => new Promise<'click' | 'open'>((resolve) => {
      const poll = setInterval(() => { if (!shell.closed) { cleanup(); resolve('open'); } }, 150);
      timers.add(poll);
      const cleanup = () => { clearInterval(poll); timers.delete(poll); wake = null; };
      wake = () => { cleanup(); resolve('click'); };
    });

    const loop = async (): Promise<void> => {
      while (!destroyed) {
        const ps1 = shell.prompt();
        const line = await readCommand((p) => {
          atMainPrompt = p === ps1;
          const r = tty.editor.read(p);
          refreshUndo();
          return r;
        }, ps1, {
          eof: () => tty.editor.lastEnd === 'eof',
          write: (s) => tty.write(s),
          fmt: (d) => formatShellError(d, shell.top.login),
        });
        if (destroyed) return;
        if (line === null) {
          // Ctrl+D logs out like `exit`; Ctrl+C just gives a fresh prompt.
          if (tty.editor.lastEnd === 'eof') await shell.runLine('exit');
        } else if (line) {
          if (line.trim() && shell.atTopLevel) undos.push(line, m, shell);
          refreshUndo(); // the command runs: no undo meanwhile
          askedSecret = false;
          cmdCount++;
          cards.push(cardsBefore(line));
          await shell.runLine(line);
          // (portfolio: the Server view animated what the command changed here.)
        }
        if (destroyed) return;
        if (!shell.closed) continue;
        // `exit`/`logout`/`reboot` already printed "Connection to ... closed." themselves.
        panel?.update(m, lastExit, lastOut);
        let failed = false;
        while (shell.closed) {
          showOverlay(failed);
          const how = await waitForUser();
          if (destroyed) return;
          if (how === 'open') break; // provider console button
          const c = tryReconnect(m, sshPort(m));
          if (c.ok) {
            shell.reconnect(c.user);
            tty.write(loginBanner(m, c.user, '198.51.100.23'));
            store.changed(m);
          } else {
            failed = true;
            tty.write(c.message + '\n');
            panel?.update(m, lastExit, lastOut); // the Provider console button appears
          }
        }
        hideOverlay();
        tty.write('\n');
        panel?.update(m, 0, '');
        term.focus();
      }
    };
    void loop().catch((e) => { if (!destroyed) tty.write(`\r\n\x1b[2m[lab] internal error: ${String(e)}\x1b[0m\r\n`); });

    return {
      flushAll: async () => ({ ok: (await store.flushAll()).stateSaved }),
      undo,
      onUndoState: (cb) => { undoCbs.push(cb); cb(undoState); },
      reset,
      // (portfolio: toggleServerView and onServerView.)
      destroy() {
        if (destroyed) return;
        destroyed = true;
        store.flushOnHide(m); // the next boot (e.g. after a language change) loads exactly this machine
        wake = null;
        undoCbs.length = 0;
        for (const c of cleanups.splice(0)) { try { c(); } catch { /* keep tearing down */ } }
        term.dispose();
      },
    };
  } catch (e) {
    // Boot failed after the terminal opened: leave nothing behind (observers, listeners, the terminal).
    destroyed = true;
    for (const c of cleanups.splice(0)) { try { c(); } catch { /* keep tearing down */ } }
    term.dispose();
    throw e;
  }
}
