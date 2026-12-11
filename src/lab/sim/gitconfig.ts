// git's config file format (~/.gitconfig, .git/config, /etc/gitconfig): read, set, add, unset, list.

export interface ConfigName { section: string; sub: string | null; key: string }

/** `user.name` → user/name; `remote.origin.url` → remote/"origin"/url. null = no section or an invalid key. */
export function splitName(name: string): ConfigName | null {
  const first = name.indexOf('.');
  const last = name.lastIndexOf('.');
  if (first <= 0 || last === name.length - 1) return null;
  const section = name.slice(0, first);
  const key = name.slice(last + 1);
  if (!/^[A-Za-z0-9-]+$/.test(section) || !/^[A-Za-z][A-Za-z0-9-]*$/.test(key)) return null;
  return { section: section.toLowerCase(), sub: first === last ? null : name.slice(first + 1, last), key: key.toLowerCase() };
}

const HEADER = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(?:[#;].*)?$/;
const ENTRY = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/;

function parseValue(raw: string | undefined): string {
  if (raw === undefined) return 'true';
  let out = '';
  let q = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') { q = !q; continue; }
    if (!q && (c === '#' || c === ';')) break;
    if (c === '\\' && i + 1 < raw.length) { const n = raw[++i]; out += n === 'n' ? '\n' : n === 't' ? '\t' : n; continue; }
    out += c;
  }
  return q ? out : out.replace(/\s+$/, '');
}

function quote(v: string): string {
  const esc = v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
  return /^\s|\s$|[#;]/.test(v) ? `"${esc}"` : esc;
}

interface Line { text: string; section: string | null; sub: string | null; key: string | null; value: string }

function lines(text: string): Line[] {
  let section: string | null = null;
  let sub: string | null = null;
  return text.split('\n').map((t) => {
    const h = HEADER.exec(t);
    if (h) {
      const dot = h[1].indexOf('.');
      section = (dot < 0 ? h[1] : h[1].slice(0, dot)).toLowerCase();
      sub = h[2] !== undefined ? h[2].replace(/\\(.)/g, '$1') : dot < 0 ? null : h[1].slice(dot + 1).toLowerCase();
      return { text: t, section, sub, key: null, value: '' };
    }
    const e = /^\s*[#;]/.test(t) ? null : ENTRY.exec(t);
    return e && section ? { text: t, section, sub, key: e[1].toLowerCase(), value: parseValue(e[2]) } : { text: t, section, sub, key: null, value: '' };
  });
}

const matches = (l: Line, n: ConfigName) => l.section === n.section && l.sub === n.sub;

/** Every value of `name`, in file order. */
export function configGetAll(text: string, name: string): string[] {
  const n = splitName(name);
  if (!n) return [];
  return lines(text).filter((l) => matches(l, n) && l.key === n.key).map((l) => l.value);
}

/** `git config --list` lines: `section.sub.key=value`. */
export function configList(text: string): string[] {
  return lines(text).filter((l) => l.key).map((l) => `${l.section}${l.sub !== null ? `.${l.sub}` : ''}.${l.key}=${l.value}`);
}

/** Sets (replacing the last value) or, with `add`, appends a value. `name` must be valid (splitName). */
export function configSet(text: string, name: string, value: string, add = false): string {
  const n = splitName(name)!;
  const ls = lines(text.endsWith('\n') ? text.slice(0, -1) : text);
  if (ls.length === 1 && ls[0].text === '') ls.pop();
  const entry = `\t${n.key} = ${quote(value)}`;
  if (!add) {
    for (let i = ls.length - 1; i >= 0; i--) {
      if (matches(ls[i], n) && ls[i].key === n.key) { ls[i] = { ...ls[i], text: entry }; return ls.map((l) => l.text).join('\n') + '\n'; }
    }
  }
  let at = -1;
  for (let i = 0; i < ls.length; i++) if (matches(ls[i], n)) at = i;
  const out = ls.map((l) => l.text);
  if (at >= 0) out.splice(at + 1, 0, entry);
  else out.push(n.sub === null ? `[${n.section}]` : `[${n.section} "${n.sub.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`, entry);
  return out.join('\n') + '\n';
}

/** Removes every value of `name`; null when there was none. */
export function configUnset(text: string, name: string): string | null {
  const n = splitName(name);
  if (!n) return null;
  const ls = lines(text);
  const keep = ls.filter((l) => !(matches(l, n) && l.key === n.key));
  return keep.length === ls.length ? null : keep.map((l) => l.text).join('\n');
}
