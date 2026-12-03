/**
 * QuantumVault on Solana = a Blueshift WinterWallet controlled by the same
 * 24-word recovery phrase as the Base vault (Winternitz derivation, wallet index 0).
 * The same phrase also works in Blueshift's own WinterWallet CLI.
 *
 * One-time-key discipline
 *  - Position k (child k) signs exactly one Advance: the one moving the on-chain root from root(k) to root(k+1).
 *  - Before signing, the position is reserved in localStorage with the digest it will sign.
 *  - A reserved/sent position can only be RE-SUBMITTED with the same signed instruction
 *    (a fresh blockhash is fine: the blockhash isn't part of the Winternitz message).
 *  - The only time a position may sign a different message is when the relayer rejected the
 *    previous one in simulation, before broadcast. Then only the relayer's RPC has seen it.
 */
import { ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  createTransferCheckedInstruction, getAccount, getAssociatedTokenAddressSync, getMint, getTransferHook,
} from "@solana/spl-token";
import { Buffer } from "buffer";
import { WinternitzKeypair, eqBytes, hashv, recoverRoot, toHex } from "./winternitz";
import { deserializeWinterWalletAccount, findWinterWalletPda } from "../../vendor/winterwallet/src/account";
import { AdvancePlan } from "../../vendor/winterwallet/src/plan";
import { createInitializeInstruction, createWithdrawInstruction } from "../../vendor/winterwallet/src/instructions/index";
import {
  DEFAULT_ADVANCE_COMPUTE_UNIT_LIMIT, LEGACY_TRANSACTION_SIZE_LIMIT, WALLET_ACCOUNT_LEN,
  WINTERWALLET_ADVANCE_TAG, WINTERWALLET_INITIALIZE_TAG,
} from "../../vendor/winterwallet/src/constants";
import { PROGRAM_ID, SOLANA, connection } from "./config";
import type { SolHolding } from "./scanner";

export const PRIORITY_MICROLAMPORTS = 20_000;
const MAX_SCAN = 5000;

type EntryStatus = "reserved" | "rejected" | "sent" | "confirmed" | "failed";
interface Entry { digest: string; status: EntryStatus; ix?: { keys: { p: string; s: boolean; w: boolean }[]; data: string }; txSig?: string; }
interface LedgerData { walletIndex: number; confirmed: Record<string, number>; entries: Record<string, Entry>; }

class Ledger {
  constructor(private readonly key: string) {}
  read(): LedgerData {
    try { const v = JSON.parse(localStorage.getItem(this.key) || ""); if (v && v.entries) return v; } catch { /* fresh */ }
    return { walletIndex: 0, confirmed: {}, entries: {} };
  }
  write(v: LedgerData) {
    // keep the 40 most recent entries
    const keys = Object.keys(v.entries);
    if (keys.length > 40) for (const k of keys.slice(0, keys.length - 40)) delete v.entries[k];
    localStorage.setItem(this.key, JSON.stringify(v));
  }
  update(fn: (v: LedgerData) => void) { const v = this.read(); fn(v); this.write(v); }
}

export interface SolVaultState {
  initialized: boolean;
  lamports: number;
  rentExempt: number;
  child?: number; // position whose key controls the wallet now
  pending?: Entry & { key: string };
}

export class PendingError extends Error {}

const serIx = (ix: TransactionInstruction) => ({
  keys: ix.keys.map((k) => ({ p: k.pubkey.toBase58(), s: k.isSigner, w: k.isWritable })),
  data: Buffer.from(ix.data).toString("base64"),
});
const deIx = (e: NonNullable<Entry["ix"]>) => new TransactionInstruction({
  programId: PROGRAM_ID,
  keys: e.keys.map((k) => ({ pubkey: new PublicKey(k.p), isSigner: k.s, isWritable: k.w })),
  data: Buffer.from(e.data, "base64"),
});

let relayerPk: PublicKey | null = null;
async function relayerFeePayer(): Promise<PublicKey> {
  if (relayerPk) return relayerPk;
  const r = await fetch(SOLANA.relayer).then((x) => x.json()).catch(() => null);
  if (!r?.feePayer) throw new Error("The Solana fee relayer isn't reachable. Check SOLANA_RELAYER_SECRET on the server.");
  return (relayerPk = new PublicKey(r.feePayer));
}

export class SolVault {
  private roots = new Map<number, Uint8Array>();
  readonly id: Uint8Array;
  readonly pda: PublicKey;
  readonly walletIndex: number;

  private constructor(private readonly kp: WinternitzKeypair, private readonly ledger: Ledger) {
    this.walletIndex = ledger.read().walletIndex;
    this.id = this.rootAt(0);
    this.pda = findWinterWalletPda(this.id)[0];
  }

  /** For tests: an in-memory vault (no browser storage). */
  static forTest(phrase: string, store: Map<string, string>): SolVault {
    (globalThis as any).localStorage ??= { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    const kp = WinternitzKeypair.fromMnemonic(phrase);
    return new SolVault(kp, new Ledger(`qv:sol:test:${Math.random()}`));
  }

  /** PBKDF2 (BIP-39 seed) takes ~100–300 ms in a browser. */
  static async open(phrase: string): Promise<SolVault> {
    await new Promise((r) => setTimeout(r, 20));
    const kp = WinternitzKeypair.fromMnemonic(phrase);
    const fp = toHex(kp.root({ wallet: 0, parent: 0, child: 0 })).slice(0, 16);
    return new SolVault(kp, new Ledger(`qv:sol:ledger:${fp}`));
  }

  private pos(child: number) { return { wallet: this.walletIndex, parent: 0, child }; }

  rootAt(child: number): Uint8Array {
    let r = this.roots.get(child);
    if (!r) { r = this.kp.root(this.pos(child)); this.roots.set(child, r); }
    return r;
  }

  get address() { return this.pda.toBase58(); }

  async state(onScan?: (n: number) => void): Promise<SolVaultState> {
    const c = connection();
    const [info, rentExempt] = await Promise.all([
      c.getAccountInfo(this.pda), c.getMinimumBalanceForRentExemption(WALLET_ACCOUNT_LEN),
    ]);
    if (!info || !info.owner.equals(PROGRAM_ID) || info.data.length !== WALLET_ACCOUNT_LEN) {
      return { initialized: false, lamports: info?.lamports ?? 0, rentExempt };
    }
    const acc = deserializeWinterWalletAccount(info.data);
    if (!eqBytes(acc.id, this.id)) throw new Error("This vault account belongs to a different key. Check your recovery phrase.");
    const child = await this.findChild(acc.root, onScan);
    const l = this.ledger.read();
    const key = `${this.walletIndex}:${child}`;
    const e = l.entries[key];
    const pending = e && e.status !== "confirmed" && e.status !== "rejected" ? { ...e, key } : undefined;
    return { initialized: true, lamports: info.lamports, rentExempt, child, pending };
  }

  private async findChild(root: Uint8Array, onScan?: (n: number) => void): Promise<number> {
    const hint = this.ledger.read().confirmed[this.walletIndex] ?? 1;
    for (let c = hint; c < hint + 8; c++) if (eqBytes(this.rootAt(c), root)) return c;
    for (let c = 1; c < MAX_SCAN; c++) {
      if (c % 25 === 0) { onScan?.(c); await new Promise((r) => setTimeout(r, 0)); }
      if (eqBytes(this.rootAt(c), root)) {
        this.ledger.update((v) => { v.confirmed[this.walletIndex] = c; });
        return c;
      }
    }
    throw new Error("Couldn't match the vault's current key to this recovery phrase.");
  }

  /**
   * Initialize instruction. Position 0 always signs the same fixed message (the
   * Initialize tag), so recreating this instruction never weakens the key.
   */
  initializeIx(payer: PublicKey): TransactionInstruction {
    const msg = [WINTERWALLET_INITIALIZE_TAG];
    const sig = this.kp.sign(this.pos(0), msg);
    if (!eqBytes(recoverRoot(sig, msg), this.id)) throw new Error("Initialize signature self-check failed.");
    return createInitializeInstruction(payer, this.pda, sig, this.rootAt(1));
  }

  /** After Initialize lands: was it ours (expected next root) or front-run? */
  async verifyInitialized(): Promise<"ok" | "hijacked" | "missing"> {
    const info = await connection().getAccountInfo(this.pda);
    if (!info || !info.owner.equals(PROGRAM_ID)) return "missing";
    const acc = deserializeWinterWalletAccount(info.data);
    if (!eqBytes(acc.id, this.id)) return "hijacked";
    if (eqBytes(acc.root, this.rootAt(1))) return "ok";
    try { await this.state(); return "ok"; } catch { return "hijacked"; }
  }

  /** Abandon a hijacked vault id and move to the next wallet index. */
  bumpWalletIndex() { this.ledger.update((v) => { v.walletIndex += 1; }); }

  /** Pure: the plan and the exact message position `k` will sign. */
  planAdvance(k: number, inner: TransactionInstruction[]) {
    const plan = new AdvancePlan({ walletPda: this.pda, newRoot: this.rootAt(k + 1), innerInstructions: inner });
    const message = [WINTERWALLET_ADVANCE_TAG, this.id, this.rootAt(k), this.rootAt(k + 1), ...plan.accountAddresses, plan.payload];
    return { plan, message, digest: toHex(hashv(message)) };
  }

  /** Signs with position `k`. Callers MUST have reserved `k` in the ledger first. */
  signPlanned(k: number, planned: ReturnType<SolVault["planAdvance"]>): TransactionInstruction {
    const sig = this.kp.sign(this.pos(k), planned.message);
    if (!eqBytes(recoverRoot(sig, planned.message), this.rootAt(k))) throw new Error("Local signature self-check failed.");
    return planned.plan.createInstruction(sig);
  }

  /** Sign and submit an Advance carrying `inner` instructions. */
  async advance(inner: TransactionInstruction[], say: (m: string) => void): Promise<string> {
    const st = await this.state();
    if (!st.initialized || st.child === undefined) throw new Error("Activate the vault first, from Move funds.");
    if (st.pending) throw new PendingError("A previous transaction from this vault hasn't confirmed. Retry it before sending anything new.");
    const k = st.child;
    const key = `${this.walletIndex}:${k}`;

    const planned = this.planAdvance(k, inner);

    // 1) durable reservation BEFORE signing
    this.ledger.update((v) => { v.entries[key] = { digest: planned.digest, status: "reserved" }; });

    say("Signing with a one-time quantum-safe key");
    const ix = this.signPlanned(k, planned);
    this.ledger.update((v) => { v.entries[key].ix = serIx(ix); });
    return this.submit(key, ix, say);
  }

  /** Re-send the exact signed instruction for the current position. */
  async retry(say: (m: string) => void): Promise<string> {
    const st = await this.state();
    if (!st.pending?.ix) throw new Error("Nothing to retry.");
    return this.submit(st.pending.key, deIx(st.pending.ix), say);
  }

  private async submit(key: string, ix: TransactionInstruction, say: (m: string) => void): Promise<string> {
    const c = connection();
    const feePayer = await relayerFeePayer();
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
    const raw = relayTx(ix, feePayer, blockhash, lastValidBlockHeight)
      .serialize({ requireAllSignatures: false, verifySignatures: false });
    if (raw.length > LEGACY_TRANSACTION_SIZE_LIMIT) throw new Error("This transaction is too large for Solana. Send fewer assets at once.");

    say("Checking and submitting through the fee relayer");
    let res: any;
    try {
      res = await fetch(SOLANA.relayer, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ tx: Buffer.from(raw).toString("base64") }),
      }).then((r) => r.json());
    } catch {
      throw new Error("Couldn't reach the fee relayer. Retry will resend the same signed transaction.");
    }
    if (!res?.ok) {
      if (res?.stage === "policy" || res?.stage === "simulate") {
        // Rejected before broadcast: this position may sign a different message next time.
        this.ledger.update((v) => { if (v.entries[key]) v.entries[key].status = "rejected"; });
      }
      throw new Error(res?.error || "The relayer rejected the transaction.");
    }
    this.ledger.update((v) => { v.entries[key].status = "sent"; v.entries[key].txSig = res.signature; });

    say("Waiting for confirmation");
    for (let i = 0; i < 45; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const { value } = await c.getSignatureStatuses([res.signature]);
      const s = value[0];
      if (s?.err) {
        this.ledger.update((v) => { v.entries[key].status = "failed"; });
        throw new Error("The transaction landed but failed. Retry resends the same signed transaction.");
      }
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") {
        const child = Number(key.split(":")[1]) + 1;
        this.ledger.update((v) => { v.entries[key].status = "confirmed"; v.confirmed[this.walletIndex] = child; });
        return res.signature as string;
      }
    }
    return res.signature as string;
  }
}

/** The exact transaction shape sent to the relayer. */
export function relayTx(ix: TransactionInstruction, feePayer: PublicKey, blockhash: string, lastValidBlockHeight: number) {
  return new Transaction({ feePayer, blockhash, lastValidBlockHeight }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: DEFAULT_ADVANCE_COMPUTE_UNIT_LIMIT }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS }),
    ix,
  );
}

/* ---------------------------------------------------------------- inner instructions */

export async function solWithdraw(v: SolVault, st: SolVaultState, to: PublicKey, lamports: bigint) {
  if (BigInt(st.lamports) - lamports < BigInt(st.rentExempt)) {
    throw new Error("The vault must keep a small SOL reserve to stay open. Lower the amount.");
  }
  return [createWithdrawInstruction(v.pda, to, lamports)];
}

/** Checked up front so a signed transfer can't fail later and strand a one-time key. */
export async function splTransfer(v: SolVault, h: SolHolding, recipient: PublicKey, amount: bigint) {
  if (h.mint === "native" || !h.tokenAccount || !h.tokenProgram) throw new Error("Not a token.");
  if (h.frozen) throw new Error(`The vault's ${h.symbol} account is frozen by the token issuer.`);
  if (amount > h.raw) throw new Error("That's more than the vault holds.");
  const c = connection();
  const programId = new PublicKey(h.tokenProgram);
  const mint = new PublicKey(h.mint);
  const mintInfo = await getMint(c, mint, "confirmed", programId);
  if (getTransferHook(mintInfo)?.programId && !getTransferHook(mintInfo)!.programId.equals(PublicKey.default)) {
    throw new Error(`${h.symbol} uses a transfer hook, which QuantumVault doesn't support yet.`);
  }
  const dest = getAssociatedTokenAddressSync(mint, recipient, true, programId);
  let destAcc;
  try { destAcc = await getAccount(c, dest, "confirmed", programId); }
  catch { throw new Error(`The recipient has no ${h.symbol} account yet. They can create one by receiving ${h.symbol} once from any wallet.`); }
  if (destAcc.isFrozen) throw new Error(`The recipient's ${h.symbol} account is frozen.`);
  return [createTransferCheckedInstruction(new PublicKey(h.tokenAccount), mint, dest, v.pda, amount, h.decimals, [], programId)];
}
