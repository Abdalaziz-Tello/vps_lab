// POSIX BRE/ERE (as used by grep and sed) translated to JavaScript regular expressions.

const CLASSES: Record<string, string> = {
  alpha: 'a-zA-Z', digit: '0-9', alnum: 'a-zA-Z0-9', upper: 'A-Z', lower: 'a-z', space: ' \\t\\n\\r\\f\\v',
  blank: ' \\t', punct: '!-\\/:-@\\[-`{-~', xdigit: '0-9A-Fa-f', word: 'A-Za-z0-9_',
};

/** Translate a pattern. `ere`: extended syntax; otherwise basic (`\(`, `\|`, `\+`, `\?`, `\{` are the specials). */
export function toJsRegex(src: string, ere: boolean, flags = ''): RegExp {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '[') {
      let j = i + 1;
      let cls = '[';
      if (src[j] === '^') { cls += '^'; j++; }
      if (src[j] === ']') { cls += '\\]'; j++; }
      for (; j < src.length && src[j] !== ']'; j++) {
        if (src[j] === '[' && src[j + 1] === ':') {
          const end = src.indexOf(':]', j + 2);
          if (end > 0) { cls += CLASSES[src.slice(j + 2, end)] ?? ''; j = end + 1; continue; }
        }
        cls += src[j] === '\\' || src[j] === '[' ? '\\' + src[j] : src[j];
      }
      if (j >= src.length) throw new Error('Unmatched [, [^, [:, [., or [=');
      out += cls + ']';
      i = j;
      continue;
    }
    if (c === '\\' && i + 1 < src.length) {
      const n = src[++i];
      if (!ere && '(){}|+?'.includes(n)) out += n;
      else if (n === '<' || n === '>') out += '\\b';
      else if (n === 'w' || n === 'W' || n === 's' || n === 'S' || n === 'b' || n === 'B' || /\d/.test(n)) out += '\\' + n;
      else out += /[\w]/.test(n) ? n : '\\' + n;
      continue;
    }
    if (ere) { out += c; continue; }
    if ('(){}|+?'.includes(c)) out += '\\' + c;
    else if (c === '*' && (out === '' || out.endsWith('(') && !out.endsWith('\\('))) out += '\\*';
    else out += c;
  }
  try { return new RegExp(out, flags); } catch {
    throw new Error(ere ? 'Unmatched ( or \\(' : 'Invalid regular expression');
  }
}

/** A literal string as a regular expression. */
export function literalRegex(s: string, flags = ''): RegExp {
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
}
