// less: a fullscreen pager on the alternate screen (Space, b, arrows, g/G, `/` search with n/N, q).
// more: prints into the normal scrollback with a `--More--(NN%)` prompt. Piped output behaves like cat.
import { FsError } from '../types';
import type { Ctx, FullscreenApp, Key, Screen } from '../types';
import { register } from '../shell/registry';
import { gnuInvalid, parseFlags } from '../core/flags';
import { readFileForCtx, strerror } from '../core/devices';
import { nodeAt, emitRead, flagProblems } from './util';
import { literalRegex } from './regex';

const REV = (s: string) => `\x1b[7m${s}\x1b[27m`;

/** Fold long lines at `cols`; every entry is one screen row. */
function fold(text: string, cols: number): string[] {
  const out: string[] = [];
  const ls = text.split('\n');
  if (ls[ls.length - 1] === '') ls.pop();
  for (const l of ls) {
    const t = l.replace(/\t/g, '        ').replace(/[\x00-\x08\x0b-\x1f]/g, (c) => `^${String.fromCharCode(c.charCodeAt(0) + 64)}`);
    if (t.length <= cols) { out.push(t); continue; }
    for (let i = 0; i < t.length; i += cols) out.push(t.slice(i, i + cols));
  }
  return out;
}

class Pager implements FullscreenApp {
  done: Promise<void>;
  private finish!: () => void;
  private screen!: Screen;
  private lines: string[] = [];
  private top = 0;
  private message = '';
  private prompt: string | null = null;
  private pattern: RegExp | null = null;
  private count = '';
  constructor(private text: string, private numbers: boolean) {
    this.done = new Promise((r) => { this.finish = r; });
  }

  mount(screen: Screen): void {
    this.screen = screen;
    this.lines = fold(this.text, Math.max(1, screen.cols - (this.numbers ? 7 : 0)));
    this.draw();
  }

  private get page(): number { return Math.max(1, this.screen.rows - 1); }
  private get maxTop(): number { return Math.max(0, this.lines.length - this.page); }
  private atEnd(): boolean { return this.top >= this.maxTop; }

  private status(): string {
    if (this.prompt !== null) return this.prompt;
    if (this.message) return this.message;
    if (this.atEnd()) return REV('(END)');
    return ':';
  }

  private draw(): void {
    const rows: string[] = [];
    for (let i = 0; i < this.page; i++) {
      const idx = this.top + i;
      if (idx >= this.lines.length) { rows.push('~'); continue; }
      let l = this.lines[idx];
      if (this.pattern) { this.pattern.lastIndex = 0; l = l.replace(this.pattern, (m) => (m ? REV(m) : m)); }
      rows.push(this.numbers ? `${String(idx + 1).padStart(6)} ${l}` : l);
    }
    const st = this.status();
    rows.push(st);
    const plain = st.replace(/\x1b\[\d+m/g, '');
    this.screen.draw(rows, { row: this.screen.rows - 1, col: plain.length });
  }

  private scroll(by: number): void {
    this.top = Math.min(this.maxTop, Math.max(0, this.top + by));
  }

  private search(from: number, dir: 1 | -1): void {
    if (!this.pattern) { this.message = 'No previous regular expression'; return; }
    const re = new RegExp(this.pattern.source, this.pattern.flags.replace('g', ''));
    for (let i = from; i >= 0 && i < this.lines.length; i += dir) {
      if (re.test(this.lines[i])) { this.top = Math.min(this.maxTop, i); return; }
    }
    this.message = 'Pattern not found (press RETURN)';
  }

  key(k: Key): void {
    this.message = '';
    if (this.prompt !== null) {
      if (k.key === 'Enter') {
        const p = this.prompt.slice(1);
        this.prompt = null;
        if (p) { try { this.pattern = new RegExp(p, 'g'); } catch { this.pattern = literalRegex(p, 'g'); } }
        this.search(this.top + 1, 1);
      } else if (k.key === 'Escape' || (k.ctrl && k.key === 'c')) this.prompt = null;
      else if (k.key === 'Backspace') { this.prompt = this.prompt.length > 1 ? this.prompt.slice(0, -1) : null; }
      else if (k.key.length === 1 && !k.ctrl) this.prompt += k.key;
      this.draw();
      return;
    }
    if (/^\d$/.test(k.key) && !k.ctrl) { this.count += k.key; return; }
    const n = this.count ? Number(this.count) : 0;
    this.count = '';
    switch (k.key) {
      case 'q': case 'Q': this.finish(); return;
      case 'c': if (k.ctrl) { this.finish(); return; } break;
      case ' ': case 'f': case 'PageDown': case 'z':
        this.scroll(n || this.page);
        break;
      case 'b': case 'PageUp': this.scroll(-(n || this.page)); break;
      case 'ArrowDown': case 'j': case 'e': case 'Enter':
        this.scroll(n || 1);
        break;
      case 'ArrowUp': case 'k': case 'y': this.scroll(-(n || 1)); break;
      case 'd': this.scroll(Math.floor(this.page / 2)); break;
      case 'u': this.scroll(-Math.floor(this.page / 2)); break;
      case 'g': case 'Home': case '<': this.top = 0; break;
      case 'G': case 'End': case '>': this.top = this.maxTop; break;
      case '/': this.prompt = '/'; break;
      case 'n': this.search(this.top + 1, 1); break;
      case 'N': this.search(this.top - 1, -1); break;
      default: break;
    }
    this.draw();
  }
}

/** `more`: page into the normal scrollback; the printed text stays after exit. */
async function morePrint(ctx: Ctx, text: string): Promise<void> {
  const ls = text.split('\n');
  if (ls[ls.length - 1] === '') ls.pop();
  const page = Math.max(1, ctx.tty.rows - 1);
  let i = 0, step = page;
  while (i < ls.length) {
    ctx.out(ls.slice(i, i + step).join('\n') + '\n');
    i += step;
    if (i >= ls.length) return;
    ctx.tty.write(`--More--(${Math.floor((i / ls.length) * 100)}%)`);
    const k = await ctx.tty.readKey();
    ctx.tty.write('\r\x1b[K');
    if (!k || k.key === 'q' || k.key === 'Q' || (k.ctrl && k.key === 'c')) return;
    step = k.key === 'Enter' ? 1 : page;
  }
}

function pagerCmd(mode: 'less' | 'more') {
  return async (ctx: Ctx): Promise<number> => {
    const f = parseFlags(ctx.argv.slice(1), {
      cmd: mode, known: 'RNSXFiMseqQ', real: 'cdfgmnpruwxy', realLong: ['quit-if-one-screen', 'raw-control-chars', 'ignore-case', 'line-numbers', 'chop-long-lines', 'no-init'], invalid: gnuInvalid(mode),
    });
    const bad = flagProblems(ctx, f);
    if (bad !== null) return bad;
    let text = '';
    let st = 0;
    if (!f.args.length) {
      if (!ctx.stdin && ctx.isatty) { ctx.err(mode === 'less' ? 'Missing filename ("less --help" for help)\n' : 'usage: more [options] file...\n'); return 1; }
      text = ctx.stdin;
    } else {
      for (const a of f.args) {
        if (nodeAt(ctx, a)?.kind === 'dir') {
          if (mode === 'less') ctx.out(`\n*** ${a}: directory ***\n\n`); else ctx.err(`more: ${a}: not a regular file\n`);
          st = 1;
          continue;
        }
        try { emitRead(ctx, a); text += readFileForCtx(ctx, a); } catch (e) {
          if (!(e instanceof FsError)) throw e;
          ctx.err(mode === 'less' ? `${a}: ${strerror(e.code)}\n` : `more: cannot open ${a}: ${strerror(e.code)}\n`);
          st = 1;
        }
      }
      if (st && !text) return st;
    }
    if (!ctx.isatty) { ctx.out(text); return st; }
    if (mode === 'more') { await morePrint(ctx, text); return st; }
    await ctx.tty.runFullscreen(new Pager(text, f.flags.has('N')));
    return st;
  };
}

register('less', pagerCmd('less'), { pkg: 'less' });
register('more', pagerCmd('more'), { pkg: 'util-linux' });
