// SSH key material for the lab: public-key blobs in the real wire format, SHA256 fingerprints,
// the drunken-bishop randomart, and a private-key file format that only the lab can read back.
import { sha256Hex, sha256HexBytes } from '../core/sha256';

export type KeyType = 'ed25519' | 'rsa' | 'ecdsa';
/** `pass` is the plain passphrase when creating a key and `hash:<h>` after decodePrivate. */
export interface KeyInfo { type: KeyType; bits: number; blob: string; comment: string; pass: string }

const WIRE_NAME: Record<KeyType, string> = { ed25519: 'ssh-ed25519', rsa: 'ssh-rsa', ecdsa: 'ecdsa-sha2-nistp256' };
export const KEY_TYPES = Object.values(WIRE_NAME);
export const TYPE_LABEL: Record<KeyType, string> = { ed25519: 'ED25519', rsa: 'RSA', ecdsa: 'ECDSA' };

const hexBytes = (hex: string): number[] => hex.match(/../g)!.map((h) => parseInt(h, 16));
const b64 = (bytes: ArrayLike<number>): string => btoa(String.fromCharCode(...Array.from(bytes)));
const unb64 = (s: string): number[] => Array.from(atob(s), (c) => c.charCodeAt(0));
const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const str = (s: string): number[] => [...u32(s.length), ...Array.from(s, (c) => c.charCodeAt(0))];

/** Deterministic pseudo-random bytes from a seed (host keys); keygen passes a random seed. */
function bytesFrom(seed: string, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; out.length < n; i++) out.push(...hexBytes(sha256Hex(`${seed}:${i}`)));
  return out.slice(0, n);
}
function randomSeed(): string {
  return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** The base64 public-key blob (second field of a `.pub` line). */
export function makeBlob(type: KeyType, bits: number, seed: string = randomSeed()): string {
  if (type === 'ed25519') return b64([...str('ssh-ed25519'), ...u32(32), ...bytesFrom(seed, 32)]);
  if (type === 'ecdsa') return b64([...str('ecdsa-sha2-nistp256'), ...str('nistp256'), ...u32(65), 4, ...bytesFrom(seed, 64)]);
  const n = bits / 8;
  return b64([...str('ssh-rsa'), ...u32(3), 1, 0, 1, ...u32(n + 1), 0, ...bytesFrom(seed, n)]);
}

/** `SHA256:` + unpadded base64 of the digest of the blob. */
export function fingerprint(blob: string): string {
  return `SHA256:${b64(digest(blob)).replace(/=+$/, '')}`;
}
/** Raw SHA-256 of the decoded key bytes, as ssh-keygen -l computes it. */
function digest(blob: string): number[] {
  let bytes: number[];
  try { bytes = unb64(blob); } catch { bytes = Array.from(blob, (c) => c.charCodeAt(0)); }
  return hexBytes(sha256HexBytes(Uint8Array.from(bytes)));
}

export const pubLine = (k: Pick<KeyInfo, 'type' | 'blob' | 'comment'>): string => `${WIRE_NAME[k.type]} ${k.blob}${k.comment ? ` ${k.comment}` : ''}`;

/** Parse a `.pub` / authorized_keys line (options allowed in front). */
export function parsePubLine(line: string): { type: KeyType; blob: string; comment: string; options: string } | null {
  const toks = line.trim().split(/\s+/);
  for (let i = 0; i < toks.length - 1; i++) {
    const t = (Object.keys(WIRE_NAME) as KeyType[]).find((k) => WIRE_NAME[k] === toks[i]);
    if (t) return { type: t, blob: toks[i + 1], comment: toks.slice(i + 2).join(' '), options: toks.slice(0, i).join(' ') };
  }
  return null;
}

export const PASS_HASH = (pass: string): string => (pass ? sha256Hex(`lab-ssh-key:${pass}`).slice(0, 16) : '');

const BEGIN = '-----BEGIN OPENSSH PRIVATE KEY-----';
const END = '-----END OPENSSH PRIVATE KEY-----';
const MAGIC = 'openssh-key-v1\0';
const whiten = (i: number): number => (i * 131 + 17) & 255;

/** A private key file: looks like OpenSSH's, carries the lab's own payload (type, public blob, passphrase hash). */
export function encodePrivate(k: KeyInfo): string {
  const payload = `labkey\0${k.type}\0${k.bits}\0${k.blob}\0${PASS_HASH(k.pass)}\0${k.comment}\0`;
  const target = k.type === 'rsa' ? Math.round(k.bits * 0.82) : k.type === 'ecdsa' ? 490 : 380;
  const pad = bytesFrom(`${k.blob}pad`, Math.max(0, target - payload.length - MAGIC.length));
  const raw = [...Array.from(MAGIC, (c) => c.charCodeAt(0)), ...Array.from(payload, (c) => c.charCodeAt(0) ^ whiten(0)), ...pad];
  const body = b64(raw).match(/.{1,70}/g)!.join('\n');
  return `${BEGIN}\n${body}\n${END}\n`;
}

export function decodePrivate(text: string): KeyInfo | null {
  const m = new RegExp(`${BEGIN}\\n([A-Za-z0-9+/=\\n]+)\\n${END}`).exec(text);
  if (!m) return null;
  let raw: number[];
  try { raw = unb64(m[1].replace(/\n/g, '')); } catch { return null; }
  const head = String.fromCharCode(...raw.slice(0, MAGIC.length));
  if (head !== MAGIC) return null;
  const rest = String.fromCharCode(...raw.slice(MAGIC.length).map((b) => b ^ whiten(0)));
  const f = rest.split('\0');
  if (f[0] !== 'labkey' || f.length < 7) return null;
  const type = f[1] as KeyType;
  if (!(type in WIRE_NAME)) return null;
  return { type, bits: Number(f[2]), blob: f[3], pass: f[4] ? `hash:${f[4]}` : '', comment: f[5] };
}

/** Encrypted keys store only the passphrase hash. */
export const passMatches = (k: KeyInfo, typed: string): boolean => k.pass === `hash:${PASS_HASH(typed)}`;

/** OpenSSH's drunken-bishop picture of a fingerprint (the default `-l` visual host key). */
export function randomart(blob: string, type: KeyType, bits: number): string[] {
  const W = 17, H = 9;
  const sym = ' .o+=*BOX@%&#/^SE';
  const len = sym.length - 1;
  const field: number[][] = Array.from({ length: W }, () => Array<number>(H).fill(0));
  let x = W >> 1, y = H >> 1;
  for (const byte of digest(blob)) {
    let input = byte;
    for (let i = 0; i < 4; i++) {
      x += input & 1 ? 1 : -1;
      y += input & 2 ? 1 : -1;
      x = Math.max(0, Math.min(W - 1, x));
      y = Math.max(0, Math.min(H - 1, y));
      if (field[x][y] < len - 2) field[x][y]++;
      input >>= 2;
    }
  }
  field[W >> 1][H >> 1] = len - 1;
  field[x][y] = len;
  const bar = (title: string): string => {
    const pad = W - title.length;
    const left = Math.floor(pad / 2);
    return `+${'-'.repeat(left)}${title}${'-'.repeat(pad - left)}+`;
  };
  const rows: string[] = [bar(`[${TYPE_LABEL[type]} ${bits}]`)];
  for (let j = 0; j < H; j++) {
    let row = '|';
    for (let i = 0; i < W; i++) row += sym[Math.min(field[i][j], len)];
    rows.push(`${row}|`);
  }
  rows.push(bar('[SHA256]'));
  return rows;
}

/** The server's ed25519 host key (fixed, so known_hosts stays valid across reboots). */
export const HOST_BLOB = makeBlob('ed25519', 256, 'lab-host-ed25519');
export const HOST_FP = fingerprint(HOST_BLOB);
export const HOST_RSA_BLOB = makeBlob('rsa', 3072, 'lab-host-rsa');
export const HOST_ECDSA_BLOB = makeBlob('ecdsa', 256, 'lab-host-ecdsa');
/** The three host keys Ubuntu generates at first boot: [file name, type, bits, public blob]. */
export const HOST_KEYS: [string, KeyType, number, string][] = [
  ['ecdsa', 'ecdsa', 256, HOST_ECDSA_BLOB], ['ed25519', 'ed25519', 256, HOST_BLOB], ['rsa', 'rsa', 3072, HOST_RSA_BLOB],
];

/** `|1|salt|hash` entry as ssh writes it (HashKnownHosts yes on Ubuntu); the hash is lab-private. */
export function hashHost(host: string): string {
  const salt = b64(hexBytes(sha256Hex(`salt:${host}`)).slice(0, 20));
  const hash = b64(hexBytes(sha256Hex(`${salt}|${host}`)).slice(0, 20));
  return `|1|${salt}|${hash}`;
}
export function knownHostsMatch(text: string, host: string): boolean {
  return text.split('\n').some((l) => {
    const first = l.trim().split(/\s+/)[0];
    if (!first || first.startsWith('#')) return false;
    if (first.startsWith('|1|')) {
      const [, , salt, hash] = first.split('|');
      return hash === b64(hexBytes(sha256Hex(`${salt}|${host}`)).slice(0, 20));
    }
    return first.split(',').includes(host);
  });
}
