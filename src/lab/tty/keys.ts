// Turn raw xterm onData chunks into Key objects (shared by the line editor and fullscreen apps).
import type { Key } from '../types';

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

const k = (key: string, mods = 0): Key => ({ key, shift: !!(mods & 1), alt: !!(mods & 2), ctrl: !!(mods & 4) });

const CSI_LETTER: Record<string, string> = {
  A: 'ArrowUp', B: 'ArrowDown', C: 'ArrowRight', D: 'ArrowLeft', H: 'Home', F: 'End', P: 'F1', Q: 'F2', R: 'F3', S: 'F4',
};
const CSI_TILDE: Record<string, string> = {
  '1': 'Home', '2': 'Insert', '3': 'Delete', '4': 'End', '5': 'PageUp', '6': 'PageDown', '7': 'Home', '8': 'End',
  '15': 'F5', '17': 'F6', '18': 'F7', '19': 'F8', '20': 'F9', '21': 'F10', '23': 'F11', '24': 'F12',
};

/** Strip bracketed-paste markers. `paste` is true if any were present. */
export function stripPasteMarkers(data: string): { text: string; paste: boolean } {
  const paste = data.includes(PASTE_START) || data.includes(PASTE_END);
  return { text: paste ? data.split(PASTE_START).join('').split(PASTE_END).join('') : data, paste };
}

/** Map a chunk of terminal input to keys. `\r\n` counts as one Enter; lone `\n` is Enter too. */
export function mapKeys(data: string): Key[] {
  const out: Key[] = [];
  let i = 0;
  while (i < data.length) {
    const c = data[i];
    if (c === '\x1b') {
      const rest = data.slice(i);
      const csi = /^\x1b\[([\d;]*)([A-Za-z~])/.exec(rest);
      if (csi) {
        const nums = csi[1] ? csi[1].split(';') : [];
        const mods = nums.length > 1 ? Math.max(0, Number(nums[1]) - 1) : 0;
        i += csi[0].length;
        if (csi[2] === 'Z') out.push(k('Tab', 1));
        else if (csi[2] === '~') out.push(k(CSI_TILDE[nums[0]] ?? 'Unidentified', mods));
        else out.push(k(CSI_LETTER[csi[2]] ?? 'Unidentified', mods));
        continue;
      }
      const ss3 = /^\x1bO([A-Za-z])/.exec(rest);
      if (ss3) { out.push(k(CSI_LETTER[ss3[1]] ?? 'Unidentified')); i += 3; continue; }
      if (rest.length > 1 && rest[1] !== '\x1b') {
        // Alt+key
        const inner = mapKeys(String.fromCodePoint(rest.codePointAt(1)!))[0];
        out.push({ ...inner, alt: true });
        i += 1 + String.fromCodePoint(rest.codePointAt(1)!).length;
        continue;
      }
      out.push(k('Escape'));
      i++;
      continue;
    }
    const cp = String.fromCodePoint(data.codePointAt(i)!);
    i += cp.length;
    if (cp === '\r') { out.push(k('Enter')); if (data[i] === '\n') i++; }
    else if (cp === '\n') out.push(k('Enter'));
    else if (cp === '\t') out.push(k('Tab'));
    else if (cp === '\x7f' || cp === '\b') out.push(k('Backspace'));
    else if (cp === '\x00') out.push(k(' ', 4));
    else if (cp < ' ') out.push(k(String.fromCharCode(cp.charCodeAt(0) + 96), 4));
    else out.push(k(cp, cp !== cp.toLowerCase() && cp === cp.toUpperCase() ? 1 : 0));
  }
  return out;
}
