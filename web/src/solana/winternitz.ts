/**
 * TypeScript port of blueshift-gg/winterwallet `winterwallet-core`
 * (Winternitz one-time signatures, SHA-256, N = 22 message bytes + 2 checksum).
 *
 * Must match the Rust crate byte for byte: checked against the upstream golden
 * fixtures in sdk/winterwallet/fixtures by web/e2e/solana-fixtures.ts.
 *
 *   seed    = BIP-39 PBKDF2-HMAC-SHA512(mnemonic, "mnemonic", 2048)
 *   master  = HMAC-SHA512("Winternitz seed", seed)          → (key, chainCode)
 *   path    = wallet' / parent' / child'                     hardened, SLIP-10 style
 *   scalars = child i' for i in 0..N+2 under that node       (key half only)
 *   chain   = SHA-256 applied `iters` times
 *   pubkey  = chain(sk_i, 255)
 *   root    = tagged binary Merkle tree over the N+2 pubkey scalars (0x00 leaf, 0x01 node)
 *
 * SECURITY: a position (wallet, parent, child) must sign at most ONE message.
 */
import { sha256 } from "@noble/hashes/sha256";
import { sha512 } from "@noble/hashes/sha512";
import { hmac } from "@noble/hashes/hmac";
import { mnemonicToSeedSync } from "@scure/bip39";

export const N = 22; // WINTERNITZ_SCALARS in winterwallet-common
export const TOTAL = N + 2;
export const SIG_LEN = TOTAL * 32; // 768

const enc = new TextEncoder();

export interface Position { wallet: number; parent: number; child: number; }

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** `solana_sha256_hasher::hashv` = SHA-256 over the concatenation of parts. */
export const hashv = (parts: Uint8Array[]) => sha256(concat(parts));

function chain(seed: Uint8Array, iters: number): Uint8Array {
  let cur = seed;
  for (let i = 0; i < iters; i++) cur = sha256(cur);
  return cur;
}

function deriveChild(key: Uint8Array, chainCode: Uint8Array, index: number): [Uint8Array, Uint8Array] {
  const idx = new Uint8Array(4);
  new DataView(idx.buffer).setUint32(0, (index | 0x80000000) >>> 0, false);
  const i = hmac(sha512, chainCode, concat([new Uint8Array([0]), key, idx]));
  return [i.slice(0, 32), i.slice(32)];
}

export class WinternitzKeypair {
  private constructor(private readonly key: Uint8Array, private readonly chainCode: Uint8Array) {}

  /** Mnemonic must already be validated (BIP-39 English). */
  static fromMnemonic(mnemonic: string): WinternitzKeypair {
    const seed = mnemonicToSeedSync(mnemonic, "");
    const i = hmac(sha512, enc.encode("Winternitz seed"), seed);
    return new WinternitzKeypair(i.slice(0, 32), i.slice(32));
  }

  /** The N+2 secret scalars at a position. */
  privkey(p: Position): Uint8Array[] {
    let k = this.key, c = this.chainCode;
    for (const idx of [p.wallet, p.parent, p.child]) [k, c] = deriveChild(k, c, idx);
    const out: Uint8Array[] = [];
    for (let i = 0; i < TOTAL; i++) out.push(deriveChild(k, c, i)[0]);
    return out;
  }

  pubkey(p: Position): Uint8Array[] {
    return this.privkey(p).map((s) => chain(s, 255));
  }

  root(p: Position): Uint8Array {
    return merklize(this.pubkey(p));
  }

  /** Sign `hashv(message)` with the key at `p`. Caller enforces one-time use. */
  sign(p: Position, message: Uint8Array[]): Uint8Array {
    const h = hashv(message).slice(0, N);
    const sk = this.privkey(p);
    const sig: Uint8Array[] = [];
    let sum = 0;
    for (let i = 0; i < N; i++) { sig.push(chain(sk[i], h[i])); sum += 255 - h[i]; }
    sig.push(chain(sk[N], (sum >> 8) & 0xff), chain(sk[N + 1], sum & 0xff));
    return concat(sig);
  }
}

/** Mirror of `WinternitzPubkey::merklize` (stack-based, odd nodes self-paired up to the next level). */
export function merklize(leaves: Uint8Array[]): Uint8Array {
  const LEAF = new Uint8Array([0]), NODE = new Uint8Array([1]);
  const stack: Uint8Array[] = [];
  const levels: number[] = [];
  for (const leaf of leaves) {
    let h = hashv([LEAF, leaf]);
    let level = 0;
    while (stack.length > 0 && levels[levels.length - 1] === level) {
      const top = stack.pop()!; levels.pop();
      h = hashv([NODE, top, h]);
      level++;
    }
    stack.push(h); levels.push(level);
  }
  while (stack.length > 1) {
    let top = stack.pop()!;
    let topLevel = levels.pop()!;
    const nextLevel = levels[levels.length - 1];
    while (topLevel < nextLevel) { top = hashv([NODE, top, top]); topLevel++; }
    const next = stack.pop()!; levels.pop();
    stack.push(hashv([NODE, next, top]));
    levels.push(topLevel + 1);
  }
  return stack[0];
}

/** Mirror of `WinternitzSignature::recover_pubkey` + merklize (what the program checks). */
export function recoverRoot(sig: Uint8Array, message: Uint8Array[]): Uint8Array {
  if (sig.length !== SIG_LEN) throw new Error("bad signature length");
  const h = hashv(message).slice(0, N);
  const pk: Uint8Array[] = [];
  let sum = 0;
  for (let i = 0; i < N; i++) { pk.push(chain(sig.slice(i * 32, i * 32 + 32), 255 - h[i])); sum += 255 - h[i]; }
  pk.push(
    chain(sig.slice(N * 32, N * 32 + 32), 255 - ((sum >> 8) & 0xff)),
    chain(sig.slice((N + 1) * 32, (N + 1) * 32 + 32), 255 - (sum & 0xff)),
  );
  return merklize(pk);
}

export const eqBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h: string) => Uint8Array.from((h.replace(/^0x/, "").match(/../g) ?? []).map((x) => parseInt(x, 16)));
