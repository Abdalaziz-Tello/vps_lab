// The shell: runs parsed command lines against the Machine. Pipelines run left to right with
// string buffers; the last stage streams to the terminal. Builtins live in builtins.ts.
import { FsError } from '../types';
import type { CommandFn, ContainerFrame, Cred, Ctx, ShellApi, Tty } from '../types';
import type { Machine } from '../core/machine';
import { credOf, getUser } from '../core/users';
import { OUTPUT_CAP, deviceOf, readDevice, strerror } from '../core/devices';
import { NOTE, ExitSignal, OutputCapped, Interrupted, BufferFull, NullSink, BufSink, TermSink, FileSink } from './io';
import type { Io, Sink } from './io';
import { parse, formatShellError, ParseError, Incomplete } from './parser';
import type { AndOr, Pipeline, Script, SimpleCmd, Redir } from './parser';
import { expandWords, expandOne, expandHeredoc, ExpandError, type ExpandEnv } from './expand';
import { globMatch } from './glob';
import { BIN_MARKER, commandNames, getEntry, labScriptOf, lookup, notInstalledHint, pkgAvailable } from './registry';
import { suggestCommand } from './suggest';
import { BUILTINS, runRc, usesKeyword, firstWordLiteral, exportedVars } from './builtins';

export { ExitSignal, BufSink, exportedVars };
export type { Io, Sink };

export const SERVER_IP = '203.0.113.10';
const HISTORY_MAX = 1000;
const ROOT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin';
const USER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin';

export interface Frame {
  user: string; login: boolean; cwd: string; cred: Cred; host: string; pid: number;
  vars: Record<string, string>; exported: Set<string>; aliases: Map<string, string>;
  umask: number;
  transient?: boolean; closeMessage?: string;
  /** Set for a shell inside a container (docker run/exec -it); called when that frame ends. */
  container?: ContainerFrame; onClose?: () => void;
  /** Set while running a script / `bash -c`: errors are prefixed with its name and line. */
  script?: ScriptCtx;
}

/** `dash` scripts (sh) print `name: N: msg`, bash ones `name: line N: msg`. */
export interface ScriptCtx { name: string; line: number; dash: boolean }

export interface ScriptOpts { args?: string[]; dash?: boolean; zero?: string }

export interface ShellHooks {
  /** `output` = what the command printed to the terminal (tail, ANSI codes included). */
  onCommand?(line: string, exit: number, secrets: string[], output: string): void;
  /** One statement typed inside a database client: the (already redacted) line, its secrets, and the user and cwd of
   *  the shell the client was started from. */
  onRepl?(line: string, secrets: string[], who: { user: string; cwd: string }): void;
  /** Real-time wait used by `sleep` and friends; tests pass an instant one. */
  delay?(ms: number): Promise<void>;
}

export interface TopState {
  user: string; console: boolean; umask: number;
  vars: Record<string, string>; exported: string[]; aliases: [string, string][];
}

type Resolved =
  | { kind: 'cmd'; fn: CommandFn; path: string }
  | { kind: 'script'; path: string; text: string }
  | { kind: 'error'; status: number; msg: string };

/** Quote argv so that parse() gives the same words back (for sudo/su re-running a command). */
export function shellQuote(argv: string[]): string {
  return argv.map((a) => (a !== '' && /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

export class Shell implements ShellApi {
  closed = false;
  /**
   * True for the provider console: a root login on tty1 that is not an ssh connection, so ufw and sshd rules never
   * affect it and `exit` prints only `logout`. Set by reconnect(user, { console: true }), cleared by a normal reconnect.
   */
  console = false;
  frames: Frame[] = [];
  lastExit = 0;
  private secrets: string[] = [];
  private term: TermSink;
  private ioStack: Io[] = [];
  /** >0 while running a script, `$(...)`, `bash -c` or a nested run(): `exit` ends only that. */
  private subDepth = 0;
  /** Status of the last `$(...)` in the current simple command's expansion. */
  private subStatus: number | null = null;
  private nextPid = 1000;

  constructor(public m: Machine, public tty: Tty, private hooks: ShellHooks = {}) {
    this.term = new TermSink(tty);
    const stack = m.s.session.stack.length ? m.s.session.stack : [{ user: 'root', cwd: '/root', login: true }];
    for (const [i, e] of stack.entries()) {
      const f = this.newFrame(e.user, e.login, i ? this.frames[i - 1] : null);
      f.cwd = e.cwd;
      f.vars.PWD = e.cwd;
      this.frames.push(f);
    }
    const top = this.top;
    for (const [k, v] of Object.entries(m.s.session.env ?? {})) { top.vars[k] = v; top.exported.add(k); }
    this.sync();
  }

  get top(): Frame { return this.frames[this.frames.length - 1]; }

  /** In the login shell itself: not inside su, sudo -i, ssh to this server or a container shell. */
  get atTopLevel(): boolean { return this.frames.length === 1 && !this.top.container; }

  /** What a new Shell on the same saved session would not know: shell variables, aliases, umask, console mode. */
  saveTop(): TopState {
    const f = this.top;
    return { user: f.user, console: this.console, umask: f.umask, vars: { ...f.vars }, exported: [...f.exported], aliases: [...f.aliases] };
  }

  /** Puts saveTop() back on this shell's top frame (when it is the same user). */
  loadTop(t: TopState): void {
    const f = this.top;
    this.console = t.console;
    if (f.user !== t.user) return;
    f.umask = t.umask;
    f.vars = { ...t.vars, PWD: f.cwd };
    f.exported = new Set(t.exported);
    f.aliases = new Map(t.aliases);
    this.lastExit = Number(f.vars['?'] ?? 0) || 0;
    this.sync();
  }

  // ----- public API -----

  currentUser(): string { return this.top.user; }
  cwd(): string { return this.top.cwd; }
  history(): string[] { return this.m.s.session.history; }

  prompt(): string {
    const f = this.top;
    const home = f.vars.HOME;
    let p = f.cwd;
    if (home && home !== '/' && (p === home || p.startsWith(home + '/'))) p = '~' + p.slice(home.length);
    if (f.container?.prompt) return f.container.prompt(f.cwd);
    const sigil = f.cred.uid === 0 ? '#' : '$';
    // a sourced venv activate script prefixes the prompt (it sets PS1; the lab draws the prompt itself)
    const venv = f.vars.VIRTUAL_ENV && f.vars.VIRTUAL_ENV_PROMPT ? f.vars.VIRTUAL_ENV_PROMPT : '';
    return `${venv}\x1b[01;32m${f.user}@${f.host}\x1b[00m:\x1b[01;34m${p}\x1b[00m${sigil} `;
  }

  delay(ms: number): Promise<void> {
    return this.hooks.delay ? this.hooks.delay(ms) : new Promise((r) => setTimeout(r, ms));
  }

  /** Start a new SSH session (root unless the reconnect was as another user) after the connection was closed. */
  reconnect(user = 'root', o: { console?: boolean } = {}): void {
    this.console = !!o.console;
    this.m.s.session.sudoUntil = {}; // a new login session: sudo asks for the password again
    for (const f of [...this.frames].reverse()) f.onClose?.();
    this.frames = [this.newFrame(user, true, null)];
    this.closed = false;
    this.lastExit = 0;
    this.sync();
  }

  async runLine(line: string): Promise<number> {
    if (this.closed) return 0;
    this.tty.beginCommand();
    this.term = new TermSink(this.tty);
    this.secrets = [];
    const { user, cwd } = this.top;
    let text = line;
    if (hasBangBang(line)) {
      const hist = this.m.s.session.history;
      const prev = hist[hist.length - 1];
      if (prev === undefined) {
        this.tty.write(formatShellError('!!: event not found', this.top.login) + '\n');
        return this.finish(line, 1, user, cwd);
      }
      text = replaceBangBang(line, prev);
      this.tty.write(text + '\n');
    }
    if (!text.trim()) return this.lastExit;
    this.addHistory(text);
    let exit: number;
    const io: Io = { stdin: null, out: this.term, err: this.term };
    try {
      exit = await this.execText(text, io);
    } catch (e) {
      exit = this.topLevelError(e);
    }
    this.setStatus(exit);
    return this.finish(text, exit, user, cwd);
  }

  private finish(line: string, exit: number, user: string, cwd: string): number {
    this.m.emit({ t: 'cmd', line, exit, user, cwd, at: this.m.now() });
    this.sync();
    try { this.hooks.onCommand?.(line, exit, [...this.secrets], this.term.captured); } catch { /* never let a hook break the shell */ }
    return exit;
  }

  private topLevelError(e: unknown): number {
    if (e instanceof ExitSignal) return e.code;
    if (e instanceof OutputCapped) return 1;
    if (e instanceof Interrupted) return 130;
    if (e instanceof BufferFull) return 141;
    this.tty.write(NOTE(`internal error: ${e instanceof Error ? e.message : String(e)}`));
    return 1;
  }

  /** Nested command line (su -c, sudo, ssh host cmd). With `as`, runs in a new shell for that user. */
  async run(line: string, as?: { user: string; login: boolean; container?: ContainerFrame }): Promise<number> {
    const io = this.ioStack[this.ioStack.length - 1] ?? { stdin: null, out: this.term, err: this.term };
    let frame: Frame | null = null;
    if (as) { this.pushUser(as.user, as.login, { transient: true, container: as.container }); frame = this.top; }
    this.subDepth++;
    try {
      return await this.execText(line, io);
    } catch (e) {
      if (e instanceof ExitSignal) return e.code;
      throw e;
    } finally {
      this.subDepth--;
      // Remove only our frame: an interactive shell started inside (e.g. `sudo bash`) stays.
      const i = frame ? this.frames.indexOf(frame) : -1;
      if (i > 0) { this.frames.splice(i, 1); this.sync(); }
    }
  }

  /** `exit`/`logout`: end a subshell, pop a nested login, or close the SSH connection. */
  doExit(code: number, io: Io): never {
    if (this.subDepth > 0) throw new ExitSignal(code);
    const f = this.top;
    if (this.frames.length > 1) {
      io.err.write(f.login ? 'logout\n' : 'exit\n');
      this.frames.pop();
      f.onClose?.();
      if (f.closeMessage) io.err.write(f.closeMessage);
      this.sync();
    } else if (this.console) {
      io.err.write('logout\n');
      this.closed = true;
    } else {
      io.err.write(`logout\nConnection to ${SERVER_IP} closed.\n`);
      this.closed = true;
    }
    this.setStatus(code);
    throw new ExitSignal(code);
  }

  cd(path: string): void {
    const f = this.top;
    const target = this.m.fs.resolve(f.cwd, path);
    const n = this.m.fs.stat(target, f.cred);
    if (n.kind !== 'dir') throw new FsError('ENOTDIR', path);
    if (!this.m.fs.can(n, f.cred, 'x')) throw new FsError('EACCES', path);
    f.vars.OLDPWD = f.cwd;
    f.exported.add('OLDPWD');
    f.cwd = target;
    f.vars.PWD = target;
    this.sync();
  }

  pushUser(user: string, login: boolean, o: { transient?: boolean; closeMessage?: string; container?: ContainerFrame; onClose?: () => void; host?: string; cwd?: string } = {}): void {
    const f = this.newFrame(user, login, this.top ?? null);
    // a shell started inside a container stays inside it (and never reaches the saved session)
    f.container = o.container ?? this.top?.container;
    f.transient = o.transient ?? (f.container ? true : undefined);
    f.closeMessage = o.closeMessage;
    f.onClose = o.onClose;
    if (o.host) f.host = o.host;
    if (o.cwd) { f.cwd = o.cwd; f.vars.PWD = o.cwd; }
    this.frames.push(f);
    this.sync();
  }

  popUser(): boolean {
    if (this.frames.length <= 1) return false;
    this.frames.pop()?.onClose?.();
    this.sync();
    return true;
  }

  // ----- frames -----

  private newFrame(user: string, login: boolean, parent: Frame | null): Frame {
    const fs = this.m.fs;
    const pw = getUser(fs, user);
    const home = pw?.home ?? (user === 'root' ? '/root' : '/');
    const cred = credOf(fs, user);
    let host = 'vps';
    try { host = fs.readFile('/etc/hostname', { uid: 0, gid: 0, groups: [0] }).split('\n')[0].trim().split('.')[0] || 'vps'; } catch { /* keep vps */ }
    let cwd = parent && !login ? parent.cwd : home;
    if (!fs.exists(cwd)) cwd = '/';
    const base: Record<string, string> = !login && parent ? exportedVars(parent) : {};
    const env: Record<string, string> = {
      ...base,
      HOME: home, USER: user, LOGNAME: user, SHELL: pw?.shell || '/bin/bash',
      PATH: base.PATH ?? (cred.uid === 0 ? ROOT_PATH : USER_PATH),
      PWD: cwd, TERM: base.TERM ?? 'xterm-256color', LANG: base.LANG ?? 'C.UTF-8',
      SHLVL: String(parent ? Number(parent.vars.SHLVL ?? '1') + 1 : 1),
    };
    if (login) env.SHLVL = '1';
    const f: Frame = {
      user, login, cwd, cred, host, pid: this.nextPid++, umask: user === 'root' ? 0o022 : 0o002,
      vars: { ...env, '?': '0' }, exported: new Set(Object.keys(env)), aliases: new Map(),
    };
    try { runRc(this, f, fs.readFile(`${home}/.bashrc`, cred), home, 0); } catch { /* no rc file */ }
    return f;
  }

  private sync(): void {
    const keep = this.frames.filter((f) => !f.transient);
    this.m.s.session.stack = keep.map((f) => ({ user: f.user, cwd: f.cwd, login: f.login }));
    const top = keep[keep.length - 1];
    if (top) this.m.s.session.env = exportedVars(top);
  }

  setStatus(n: number): void {
    this.lastExit = n;
    this.top.vars['?'] = String(n);
  }

  private addHistory(text: string): void {
    const h = this.m.s.session.history;
    if (text.startsWith(' ') || h[h.length - 1] === text) return; // HISTCONTROL=ignoreboth
    h.push(text);
    if (h.length > HISTORY_MAX) h.splice(0, h.length - HISTORY_MAX);
  }

  /** Error printed by bash itself: `-bash: ` / `bash: ` prefix, or a dim note for `[lab] ` details. */
  shellError(detail: string): string {
    if (detail.startsWith('[lab] ')) return NOTE(detail.slice(6));
    const sc = this.top.script;
    if (sc) return sc.dash ? `${sc.name}: ${sc.line}: ${detail}\n` : `${sc.name}: line ${sc.line}: ${detail}\n`;
    return formatShellError(detail, this.top.login) + '\n';
  }

  // ----- execution -----

  /** Parse and run text in the current shell. */
  async execText(text: string, io: Io): Promise<number> {
    let script: Script;
    try {
      script = parse(text);
    } catch (e) {
      io.err.write(this.shellError(parseDetail(e)));
      return 2;
    }
    if (this.keywordNote(script, io)) return 2;
    return this.runScript(script, io);
  }

  private keywordNote(script: Script, io: Io): boolean {
    const kw = usesKeyword(script);
    if (kw) io.err.write(NOTE(`shell keyword '${kw}' (if/for/while/case blocks) is not simulated in this lab`));
    return kw !== null;
  }

  /**
   * Run a script statement by statement, like bash reading it incrementally: line numbers
   * are tracked for errors, and a syntax error stops the script only when reached.
   */
  private async runLines(text: string, io: Io, sc: ScriptCtx): Promise<number> {
    const lines = text.split('\n');
    let st = 0;
    let buf = '';
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      if (buf === '') start = i;
      buf = buf === '' ? lines[i] : `${buf}\n${lines[i]}`;
      let script: Script;
      try {
        script = parse(buf);
      } catch (e) {
        if (e instanceof Incomplete && i < lines.length - 1) continue;
        sc.line = i + 1;
        io.err.write(this.shellError(parseDetail(e)));
        return 2;
      }
      buf = '';
      sc.line = start + 1;
      if (this.keywordNote(script, io)) return 2;
      st = await this.runScript(script, io);
    }
    return st;
  }

  async runScript(script: Script, io: Io): Promise<number> {
    let st = this.lastExit;
    for (const a of script) {
      if (a.background) io.err.write(NOTE('background jobs are not simulated; running in the foreground'));
      st = await this.runAndOr(a, io);
    }
    return st;
  }

  private async runAndOr(a: AndOr, io: Io): Promise<number> {
    let st = await this.runPipeline(a.first, io);
    for (const r of a.rest) {
      if ((r.op === '&&') !== (st === 0)) continue;
      st = await this.runPipeline(r.p, io);
    }
    return st;
  }

  private async runPipeline(p: Pipeline, io: Io): Promise<number> {
    let stdin = io.stdin;
    let st = 0;
    for (let i = 0; i < p.cmds.length; i++) {
      const last = i === p.cmds.length - 1;
      const buf = last ? null : new BufSink();
      try {
        const stageIo = { stdin, out: buf ?? io.out, err: io.err };
        // Like bash, each stage of a real pipeline runs in a subshell (`echo x | read v` sets nothing).
        st = p.cmds.length > 1
          ? await this.inSubshell(() => this.runSimple(p.cmds[i], stageIo).catch((e) => {
            if (e instanceof ExitSignal) return e.code;
            throw e;
          }))
          : await this.runSimple(p.cmds[i], stageIo);
      } catch (e) {
        if (!(e instanceof BufferFull && e.sink === buf)) throw e;
        st = 141;
      }
      if (this.term.capped) throw new OutputCapped();
      if (this.tty.interrupted()) throw new Interrupted();
      if (buf) stdin = buf.data;
    }
    if (p.bang) st = st === 0 ? 1 : 0;
    this.setStatus(st);
    return st;
  }

  expandEnv(io: Io): ExpandEnv {
    const f = this.top;
    return {
      vars: f.vars,
      home: (u) => (u === undefined ? f.vars.HOME ?? getUser(this.m.fs, f.user)?.home ?? null : getUser(this.m.fs, u)?.home ?? null),
      glob: (pat) => globMatch(this.m.fs, f.cwd, f.cred, pat),
      run: (cmd) => this.substitute(cmd, io),
      pid: f.pid,
    };
  }

  /** `$(...)`: run in a subshell, capture stdout. */
  private async substitute(cmd: string, io: Io): Promise<string> {
    const buf = new BufSink();
    let st = 0;
    await this.inSubshell(async () => {
      try {
        st = await this.execText(cmd, { stdin: io.stdin, out: buf, err: io.err });
      } catch (e) {
        if (e instanceof ExitSignal) st = e.code;
        else if (e instanceof BufferFull && e.sink === buf) st = 141;
        else throw e;
      }
    });
    this.setStatus(st);
    this.subStatus = st;
    return buf.data;
  }

  /** Run `fn` with the current frame's cwd, variables and aliases restored afterwards. */
  async inSubshell<T>(fn: () => Promise<T>, o: { script?: boolean } = {}): Promise<T> {
    const f = this.top;
    const saved = { umask: f.umask, cwd: f.cwd, vars: { ...f.vars }, exported: new Set(f.exported), aliases: new Map(f.aliases), script: f.script };
    if (o.script) {
      f.vars = { ...exportedVars(f), '?': f.vars['?'] ?? '0' };
      f.aliases = new Map();
    }
    this.subDepth++;
    try {
      return await fn();
    } finally {
      this.subDepth--;
      f.cwd = saved.cwd;
      f.umask = saved.umask;
      f.vars = saved.vars;
      f.exported = saved.exported;
      f.aliases = saved.aliases;
      f.script = saved.script;
    }
  }

  /**
   * Run a shell script's text non-interactively (./script.sh, bash file, bash -c). `name` prefixes
   * its errors; `o.args` become $1..$9/$#/$@, `o.zero` is $0 (default `name`).
   */
  async runScriptText(text: string, name: string, io: Io, o: ScriptOpts = {}): Promise<number> {
    const lab = labScriptOf(text);
    if (lab) return lab.fn(this.makeCtx([name, ...(o.args ?? [])], {}, { ...io, stdin: '' }), lab.args);
    return this.inSubshell(async () => {
      const f = this.top;
      const sc: ScriptCtx = { name, line: 1, dash: !!o.dash };
      f.script = sc;
      const args = o.args ?? [];
      f.vars['0'] = o.zero ?? name;
      args.slice(0, 9).forEach((a, i) => { f.vars[String(i + 1)] = a; });
      f.vars['#'] = String(args.length);
      f.vars['@'] = f.vars['*'] = args.join(' ');
      try {
        return await this.runLines(text, io, sc);
      } catch (e) {
        if (e instanceof ExitSignal) return e.code;
        throw e;
      }
    }, { script: true });
  }

  get inSubshellNow(): boolean { return this.subDepth > 0; }

  /** Alias expansion of the command word (repeated, each alias at most once). */
  private expandAliases(cmd: SimpleCmd): SimpleCmd | Script {
    const seen = new Set<string>();
    let cur = cmd;
    for (;;) {
      const name = firstWordLiteral(cur);
      const val = name === null ? undefined : this.top.aliases.get(name);
      if (name === null || val === undefined || seen.has(name)) return cur;
      seen.add(name);
      let script: Script;
      try { script = parse(val); } catch { return cur; }
      if (!script.length) return { ...cur, words: cur.words.slice(1) };
      const one = script.length === 1 && !script[0].rest.length && !script[0].background
        && script[0].first.cmds.length === 1 && !script[0].first.bang;
      if (!one) {
        const lastA = script[script.length - 1];
        const lastP = lastA.rest.length ? lastA.rest[lastA.rest.length - 1].p : lastA.first;
        const lastC = lastP.cmds[lastP.cmds.length - 1];
        lastC.words.push(...cur.words.slice(1));
        lastC.redirs.push(...cur.redirs);
        return script;
      }
      const a = script[0].first.cmds[0];
      cur = { assigns: [...cur.assigns, ...a.assigns], words: [...a.words, ...cur.words.slice(1)], redirs: [...a.redirs, ...cur.redirs] };
    }
  }

  private async runSimple(cmd0: SimpleCmd, io: Io): Promise<number> {
    const aliased = this.expandAliases(cmd0);
    if (Array.isArray(aliased)) return this.runScript(aliased, io);
    const cmd = aliased;
    const env = this.expandEnv(io);
    let argv: string[];
    const assigns: [string, string][] = [];
    this.subStatus = null;
    try {
      argv = await expandWords(cmd.words, env);
      for (const a of cmd.assigns) assigns.push([a.name, await expandOne(a.value, env)]);
    } catch (e) {
      if (!(e instanceof ExpandError)) throw e;
      io.err.write(this.shellError(e.detail));
      return 1;
    }
    const f = this.top;
    if (!argv.length) {
      // Status: the last $(...) run while expanding, else 0 (1 if a redirect fails).
      const subSt = this.subStatus ?? 0;
      for (const [k, v] of assigns) f.vars[k] = v;
      const r = await this.openRedirs(cmd.redirs, io, env);
      if (typeof r === 'number') return r;
      r.flush();
      return subSt;
    }
    const r = await this.openRedirs(cmd.redirs, io, env);
    if (typeof r === 'number') return r;
    this.ioStack.push(r.io);
    try {
      return await this.invoke(argv, Object.fromEntries(assigns), r.io);
    } finally {
      this.ioStack.pop();
      r.flush();
    }
  }

  private async openRedirs(redirs: Redir[], io: Io, env: ExpandEnv): Promise<{ io: Io; flush(): void } | number> {
    const f = this.top;
    const fs = this.m.fs;
    const sinks: [Sink, Sink, Sink] = [this.term, io.out, io.err];
    let stdin = io.stdin;
    const files: { abs: string; sink: FileSink }[] = [];
    const flush = () => {
      for (const { abs, sink } of files) {
        if (!sink.data) continue;
        try { fs.writeFile(abs, sink.data, f.cred, { append: true }); } catch { /* removed meanwhile */ }
      }
    };
    const fail = (target: string, code: FsError['code']) => {
      flush();
      io.err.write(this.shellError(`${target}: ${strerror(code)}`));
      return 1;
    };
    for (const r of redirs) {
      let target: string;
      try {
        if (r.heredoc) {
          const text = r.heredoc.quoted ? r.heredoc.body : await expandHeredoc(r.heredoc.body, env);
          if (r.fd === 0) stdin = text;
          continue;
        }
        target = await expandOne(r.target, env);
      } catch (e) {
        if (!(e instanceof ExpandError)) throw e;
        flush();
        io.err.write(this.shellError(e.detail));
        return 1;
      }
      if (r.op === '<<<') { if (r.fd === 0) stdin = target + '\n'; continue; }
      if (r.op === '>&' && /^[012]$/.test(target)) { sinks[r.fd] = sinks[Number(target)]; continue; }
      if (r.op === '>&' && target === '-') { sinks[r.fd] = new NullSink(); continue; }
      const abs = fs.resolve(f.cwd, target);
      const dev = deviceOf(abs);
      if (r.op === '<') {
        if (dev === 'stdin') continue;
        if (dev) { stdin = readDevice(abs, OUTPUT_CAP + 1) ?? ''; continue; }
        try { stdin = fs.readFile(abs, f.cred); } catch (e) {
          if (e instanceof FsError) return fail(target, e.code);
          throw e;
        }
        continue;
      }
      const both = r.op === '&>' || r.op === '&>>' || r.op === '>&';
      const append = r.op === '>>' || r.op === '&>>';
      let sink: Sink;
      if (dev === 'stdout') sink = sinks[1];
      else if (dev === 'stderr') sink = sinks[2];
      else if (dev === 'tty') sink = this.term;
      else if (dev) sink = new NullSink();
      else {
        try { fs.writeFile(abs, '', f.cred, { append, mode: 0o666 & ~f.umask }); } catch (e) {
          if (e instanceof FsError) return fail(target, e.code);
          throw e;
        }
        const existing = files.find((x) => x.abs === abs);
        if (existing && !append) existing.sink.data = '';
        const fsink = existing?.sink ?? new FileSink(this.term);
        if (!existing) files.push({ abs, sink: fsink });
        sink = fsink;
      }
      if (both) { sinks[1] = sink; sinks[2] = sink; } else sinks[r.fd] = sink;
    }
    return { io: { stdin, out: sinks[1], err: sinks[2] }, flush };
  }

  makeCtx(argv: string[], extraEnv: Record<string, string>, io: Io): Ctx {
    const f = this.top;
    return {
      argv,
      stdin: io.stdin ?? '',
      env: { ...exportedVars(f), ...extraEnv },
      cwd: f.cwd,
      cred: f.cred,
      user: f.user,
      home: f.vars.HOME ?? '',
      out: (s) => io.out.write(s),
      err: (s) => io.err.write(s),
      secret: (v) => { this.secrets.push(v); },
      logRepl: (line, secrets) => { try { this.hooks.onRepl?.(line, secrets, { user: f.user, cwd: f.cwd }); } catch { /* never let a hook break the shell */ } },
      note: (s) => io.err.write(NOTE(s)),
      m: this.m,
      tty: this.tty,
      sh: this,
      isatty: io.out === this.term,
      stdinTty: io.stdin === null,
      umask: f.umask,
    };
  }

  private async invoke(argv: string[], temp: Record<string, string>, io: Io): Promise<number> {
    const name = argv[0];
    const ctx = this.makeCtx(argv, temp, io);
    const builtin = BUILTINS[name];
    if (builtin) return builtin(this, ctx, io);
    const box = this.top.container;
    if (box && !box.allow.has(name.split('/').pop() ?? name)) {
      const pkgTool = /^(?:apt|apt-get|dpkg|apk)$/.test(name);
      io.err.write(pkgTool ? NOTE(`${name} inside a container is not simulated in this lab`) : `bash: ${name}: ${name.includes('/') ? 'No such file or directory' : 'command not found'}\n`);
      return pkgTool ? 1 : 127;
    }
    const res = this.resolveCommand(name, temp.PATH ?? this.top.vars.PATH ?? '');
    if (!res) {
      const l = lookup(this.m, name);
      const sc = this.top.script;
      // Scripts are non-interactive: no command-not-found handler, the shell reports it.
      if (sc?.dash) io.err.write(`${sc.name}: ${sc.line}: ${name}: not found\n`);
      else if (sc) io.err.write(this.shellError(`${name}: command not found`));
      else if (l && 'missingPkg' in l) io.err.write(notInstalledHint(name, l.missingPkg, this.top.cred.uid === 0));
      else io.err.write(`${name}: command not found\n${didYouMean(this.m, name)}`);
      return 127;
    }
    if (res.kind === 'error') { io.err.write(res.msg); return res.status; }
    if (res.kind === 'script') return this.runScriptFile(res.text, name.includes('/') ? name : res.path, argv.slice(1), io);
    try {
      return await res.fn(ctx);
    } catch (e) {
      if (e instanceof FsError) { io.err.write(`${name}: ${e.path}: ${strerror(e.code)}\n`); return 1; }
      throw e;
    }
  }

  private runScriptFile(text: string, path: string, args: string[], io: Io): Promise<number> {
    const first = text.startsWith('#!') ? text.slice(2).split('\n')[0].trim().split(/\s+/) : [];
    let interp = (first[0] ?? '').split('/').pop() ?? '';
    if (interp === 'env') interp = first[1] ?? '';
    if (interp && !['bash', 'sh', 'dash'].includes(interp)) {
      io.err.write(NOTE(`running ${interp} scripts is not simulated in this lab (${path})`));
      return Promise.resolve(126);
    }
    return this.runScriptText(text, path, io, { args, dash: interp === 'sh' || interp === 'dash' });
  }

  /** Find what `name` runs: by path when it has a `/`, else through $PATH. null = not found. */
  resolveCommand(name: string, pathVar: string): Resolved | null {
    const f = this.top;
    const fs = this.m.fs;
    if (name.includes('/')) {
      const err = (status: number, code: FsError['code']): Resolved => ({ kind: 'error', status, msg: this.shellError(`${name}: ${strerror(code)}`) });
      const abs = fs.resolve(f.cwd, name);
      let node;
      try { node = fs.stat(abs, f.cred); } catch (e) {
        if (!(e instanceof FsError)) throw e;
        return err(e.code === 'ENOENT' ? 127 : 126, e.code);
      }
      if (node.kind === 'dir') return err(126, 'EISDIR');
      if (node.kind !== 'file' || !fs.can(node, f.cred, 'x')) return err(126, 'EACCES');
      return this.fileCommand(abs, node.data, name);
    }
    const l = lookup(this.m, name);
    for (const raw of pathVar.split(':')) {
      const dir = canonDir(fs.resolve(f.cwd, raw || '.'));
      if (l && 'fn' in l && canonDir(l.path.slice(0, l.path.lastIndexOf('/'))) === dir) return { kind: 'cmd', fn: l.fn, path: l.path };
      const p = dir === '/' ? `/${name}` : `${dir}/${name}`;
      try {
        const node = fs.stat(p, f.cred);
        if (node.kind === 'file' && fs.can(node, f.cred, 'x')) {
          const r = this.fileCommand(p, node.data, name);
          if (r.kind !== 'error') return r;
        }
      } catch { /* not here */ }
    }
    return null;
  }

  private fileCommand(abs: string, data: string, name: string): Resolved {
    if (data.startsWith(BIN_MARKER)) {
      const e = getEntry(data.slice(BIN_MARKER.length).split('\n')[0]);
      if (e) return { kind: 'cmd', fn: e.fn, path: abs };
      return { kind: 'error', status: 126, msg: NOTE(`${name} is not simulated in this lab`) };
    }
    return { kind: 'script', path: abs, text: data };
  }

  /** True if `name` is a registered command whose package is installed (for `type`, `which`). */
  isAvailable(name: string): boolean {
    const e = getEntry(name);
    return !!e && pkgAvailable(this.m, e.pkg);
  }
}

/** `Did you mean: x?` line for a typo of a known command (installed ones preferred), or ''. */
export function didYouMean(m: Machine, name: string): string {
  if (name.includes('/')) return '';
  const names = [...Object.keys(BUILTINS), ...commandNames().filter((n) => !getEntry(n)?.pkg?.startsWith('npm-global:'))]
    .filter((n) => /^[a-z][\w.+-]*$/.test(n));
  const ok = (n: string) => n in BUILTINS || pkgAvailable(m, getEntry(n)?.pkg);
  const known = [...names.filter(ok), ...names.filter((n) => !ok(n))];
  const s = suggestCommand(name, known, (n) => names.includes(n));
  return s ? `Did you mean: ${s}?\n` : '';
}

function parseDetail(e: unknown): string {
  if (e instanceof ParseError) return e.detail;
  if (e instanceof Incomplete) return 'syntax error: unexpected end of file';
  throw e;
}

function canonDir(d: string): string {
  if (d === '/bin' || d.startsWith('/bin/')) return '/usr' + d;
  if (d === '/sbin' || d.startsWith('/sbin/')) return '/usr' + d;
  return d;
}

/** `!!` outside single quotes. */
function hasBangBang(s: string): boolean {
  return replaceBangBang(s, '\0') !== s;
}

function replaceBangBang(s: string, prev: string): string {
  let out = '';
  let sq = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") sq = !sq;
    if (!sq && c === '\\' && i + 1 < s.length) { out += c + s[++i]; continue; }
    if (!sq && c === '!' && s[i + 1] === '!') { out += prev; i++; continue; }
    out += c;
  }
  return out;
}
