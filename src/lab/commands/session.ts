// Small helpers shared by the account, sudo and process commands.
import type { Ctx } from '../types';
import type { Shell } from '../shell/exec';
import { gnuInvalid } from '../core/flags';

/** The executor behind `ctx.sh` (commands that need frames, closing the session, or `shellError`). */
export const shellOf = (ctx: Ctx): Shell => ctx.sh as unknown as Shell;

export const isRoot = (ctx: Ctx): boolean => ctx.cred.uid === 0;

/** `useradd: invalid option -- 'z'` followed by the tool's usage line (shadow-utils style). */
export function shadowInvalid(cmd: string, usage: string): (flag: string) => string {
  return (flag) => {
    const first = flag.startsWith('--') ? `${cmd}: unrecognized option '${flag}'` : `${cmd}: invalid option -- '${flag}'`;
    return `${first}\nUsage: ${usage}`;
  };
}

export { gnuInvalid };

/** 24.04 pam_pwquality-style complaint about a password, or null when it is fine. */
export function badPassword(pw: string, old?: string): string | null {
  if (old !== undefined && pw === old) return 'The password is the same as the old one';
  if (pw.length < 8) return 'The password is shorter than 8 characters';
  if (pw === [...pw].reverse().join('')) return 'The password is a palindrome';
  if (/^(.)\1+$/.test(pw)) return 'The password consists of the same character';
  if (DICTIONARY.has(pw.toLowerCase())) return 'The password fails the dictionary check - it is based on a dictionary word';
  return null;
}

const DICTIONARY = new Set(['password', 'password1', 'qwertyui', 'qwerty123', '12345678', '123456789', 'abcdefgh', 'iloveyou', 'letmein1', 'welcome1', 'administrator']);
