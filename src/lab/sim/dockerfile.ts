// Dockerfile parser for `docker build` (Task 21): one step per instruction, comments and `\` continuations handled.
export interface DockerStep { instr: string; args: string; line: number }
export interface Dockerfile { steps: DockerStep[]; error?: string }

const INSTRUCTIONS = new Set(['FROM', 'WORKDIR', 'COPY', 'ADD', 'RUN', 'ENV', 'ARG', 'EXPOSE', 'CMD', 'ENTRYPOINT', 'USER', 'LABEL']);
/** Real instructions the lab does not run: the build stops with a note rather than pretending. */
export const UNSIMULATED = new Set(['VOLUME', 'HEALTHCHECK', 'SHELL', 'STOPSIGNAL', 'ONBUILD', 'MAINTAINER']);

/** Steps of a Dockerfile; `line` is the 1-based line where the instruction starts. */
export function parseDockerfile(text: string): Dockerfile {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const steps: DockerStep[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    const start = i + 1;
    let body = t;
    while (body.endsWith('\\') && i + 1 < lines.length) {
      i++;
      const next = lines[i].trim();
      if (next.startsWith('#')) { body = body.slice(0, -1).trimEnd(); body += ' \\'; continue; }
      body = `${body.slice(0, -1).trimEnd()} ${next}`;
    }
    body = body.replace(/\s*\\$/, '');
    const m = /^(\S+)\s*(.*)$/.exec(body)!;
    const instr = m[1].toUpperCase();
    if (!INSTRUCTIONS.has(instr) && !UNSIMULATED.has(instr)) return { steps, error: `dockerfile parse error on line ${start}: unknown instruction: ${m[1]}` };
    if (!m[2] && instr !== 'CMD' && instr !== 'ENTRYPOINT' && instr !== 'RUN') return { steps, error: `dockerfile parse error on line ${start}: ${instr} requires at least one argument` };
    steps.push({ instr, args: m[2], line: start });
  }
  if (!steps.length) return { steps, error: 'the Dockerfile cannot be empty' };
  if (steps[0].instr !== 'FROM' && steps[0].instr !== 'ARG') return { steps, error: `dockerfile parse error on line ${steps[0].line}: no build stage in current context` };
  return { steps };
}

/** `CMD ["node","server.js"]` or `CMD node server.js` → the words. */
export function cmdWords(args: string): string[] {
  const t = args.trim();
  if (t.startsWith('[')) {
    try { const j = JSON.parse(t); if (Array.isArray(j)) return j.map(String); } catch { /* shell form */ }
  }
  return t.split(/\s+/).filter(Boolean);
}
