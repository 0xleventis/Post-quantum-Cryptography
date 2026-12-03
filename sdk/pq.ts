/**
 * QuantumVault SDK — post-quantum (hash-based) signing for QuantumAccount.
 *
 * Mirrors contracts/WOTS.sol exactly:
 *   tweakable hash  H(pubSeed || adrs || data)   with Keccak-256
 *   WOTS+ w=16, 67 chains, leaves under a Merkle tree of height h (XMSS-style)
 *
 * SAFETY RULE (one-time signatures): never sign two different messages with
 * the same leaf. The LeafLedger below reserves a leaf durably BEFORE any
 * signature is produced, and never hands the same leaf out twice.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { createKeccak } from "hash-wasm";
import { AbiCoder, getBytes, hexlify, concat, zeroPadValue, toBeHex } from "ethers";

export const LEN1 = 64;
export const LEN = 67;
export const W_MAX = 15;
const T_CHAIN = 0n, T_LEAF = 1n, T_TREE = 2n, T_MSG = 3n;

const u256 = (v: bigint) => {
  const out = new Uint8Array(32);
  let x = v;
  for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
};
export const adrs = (typ: bigint, a: bigint, b: bigint, c: bigint) =>
  (typ << 128n) | (a << 64n) | (b << 32n) | c;

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** Pluggable Keccak for the hot loop. Call enableFastHasher() once (WASM, ~14x faster). */
let hot: (b: Uint8Array) => Uint8Array = keccak_256;
export async function enableFastHasher() {
  const k = await createKeccak(256);
  hot = (b) => { k.init(); k.update(b); return k.digest("binary") as Uint8Array; };
}
export function disableFastHasher() { hot = keccak_256; }

/**
 * Hot loop: reusable 96-byte buffer, adrs written as raw bytes (no BigInt).
 * Byte layout of adrs (type 0): [16..23] leaf, [24..27] chain, [28..31] step.
 */
function makeChainer(pubSeed: Uint8Array) {
  const buf = new Uint8Array(96);
  buf.set(pubSeed, 0);
  const dv = new DataView(buf.buffer);
  return (leaf: number, chain: number, start: number, steps: number, x: Uint8Array) => {
    dv.setUint32(48, Math.floor(leaf / 2 ** 32)); // leaf high (always 0 for height <= 20)
    dv.setUint32(52, leaf >>> 0);
    dv.setUint32(56, chain >>> 0);
    let v = x;
    for (let s = start; s < start + steps; s++) {
      dv.setUint32(60, s >>> 0);
      buf.set(v, 64);
      v = hot(buf);
    }
    return v;
  };
}

export function digits(m: Uint8Array): number[] {
  const d: number[] = [];
  let csum = 0;
  for (let i = 0; i < LEN1; i++) {
    const byte = m[i >> 1];
    const v = (i & 1) === 0 ? byte >> 4 : byte & 0x0f;
    d.push(v);
    csum += W_MAX - v;
  }
  d.push((csum >> 8) & 0x0f, (csum >> 4) & 0x0f, csum & 0x0f);
  return d;
}

export interface PQPublicKey { root: string; pubSeed: string; height: number; }

const tagBytes = (t: string) => new TextEncoder().encode(t);
/** Public seed of key epoch `epoch` (stored on-chain), used to locate the epoch after a restore. */
export function pubSeedFor(masterSeed: Uint8Array, epoch: number): Uint8Array {
  return keccak_256(cat(tagBytes("QV1/pub"), masterSeed, u256(BigInt(epoch))));
}

/**
 * One key "epoch" = one Merkle tree. Rotation moves to epoch + 1, derived from
 * the same master seed, so a single backed-up seed recovers every epoch.
 */
export class PQKeyTree {
  readonly height: number;
  readonly epoch: number;
  readonly pubSeed: Uint8Array;
  private readonly skSeed: Uint8Array;
  private readonly chain: ReturnType<typeof makeChainer>;
  private levels: Uint8Array[][] = []; // levels[0] = leaves

  constructor(masterSeed: Uint8Array, epoch: number, height: number, cachedLevels?: string[][]) {
    if (masterSeed.length !== 32) throw new Error("master seed must be 32 bytes");
    if (height < 2 || height > 20) throw new Error("height out of range");
    this.height = height;
    this.epoch = epoch;
    this.skSeed = keccak_256(cat(tagBytes("QV1/sk"), masterSeed, u256(BigInt(epoch))));
    this.pubSeed = pubSeedFor(masterSeed, epoch);
    this.chain = makeChainer(this.pubSeed);
    if (cachedLevels && cachedLevels.length === height + 1 && cachedLevels[0].length === 1 << height) {
      // Public Merkle nodes only (no secrets). Signatures are self-verified before use.
      this.levels = cachedLevels.map((lvl) => lvl.map((h) => getBytes(h)));
    } else {
      this.build();
    }
  }

  /** Public Merkle nodes, safe to cache in plain storage. */
  exportLevels(): string[][] {
    return this.levels.map((lvl) => lvl.map((n) => hexlify(n)));
  }

  private sk(leaf: number, chain: number) {
    return keccak_256(cat(this.skSeed, u256(BigInt(leaf)), u256(BigInt(chain))));
  }

  private leafPk(leaf: number): Uint8Array {
    const pk: Uint8Array[] = [];
    for (let i = 0; i < LEN; i++) pk.push(this.chain(leaf, i, 0, W_MAX, this.sk(leaf, i)));
    return keccak_256(cat(this.pubSeed, u256(adrs(T_LEAF, BigInt(leaf), 0n, 0n)), ...pk));
  }

  private node(h: number, idx: number, l: Uint8Array, r: Uint8Array) {
    return keccak_256(cat(this.pubSeed, u256(adrs(T_TREE, BigInt(h), BigInt(idx), 0n)), l, r));
  }

  private build() {
    const n = 1 << this.height;
    const leaves: Uint8Array[] = [];
    for (let i = 0; i < n; i++) leaves.push(this.leafPk(i));
    this.levels = [leaves];
    for (let h = 1; h <= this.height; h++) {
      const prev = this.levels[h - 1];
      const cur: Uint8Array[] = [];
      for (let j = 0; j < prev.length / 2; j++) cur.push(this.node(h, j, prev[2 * j], prev[2 * j + 1]));
      this.levels.push(cur);
    }
  }

  get root() { return this.levels[this.height][0]; }
  get leafCount() { return 1 << this.height; }

  publicKey(): PQPublicKey {
    return { root: hexlify(this.root), pubSeed: hexlify(this.pubSeed), height: this.height };
  }

  authPath(leaf: number): string[] {
    const path: string[] = [];
    let idx = leaf;
    for (let h = 0; h < this.height; h++) {
      path.push(hexlify(this.levels[h][idx ^ 1]));
      idx >>= 1;
    }
    return path;
  }

  /** Raw WOTS signature over a 32-byte digest. Caller MUST have reserved `leaf`. */
  wotsSign(leaf: number, m: Uint8Array): string[] {
    const d = digits(m);
    return d.map((di, i) => hexlify(this.chain(leaf, i, 0, di, this.sk(leaf, i))));
  }
}

/** Recompute the WOTS leaf from a signature (mirror of WOTS.leafFromSig). */
export function leafFromSig(pubSeed: Uint8Array, leaf: number, m: Uint8Array, sig: string[]): Uint8Array {
  const chain = makeChainer(pubSeed);
  const d = digits(m);
  const pk = sig.map((x, i) => chain(leaf, i, d[i], W_MAX - d[i], getBytes(x)));
  return keccak_256(cat(pubSeed, u256(adrs(T_LEAF, BigInt(leaf), 0n, 0n)), ...pk));
}

/** Mirror of WOTS.rootFromPath. */
export function rootFromPath(pubSeed: Uint8Array, leafHash: Uint8Array, leaf: number, path: string[]): string {
  let node = leafHash;
  let idx = leaf;
  for (let h = 0; h < path.length; h++) {
    const parent = idx >> 1;
    const ad = u256(adrs(T_TREE, BigInt(h + 1), BigInt(parent), 0n));
    const sib = getBytes(path[h]);
    node = (idx & 1) === 0 ? keccak_256(cat(pubSeed, ad, node, sib)) : keccak_256(cat(pubSeed, ad, sib, node));
    idx = parent;
  }
  return hexlify(node);
}

/** Same digest as QuantumAccount.digest(). */
export function opDigest(
  key: PQPublicKey, userOpHash: string, leaf: number,
  rotation?: PQPublicKey,
): Uint8Array {
  const enc = AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "uint256", "bytes32", "bytes32", "bytes32", "bytes32", "uint8"],
    [
      key.pubSeed, adrs(T_MSG, BigInt(leaf), 0n, 0n), key.root, userOpHash,
      rotation?.root ?? zeroPadValue("0x", 32), rotation?.pubSeed ?? zeroPadValue("0x", 32), rotation?.height ?? 0,
    ],
  );
  return keccak_256(getBytes(enc));
}

export function encodeSignature(
  leaf: number, wots: string[], authPath: string[], rotation?: PQPublicKey,
): string {
  return AbiCoder.defaultAbiCoder().encode(
    ["tuple(uint32,bytes32[67],bytes32[],bytes32,bytes32,uint8)"],
    [[leaf, wots, authPath,
      rotation?.root ?? zeroPadValue("0x", 32), rotation?.pubSeed ?? zeroPadValue("0x", 32), rotation?.height ?? 0]],
  );
}

/** Durable record of which leaves have been handed out. Back it with real storage. */
export interface LeafLedger {
  /** Highest leaf ever reserved for this epoch, or -1. Must be durable. */
  getHighWater(epoch: number): Promise<number>;
  setHighWater(epoch: number, leaf: number): Promise<void>;
  getEpoch(): Promise<number>;
  setEpoch(epoch: number): Promise<void>;
  /**
   * True when this ledger has no history but the key may have signed elsewhere
   * (restored phrase, cleared storage). The signer then skips ahead RESTORE_SKIP
   * leaves so it can never re-sign a leaf whose signature might still be pending.
   */
  isFresh?(): Promise<boolean>;
}

export class MemoryLedger implements LeafLedger {
  private hw = new Map<number, number>();
  private ep = 0;
  async getHighWater(e: number) { return this.hw.get(e) ?? -1; }
  async setHighWater(e: number, l: number) { this.hw.set(e, l); }
  async getEpoch() { return this.ep; }
  async setEpoch(e: number) { this.ep = e; }
}

/**
 * High-level signer. Reserves a leaf (ledger write) before signing, rotates to
 * the next epoch automatically when ROTATE_MARGIN leaves remain.
 */
export class QuantumSigner {
  static ROTATE_MARGIN = 2;
  static RESTORE_SKIP = 32;
  static MAX_EPOCH_SCAN = 100_000;
  private trees = new Map<number, PQKeyTree>();

  constructor(
    private readonly masterSeed: Uint8Array,
    private readonly ledger: LeafLedger,
    readonly height = 10,
    private readonly cache?: { load(epoch: number): string[][] | undefined; save(epoch: number, levels: string[][]): void },
  ) {}

  tree(epoch: number) {
    let t = this.trees.get(epoch);
    if (!t) {
      const cached = this.cache?.load(epoch);
      t = new PQKeyTree(this.masterSeed, epoch, this.height, cached);
      if (!cached) this.cache?.save(epoch, t.exportLevels());
      this.trees.set(epoch, t);
    }
    return t;
  }

  async currentKey(): Promise<PQPublicKey> {
    return this.tree(await this.ledger.getEpoch()).publicKey();
  }

  /**
   * Sign a userOpHash against the account's on-chain key state
   * (QuantumAccount.pqKey(): root + nextLeaf). Returns the encoded userOp.signature.
   */
  async signUserOpHash(
    userOpHash: string,
    onChain: { root: string; nextLeaf: number; pubSeed?: string },
    forceRotate = false,
  ): Promise<{ signature: string; leaf: number; epoch: number; rotatedTo?: PQPublicKey }> {
    let epoch = await this.ledger.getEpoch();
    const onRoot = onChain.root.toLowerCase();
    if (hexlify(this.tree(epoch).root) !== onRoot) {
      // Find the epoch whose public seed is on-chain (cheap: one hash per epoch), then confirm its root.
      let found = -1;
      if (onChain.pubSeed) {
        const want = onChain.pubSeed.toLowerCase();
        for (let e = 0; e < QuantumSigner.MAX_EPOCH_SCAN; e++) {
          if (hexlify(pubSeedFor(this.masterSeed, e)) === want) { found = e; break; }
        }
      } else if (hexlify(this.tree(epoch + 1).root) === onRoot) {
        found = epoch + 1;
      }
      if (found < 0 || hexlify(this.tree(found).root) !== onRoot) {
        throw new Error("on-chain key does not match this seed (wrong seed or ledger out of sync)");
      }
      epoch = found;
      await this.ledger.setEpoch(epoch);
    }
    const t = this.tree(epoch);
    let leaf = Math.max(onChain.nextLeaf, (await this.ledger.getHighWater(epoch)) + 1);
    if (await this.ledger.isFresh?.()) {
      // No local history: a signature from another device/session could still be pending
      // for the next few leaves. Skipping is free (the contract allows gaps).
      leaf = Math.max(leaf, Math.min(onChain.nextLeaf + QuantumSigner.RESTORE_SKIP, t.leafCount - 1));
    }
    if (leaf >= t.leafCount) throw new Error("key tree exhausted");

    // 1) durably reserve BEFORE signing — a leaf is never handed out twice
    await this.ledger.setHighWater(epoch, leaf);

    const mustRotate = forceRotate || leaf >= t.leafCount - QuantumSigner.ROTATE_MARGIN;
    const rotation = mustRotate ? this.tree(epoch + 1).publicKey() : undefined;

    const key = t.publicKey();
    const m = opDigest(key, userOpHash, leaf, rotation);
    const wots = t.wotsSign(leaf, m);
    const path = t.authPath(leaf);
    // Self-check: never broadcast a signature the contract would reject.
    if (rootFromPath(t.pubSeed, leafFromSig(t.pubSeed, leaf, m, wots), leaf, path) !== hexlify(t.root)) {
      throw new Error("local signature self-check failed (corrupt key cache?)");
    }
    const signature = encodeSignature(leaf, wots, path, rotation);
    return { signature, leaf, epoch, rotatedTo: rotation };
  }

  /**
   * Correctly-shaped dummy signature for bundler gas estimation. Consumes no leaf.
   * Use the account's current nextLeaf so validation runs the full verification path.
   */
  static dummySignature(height: number, leaf = 0): string {
    const z = zeroPadValue("0x01", 32);
    const rotating = leaf >= (1 << height) - QuantumSigner.ROTATE_MARGIN;
    const rot = rotating ? { root: z, pubSeed: z, height } : undefined;
    return encodeSignature(leaf, Array(LEN).fill(z), Array(height).fill(z), rot);
  }

  /** Cached public tree levels for an epoch (to persist and pass back via `cache`). */
  exportTree(epoch: number) { return this.tree(epoch).exportLevels(); }
}

export const toHex32 = (v: bigint) => zeroPadValue(toBeHex(v), 32);
export { concat };
