// docker build (Task 21): reads the Dockerfile in the context, checks what the steps need (COPY sources exist, npm has a
// package.json and installed packages before `npm run build`), then prints BuildKit progress (docker-ce, or docker.io with
// the buildx plugin) or the legacy builder's steps (docker.io alone, as on a fresh Ubuntu 24.04). Other RUN commands are
// not run: the build says so once and goes on.
import type { Ctx } from '../types';
import type { Machine } from '../core/machine';
import { IMAGES, digestOf, hex, imageId, layerLines, resolveImage, sizeOf } from '../sim/docker-images';
import { UNSIMULATED, cmdWords, parseDockerfile } from '../sim/dockerfile';
import type { DockerStep } from '../sim/dockerfile';
import { BUILT_DIRS, readPkg } from './node';
import { addImage, refError } from './docker-run';
import { daemonProblem, findImage, hasBuildx, optFailure, parseOpts, short, splitRef, syncDockerListeners } from './docker-state';
import type { Image, OptSpec } from './docker-state';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const BUILD_SPEC: OptSpec = {
  sub: 'build',
  bool: { help: 'help', 'no-cache': 'nocache', q: 'q', quiet: 'q', rm: 'rm', 'force-rm': 'rm' },
  value: { t: 't', tag: 't', f: 'f', file: 'f', 'build-arg': 'arg' },
  note: { platform: true, pull: false, label: true, 'progress': true },
  fail: { target: true, secret: true, ssh: true, 'cache-from': true, 'cache-to': true, o: true, output: true, push: false, load: false, network: true, 'add-host': true, compress: false, squash: false },
  interspersed: true,
};

interface Stage {
  name?: string; base: string; key: string | null; tag: string; local: Image | null;
  copied: string[]; workdir: string; installed: boolean; built: string | null; env: Record<string, string>;
  cmd: string[]; entry: string[]; exposes: number[]; site?: string; steps: { n: number; title: string; secs: number }[];
}
/** `label` is how BuildKit names the failing vertex (`[3/5] COPY x /app`); `step` indexes the Dockerfile's instructions. */
interface Failure { step: number; label: string; buildkit: string; legacy: string; output?: string[] }

const times = (s: number): string => `${s.toFixed(1)}s`;
/** go-units HumanSize: 3 significant digits after the decimal point rules, e.g. `4.096kB`, `1.21MB`. */
export function humanSize(n: number): string {
  if (n < 1000) return `${n}B`;
  const u = ['kB', 'MB', 'GB'];
  let v = n / 1000, i = 0;
  while (v >= 1000 && i < 2) { v /= 1000; i++; }
  return `${Number(v.toPrecision(4))}${u[i]}`;
}
const parseSize = (s: string): number => { const m = /^([\d.]+)\s*(kB|MB|GB)$/.exec(s); return m ? +m[1] * { kB: 1e3, MB: 1e6, GB: 1e9 }[m[2] as 'kB' | 'MB' | 'GB'] : 0; };

// ---------- the build context ----------

function ignorer(m: Machine, dir: string): (rel: string) => boolean {
  let text = '';
  try { text = m.fs.readFile(`${dir}/.dockerignore`, ROOT); } catch { /* none */ }
  const pats = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => ({ neg: l.startsWith('!'), p: l.replace(/^!/, '').replace(/^\/+|\/+$/g, '') }));
  const toRe = (p: string): RegExp => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}(?:/.*)?$`);
  return (rel) => pats.reduce((hit, { neg, p }) => (toRe(p).test(rel) ? !neg : hit), false);
}
function contextBytes(m: Machine, dir: string, ignored: (rel: string) => boolean): number {
  let total = 0, seen = 0;
  const walk = (d: string, rel: string): void => {
    for (const name of m.fs.readdir(d, ROOT)) {
      const r = rel ? `${rel}/${name}` : name;
      if (ignored(r) || ++seen > 4000) continue;
      const n = m.fs.lstat(`${d}/${name}`);
      if (n.kind === 'dir') walk(`${d}/${name}`, r); else if (n.kind === 'file') total += n.data.length;
    }
  };
  try { walk(dir, ''); } catch { /* unreadable */ }
  return total;
}
/** Whether COPY source `src` (a path or glob relative to the context) exists and is not ignored. */
function sourceExists(m: Machine, dir: string, src: string, ignored: (rel: string) => boolean): boolean {
  const rel = src.replace(/^\.?\/+/, '').replace(/\/+$/, '');
  if (rel === '' || rel === '.') return true;
  if (rel.split('/').includes('..')) return false;
  const slash = rel.lastIndexOf('/');
  const parent = slash < 0 ? '' : rel.slice(0, slash);
  const leaf = rel.slice(slash + 1);
  let names: string[] = [];
  try { names = m.fs.readdir(parent ? `${dir}/${parent}` : dir, ROOT); } catch { return false; }
  const re = new RegExp(`^${leaf.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return names.some((n) => re.test(n) && !ignored(parent ? `${parent}/${n}` : n));
}
const has = (st: Stage, file: string): boolean => st.copied.some((c) => c === '.' || file === c || file.startsWith(`${c}/`) || (c.includes('*') && new RegExp(`^${c.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(file)));

// ---------- RUN ----------

const NPM_ERR = (m: Machine, lines: string[]): string[] => lines.map((l) => (m.s.packages.npm?.startsWith('9.') ? `npm ERR! ${l}` : `npm error ${l}`.trimEnd()));
const TOOLS = ['vite', 'webpack', 'next', 'react-scripts', 'tsc', 'astro', 'nuxt', 'parcel'];

/** Output and exit code of one `RUN` (only npm is understood). */
function runNpm(m: Machine, st: Stage, dir: string, cmd: string): { out: string[]; code: number } | null {
  const words = cmd.trim().split(/\s+/);
  if (words[0] !== 'npm' && words[0] !== 'yarn') return null;
  const sub = words[1] === 'run' || words[1] === 'run-script' ? 'run' : words[1];
  if (!has(st, 'package.json')) {
    const pj = `${st.workdir}/package.json`;
    return { code: 254, out: NPM_ERR(m, [
      'code ENOENT', 'syscall open', `path ${pj}`, 'errno -2', `enoent Could not read package.json: Error: ENOENT: no such file or directory, open '${pj}'`,
      'enoent This is related to npm not being able to find a file.', 'enoent',
    ]) };
  }
  const pkg = readPkg(m.fs, dir);
  const p = pkg && pkg !== 'bad' ? pkg : {};
  if (sub === 'install' || sub === 'i' || sub === 'ci' || (words[0] === 'yarn' && !words[1])) {
    if (sub === 'ci' && !has(st, 'package-lock.json')) {
      return { code: 1, out: NPM_ERR(m, [
        'code EUSAGE', '', 'The `npm ci` command can only install with an existing package-lock.json or', 'npm-shrinkwrap.json with lockfileVersion >= 1. Run an install with npm@5 or',
        'later to generate a package-lock.json file, then try again.', '', 'Clean install a project', '', 'Usage:', 'npm ci', '', 'Run "npm help ci" for more info',
      ]) };
    }
    st.installed = true;
    const n = (Object.keys({ ...p.dependencies, ...p.devDependencies }).length + 1) * 9;
    return { code: 0, out: ['', `added ${n} packages, and audited ${n + 1} packages in 6s`, '', `${Math.max(1, Math.floor(n / 6))} packages are looking for funding`, '  run `npm fund` for details', '', 'found 0 vulnerabilities'] };
  }
  if (sub === 'run' || sub === 'build' || sub === 'test' || sub === 'start') {
    const name = sub === 'run' ? words[2] : sub;
    const script = name ? p.scripts?.[name] : undefined;
    if (!script) return { code: 1, out: NPM_ERR(m, [`Missing script: "${name ?? ''}"`, '', 'To see a list of scripts, run:', '  npm run']) };
    const head = ['', `> ${p.name ?? 'app'}@${p.version ?? '1.0.0'} ${name}`, `> ${script}`, ''];
    const tool = TOOLS.find((t) => new RegExp(`^${t}\\b`).test(script));
    if (tool && !st.installed) return { code: 127, out: [...head, `sh: 1: ${tool}: not found`] };
    if (name === 'build') {
      const built = BUILT_DIRS.map((d) => { try { return m.fs.readFile(`${dir}/${d}/index.html`, ROOT); } catch { return null; } }).find((h) => h !== null);
      const src = ['index.html', 'public/index.html'].map((f) => { try { return m.fs.readFile(`${dir}/${f}`, ROOT); } catch { return null; } }).find((h) => h !== null);
      st.built = built ?? src ?? `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>${p.name ?? 'app'}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n  </body>\n</html>\n`;
      return { code: 0, out: [...head, ...(tool === 'vite' ? ['vite v5.4.11 building for production...', 'transforming...', '✓ 34 modules transformed.', '✓ built in 1.20s'] : ['build finished'])] };
    }
    return { code: 0, out: head };
  }
  return null;
}

// ---------- build ----------

const subst = (text: string, args: Record<string, string>): string => text.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a: string, b: string) => args[a ?? b] ?? '');
const BUILD_INSTR = new Set(['FROM', 'WORKDIR', 'COPY', 'ADD', 'RUN']);
/** How many steps BuildKit numbers in stage `si`. */
const stepCount = (steps: DockerStep[], si: number): number => {
  let at = -1, c = 0;
  for (const s of steps) { if (s.instr === 'FROM') at++; if (at === si && BUILD_INSTR.has(s.instr)) c++; }
  return c;
};
const tagOf = (steps: DockerStep[], si: number, name: string | undefined, n: number): string =>
  (steps.filter((s) => s.instr === 'FROM').length > 1 ? `[${name ?? `stage-${si}`} ${n}/${stepCount(steps, si)}]` : `[${n}/${stepCount(steps, si)}]`);

export async function dockerBuild(ctx: Ctx, argv: string[]): Promise<number> {
  const m = ctx.m;
  const r = parseOpts(argv, BUILD_SPEC);
  if ('error' in r) return optFailure(ctx, 'build', r, 125);
  const kit = hasBuildx(m);
  if (r.flags.has('help')) { ctx.out(`Usage:  docker ${kit ? 'buildx ' : ''}build [OPTIONS] PATH | URL | -\n\nStart a build\n`); ctx.note('the option list is not shown in this lab'); return 0; }
  if (r.rest.length !== 1) {
    ctx.err(kit
      ? `ERROR: "docker buildx build" requires exactly 1 argument.\nSee 'docker buildx build --help'.\n\nUsage:  docker buildx build [OPTIONS] PATH | URL | -\n\nStart a build\n`
      : `"docker build" requires exactly 1 argument.\nSee 'docker build --help'.\n\nUsage:  docker build [OPTIONS] PATH | URL | -\n\nBuild an image from a Dockerfile\n`);
    return 1;
  }
  for (const n of r.notes) ctx.note(n);
  const denied = daemonProblem(ctx, { method: 'Post', path: kit ? '!/_ping' : '/build?dockerfile=Dockerfile&rm=1&version=1' });
  if (denied) { ctx.err(`${kit ? 'ERROR: ' : ''}${denied}\n`); return 1; }
  syncDockerListeners(m);
  const badTag = (r.values.t ?? []).find((t) => /[A-Z]/.test(splitRef(t).repo));
  if (badTag) { ctx.err(`${kit ? 'ERROR: ' : ''}invalid tag "${badTag}": repository name must be lowercase\n`); return 1; }
  const tags = (r.values.t ?? []).map(splitRef);
  const dir = m.fs.resolve(ctx.cwd, r.rest[0]);
  if (!m.fs.exists(dir)) { ctx.err(`${kit ? 'ERROR: unable to prepare context: path' : 'unable to prepare context: path'} "${r.rest[0]}" not found\n`); return 1; }
  const dfName = r.values.f?.[0] ?? 'Dockerfile';
  const quiet = r.flags.has('q');
  const say = (s: string): void => { if (!quiet) ctx.out(s); };
  const ignored = ignorer(m, dir);
  const bytes = contextBytes(m, dir, ignored);
  let text: string | null = null;
  try { text = m.fs.readFile(dfName.startsWith('/') ? dfName : `${dir}/${dfName}`, ctx.cred); } catch { text = null; }
  const defLines = (size: number): string => `${head(1, 1, 0.1, true)}${line(` => [internal] load build definition from ${dfName}`, '0.0s')}${line(` => => transferring dockerfile: ${size}B`, '0.0s')}`;
  if (text === null) {
    if (kit) say(defLines(2));
    ctx.err(kit ? `ERROR: failed to solve: failed to read dockerfile: open ${dfName}: no such file or directory\n` : `unable to prepare context: unable to evaluate symlinks in Dockerfile path: lstat ${dir}/${dfName}: no such file or directory\n`);
    return 1;
  }
  const parsed = parseDockerfile(text);
  if (parsed.error) {
    if (kit) say(defLines(text.length));
    ctx.err(kit ? `ERROR: failed to solve: ${parsed.error}\n` : `Error response from daemon: ${parsed.error}\n`);
    return 1;
  }
  const steps = parsed.steps;
  const args: Record<string, string> = {};
  for (const a of r.values.arg ?? []) { const i = a.indexOf('='); if (i > 0) args[a.slice(0, i)] = a.slice(i + 1); }
  const stages: Stage[] = [];
  const pulls: { key: string; tag: string }[] = [];
  const logs: string[][] = [];
  let failure: Failure | null = null;
  let noted = false;

  for (const [idx, step] of steps.entries()) {
    const cur = stages[stages.length - 1];
    if (step.instr === 'ARG') {
      const [k, d] = step.args.split('=');
      if (args[k.trim()] === undefined && d !== undefined) args[k.trim()] = d;
      continue;
    }
    if (step.instr === 'FROM') {
      const w = step.args.trim().split(/\s+/).filter((x) => !x.startsWith('--platform'));
      const ref = subst(w[0], args);
      const prev = stages.find((s) => s.name === ref);
      const st: Stage = { name: w[1]?.toUpperCase() === 'AS' ? w[2] : undefined, base: ref, key: null, tag: 'latest', local: null, copied: [], workdir: '/', installed: false, built: null, env: {}, cmd: [], entry: [], exposes: [], steps: [] };
      if (prev) Object.assign(st, { key: prev.key, tag: prev.tag, local: prev.local, env: { ...prev.env }, workdir: prev.workdir, exposes: [...prev.exposes], cmd: [...prev.cmd], entry: [...prev.entry] });
      else if (ref !== 'scratch') {
        const local = findImage(m, ref);
        if (local) {
          const b = splitRef(local.base ?? local.repo);
          Object.assign(st, { local, key: IMAGES[b.repo] ? b.repo : null, tag: b.tag, env: { ...local.env }, workdir: local.workdir ?? '/', exposes: [...(local.exposes ?? [])], cmd: cmdWords(local.cmd ?? '[]') });
        } else {
          const res = resolveImage(ref);
          if (!res.ok) {
            const msg = refError(ctx, ref, res);
            failure = {
              step: idx, label: `[internal] load metadata for docker.io/library/${res.repo}:${res.tag}`, legacy: msg.startsWith('Error') ? msg : `Error response from daemon: ${msg}`,
              buildkit: res.kind === 'denied'
                ? `${res.repo}:${res.tag}: failed to resolve source metadata for docker.io/library/${res.repo}:${res.tag}: pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed`
                : msg.replace(/^Error response from daemon: /, ''),
            };
            break;
          }
          st.key = res.ref.key; st.tag = res.ref.tag;
          if (!m.s.docker.images.some((i) => i.repo === st.key && i.tag === st.tag) && !pulls.some((p) => p.key === st.key && p.tag === st.tag)) pulls.push({ key: st.key, tag: st.tag });
        }
      }
      stages.push(st);
      const shown = ref === 'scratch' ? 'scratch' : st.local ? ref : `docker.io/library/${st.key}:${st.tag}@sha256:${digestOf(st.key ?? 'scratch', st.tag)}`;
      st.steps.push({ n: 1, title: `FROM ${shown}`, secs: st.local || !pulls.some((p) => p.key === st.key && p.tag === st.tag) ? 0.1 : 2.4 });
      continue;
    }
    if (!cur) continue;
    const si = stages.length - 1;
    const n = cur.steps.length + 1;
    const label = (title: string): string => `${tagOf(steps, si, cur.name, n)} ${title}`;
    const fail = (title: string, buildkit: string, legacy: string, output?: string[]): void => { failure = { step: idx, label: label(title), buildkit, legacy, output }; };
    switch (step.instr) {
      case 'WORKDIR':
        cur.workdir = step.args.startsWith('/') ? step.args : `${cur.workdir === '/' ? '' : cur.workdir}/${step.args}`;
        cur.steps.push({ n, title: `WORKDIR ${cur.workdir}`, secs: 0.1 });
        break;
      case 'COPY': case 'ADD': {
        const title = `${step.instr} ${step.args}`;
        const words = step.args.split(/\s+/).filter(Boolean);
        const from = words.find((x) => x.startsWith('--from='))?.slice(7);
        const paths = words.filter((x) => !x.startsWith('--'));
        if (/^https?:\/\//.test(paths[0] ?? '')) { ctx.note(`${step.instr} from a URL is not simulated in this lab`); return 1; }
        if (paths.length < 2) { const e = `dockerfile parse error on line ${step.line}: ${step.instr} requires at least two arguments`; fail(title, e, `Error response from daemon: ${e}`); break; }
        const dest = paths[paths.length - 1];
        if (from) {
          const src = stages.find((s) => s.name === from) ?? stages[+from];
          if (!src && !resolveImage(from).ok) { fail(title, `${from}: not found`, `Error response from daemon: invalid from flag value ${from}: pull access denied for ${from}, repository does not exist or may require 'docker login'`); break; }
          const to = dest.startsWith('/') ? dest : `${cur.workdir}/${dest}`;
          if (src?.built && (/^\/usr\/share\/nginx\/html|^\/usr\/local\/apache2\/htdocs/.test(to) || cur.key === 'node' || cur.key === 'python')) cur.site = src.built;
        } else {
          const bad = paths.slice(0, -1).find((p) => !sourceExists(m, dir, p, ignored));
          if (bad !== undefined) {
            const rel = bad.replace(/^\.?\/+/, '');
            fail(title, `failed to compute cache key: failed to calculate checksum of ref ${hex(`ref:${bad}:${idx}`, 25)}::${hex(`r2:${bad}`, 25)}: "/${rel}": not found`, `${step.instr} failed: file not found in build context or excluded by .dockerignore: stat ${rel}: file does not exist`);
            break;
          }
          for (const p of paths.slice(0, -1)) cur.copied.push(p.replace(/^\.?\/+/, '').replace(/\/+$/, '') || '.');
          if (cur.copied.includes('.')) cur.copied = ['.'];
        }
        cur.steps.push({ n, title, secs: 0.1 });
        break;
      }
      case 'RUN': {
        const parts = step.args.split(/\s*&&\s*/);
        let out: string[] = [], code = 0, understood = false;
        for (const part of parts) {
          const res = runNpm(m, cur, dir, subst(part, { ...args, ...cur.env }));
          if (!res) { if (!noted) { noted = true; ctx.note('RUN steps other than npm are not simulated in this lab: they are skipped'); } continue; }
          understood = true;
          out = out.concat(res.out);
          if (res.code !== 0) { code = res.code; break; }
        }
        const title = `RUN ${step.args}`;
        cur.steps.push({ n, title, secs: understood ? 4.1 : 0.2 });
        logs[idx] = out;
        if (code !== 0) fail(title, `process "/bin/sh -c ${step.args}" did not complete successfully: exit code: ${code}`, `The command '/bin/sh -c ${step.args}' returned a non-zero code: ${code}`, out);
        break;
      }
      case 'ENV':
        if (/=/.test(step.args.split(/\s+/)[0])) for (const kv of step.args.match(/(\w+)=("[^"]*"|\S*)/g) ?? []) { const j = kv.indexOf('='); cur.env[kv.slice(0, j)] = kv.slice(j + 1).replace(/^"|"$/g, ''); }
        else { const [k, ...v] = step.args.split(/\s+/); cur.env[k] = v.join(' '); }
        break;
      case 'EXPOSE': for (const p of step.args.split(/\s+/)) { const x = +p.replace(/\/(tcp|udp)$/, ''); if (Number.isInteger(x) && x > 0) cur.exposes.push(x); } break;
      case 'CMD': cur.cmd = cmdWords(step.args); break;
      case 'ENTRYPOINT': cur.entry = cmdWords(step.args); break;
      default:
        if (UNSIMULATED.has(step.instr)) {
          if (step.instr === 'SHELL' || step.instr === 'ONBUILD') { ctx.note(`${step.instr} is not simulated in this lab`); return 1; }
          ctx.note(`${step.instr} is not simulated in this lab (ignored)`);
        }
    }
    if (failure) break;
  }
  const fin = stages[stages.length - 1];
  const imgId = hex(`build:${m.now()}:${m.s.docker.images.length}:${text.length}`, 64);
  const secs = stages.flatMap((s) => s.steps).reduce((a, s) => a + s.secs, 0) + 0.4;
  const done = failure ? null : kit
    ? kitOutput(stages, steps, text, { dfName, bytes, imgId, tags, secs, failure: null })
    : legacyOutput(stages, steps, logs, { bytes, imgId, pulls, failure: null });
  if (done) say(done);
  else {
    const f = failure as Failure;
    if (kit) { const o = kitOutput(stages, steps, text, { dfName, bytes, imgId, tags, secs, failure: f }); say(o.split('\x00')[0]); ctx.err(o.split('\x00')[1]); }
    else { const o = legacyOutput(stages, steps, logs, { bytes, imgId, pulls, failure: f }); say(o.split('\x00')[0]); ctx.err(o.split('\x00')[1]); }
    return 1;
  }
  for (const p of pulls) addImage(m, p.key, p.tag);
  const baseKey = fin.local ? fin.local.base ?? `${fin.local.repo}:${fin.local.tag}` : fin.key ? `${fin.key}:${fin.tag}` : 'scratch';
  const bytesTotal = (fin.key ? parseSize(sizeOf(fin.key, fin.tag)) : 0) + (fin.installed ? 28e6 : 2e6) + bytes;
  const argv2 = fin.entry.length ? [...fin.entry, ...fin.cmd] : fin.cmd;
  const img: Image = {
    repo: '', tag: '', id: imgId, size: humanSize(Math.round(bytesTotal)).replace(/^(\d+)\.\d+(MB|kB)$/, '$1$2'), built: true, base: baseKey,
    cmd: argv2.length ? JSON.stringify(argv2) : undefined, exposes: fin.exposes.length ? fin.exposes : undefined, env: Object.keys(fin.env).length ? fin.env : undefined,
    site: fin.site, appDir: dir, workdir: fin.workdir === '/' ? undefined : fin.workdir, modules: fin.installed || undefined, createdAt: m.now(),
  };
  for (const t of tags.length ? tags : [{ repo: '<none>', tag: '<none>' }]) {
    m.s.docker.images = m.s.docker.images.filter((i) => !(i.repo === t.repo && i.tag === t.tag && t.repo !== '<none>'));
    m.s.docker.images.push({ ...img, repo: t.repo, tag: t.tag });
  }
  if (quiet) ctx.out(`sha256:${imgId}\n`);
  else if (!kit) ctx.out(`Successfully built ${short(imgId)}\n${tags.map((t) => `Successfully tagged ${t.repo}:${t.tag}\n`).join('')}`);
  return 0;
}

// ---------- BuildKit progress ----------

const W = 80;
function line(text: string, t: string): string {
  const room = W - t.length;
  return `${text.length >= room ? `${text.slice(0, room - 3)}...` : text.padEnd(room)}${t}\n`;
}
const head = (done: number, total: number, secs: number, finished: boolean): string => `[+] Building ${times(secs)} (${done}/${total})${finished ? ' FINISHED' : ''}`.padEnd(W - 14) + 'docker:default\n';

interface Out { dfName: string; bytes: number; imgId: string; tags: { repo: string; tag: string }[]; secs: number; failure: Failure | null }
/** The progress text; on failure `progress \0 error` (the error goes to stderr). */
function kitOutput(stages: Stage[], steps: DockerStep[], text: string, k: Out): string {
  let o = '';
  let vertices = 0;
  const v = (title: string, t: string, subs: [string, string][] = []): void => { vertices++; o += line(` => ${title}`, t); for (const [s, st] of subs) o += line(` => => ${s}`, st); };
  v(`[internal] load build definition from ${k.dfName}`, '0.0s', [[`transferring dockerfile: ${text.length}B`, '0.0s']]);
  for (const b of new Set(stages.filter((s) => s.key && !s.local).map((s) => `docker.io/library/${s.key}:${s.tag}`))) v(`[internal] load metadata for ${b}`, '1.1s');
  v('[internal] load .dockerignore', '0.0s', [['transferring context: 2B', '0.0s']]);
  let ctxShown = false;
  let failedAt = false;
  const fail = k.failure;
  for (const [si, st] of stages.entries()) {
    for (const s of st.steps) {
      const label = `${tagOf(steps, si, st.name, s.n)} ${s.title}`;
      if (/^(COPY|ADD) /.test(s.title) && !/--from=/.test(s.title) && !ctxShown) { ctxShown = true; v('[internal] load build context', '0.0s', [[`transferring context: ${humanSize(k.bytes)}`, '0.0s']]); }
      if (fail && fail.label === label) { failedAt = true; vertices++; o += line(` => ERROR ${label}`, times(s.secs)); break; }
      v(label, times(s.secs), s.n === 1 ? [[`resolve ${s.title.replace(/^FROM /, '')}`, '0.0s']] : []);
    }
    if (failedAt) break;
  }
  if (fail && !failedAt) { vertices++; o += line(` => ERROR ${fail.label}`, '0.4s'); }
  if (!fail) {
    v('exporting to image', '0.3s', [['exporting layers', '0.2s'], [`writing image sha256:${k.imgId}`, '0.0s'], ...k.tags.map((t): [string, string] => [`naming to docker.io/library/${t.repo}:${t.tag}`, '0.0s'])]);
    return head(vertices, vertices, k.secs, true) + o;
  }
  const where = steps[fail.step];
  let err = `------\n > ${fail.label}:\n`;
  let ms = 412;
  for (const l of fail.output ?? []) { err += `0.${String(ms).padStart(3, '0')} ${l}\n`; ms += 7; }
  err += '------\n';
  const all = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  err += `${k.dfName}:${where.line}\n--------------------\n`;
  for (let i = Math.max(1, where.line - 2); i <= Math.min(all.length, where.line + 2); i++) err += i === where.line ? `${String(i).padStart(4)} | >>> ${all[i - 1]}\n` : `${String(i).padStart(4)} |     ${all[i - 1]}\n`;
  err += `--------------------\nERROR: failed to solve: ${fail.buildkit}\n`;
  return `${head(vertices - 1, vertices, k.secs, false)}${o}\x00${err}`;
}

// ---------- legacy builder ----------

interface Legacy { bytes: number; imgId: string; pulls: { key: string; tag: string }[]; failure: Failure | null }
function legacyOutput(stages: Stage[], steps: DockerStep[], logs: string[][], k: Legacy): string {
  let o = 'DEPRECATED: The legacy builder is deprecated and will be removed in a future release.\n            Install the buildx component to build images with BuildKit:\n            https://docs.docker.com/go/buildx/\n\n';
  o += `Sending build context to Docker daemon  ${humanSize(k.bytes)}\n`;
  let layer = 0;
  const newId = (): string => hex(`layer:${k.imgId}:${layer++}`);
  let si = -1;
  for (const [idx, s] of steps.entries()) {
    if (k.failure && idx > k.failure.step) break;
    o += `Step ${idx + 1}/${steps.length} : ${s.instr} ${s.args}\n`;
    if (s.instr === 'ARG') { o += ` ---> Running in ${newId()}\n`; continue; }
    if (s.instr === 'FROM') {
      si++;
      const st = stages[si];
      if (k.failure?.step === idx) return `${o}\x00${k.failure.legacy}\n`;
      const p = k.pulls.find((x) => x.key === st.key && x.tag === st.tag);
      if (p) { o += `${p.tag}: Pulling from library/${p.key}\n${layerLines(p.key, p.tag).join('\n')}\nDigest: sha256:${digestOf(p.key, p.tag)}\nStatus: Downloaded newer image for ${p.key}:${p.tag}\n`; k.pulls.splice(k.pulls.indexOf(p), 1); }
      o += ` ---> ${short(st.local?.id ?? (st.key ? imageId(st.key, st.tag) : newId()))}\n`;
      continue;
    }
    if (k.failure?.step === idx) {
      if (s.instr === 'RUN') o += ` ---> Running in ${newId()}\n${(k.failure.output ?? []).map((l) => `${l}\n`).join('')}`;
      return `${o}\x00${k.failure.legacy}\n`;
    }
    if (s.instr === 'COPY' || s.instr === 'ADD') { o += ` ---> ${newId()}\n`; continue; }
    const id = newId();
    o += ` ---> Running in ${id}\n${(logs[idx] ?? []).map((l) => `${l}\n`).join('')}Removing intermediate container ${id}\n ---> ${newId()}\n`;
  }
  return k.failure ? `${o}\x00` : o;
}
