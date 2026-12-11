// "Did you mean" for typos: a close match among known names (like Ubuntu's command-not-found suggestions).

/** Edit distance where swapping two neighbouring letters counts as one edit (optimal string alignment). */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/**
 * The closest candidate, or null. Words of 2 characters or fewer get none; up to 4 characters allow one edit (so `foo`
 * is not "fmt"), longer words two. Ties go to the earlier candidate, so list preferred names first.
 */
export function closestWord(word: string, candidates: Iterable<string>): string | null {
  if (word.length <= 2) return null;
  const max = word.length <= 4 ? 1 : 2;
  let best: string | null = null;
  let bestD = max + 1;
  for (const c of candidates) {
    if (c === word || Math.abs(c.length - word.length) > max) continue;
    const dist = editDistance(word, c);
    if (dist < bestD) { best = c; bestD = dist; }
  }
  return best;
}

/** The one-line hint, or '' when nothing is close. */
export function didYouMeanLine(word: string, candidates: Iterable<string>): string {
  const s = closestWord(word, candidates);
  return s ? `Did you mean: ${s}?\n` : '';
}

/** For a command name: a close command, or `ls -la` for `ls_la` (an underscore typed instead of ` -`). */
export function suggestCommand(name: string, known: string[], isKnown: (n: string) => boolean): string | null {
  const flags = /^([a-z][\w.-]*?)_([A-Za-z]+)$/.exec(name);
  if (flags && isKnown(flags[1])) return `${flags[1]} -${flags[2]}`;
  return closestWord(name, known);
}
