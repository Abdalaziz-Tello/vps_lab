// Database passwords are kept as salted hashes (never the typed text) in the machine state, like /etc/shadow.
// Synchronous SHA-256 (core/sha256.ts) so container creation and every client can use it without awaiting.
import { sha256Hex } from './sha256';

/** `$lab$<salt>$<hex>` for the password `plain`. */
export function hashPw(plain: string): string {
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  return `$lab$${salt}$${sha256Hex(salt + plain)}`;
}

/** Whether `plain` is the password behind `stored` (a hash from hashPw). */
export function checkPw(stored: string | undefined, plain: string): boolean {
  const m = /^\$lab\$([0-9a-f]+)\$([0-9a-f]{64})$/.exec(stored ?? '');
  return !!m && sha256Hex(m[1] + plain) === m[2];
}
