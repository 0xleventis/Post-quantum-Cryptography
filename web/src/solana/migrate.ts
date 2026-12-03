/**
 * Move SOL and SPL tokens from an ordinary Solana wallet (Phantom, Solflare,
 * Backpack…) into the vault.
 *
 * Activation is atomic: Initialize + the SOL deposit go in ONE transaction paid
 * by the old wallet. WinterWallet's Initialize signature covers only a fixed tag,
 * not the next key, so someone who copies it from a pending transaction could try
 * to initialize the vault first with their own key. If that happens, our
 * transaction fails as a whole and no funds move. Tokens are only sent after the
 * vault is confirmed to be ours.
 */
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { LEGACY_TRANSACTION_SIZE_LIMIT } from "../../vendor/winterwallet/src/constants";
import { connection } from "./config";
import type { SolHolding } from "./scanner";
import type { SolVault } from "./vault";

interface SolProvider {
  publicKey?: PublicKey | null;
  connect(): Promise<{ publicKey: PublicKey } | void>;
  signTransaction(tx: Transaction): Promise<Transaction>;
  signAllTransactions?(txs: Transaction[]): Promise<Transaction[]>;
}

declare global { interface Window { phantom?: { solana?: SolProvider }; solflare?: SolProvider; backpack?: SolProvider; solana?: SolProvider; } }

export function provider(): SolProvider {
  const p = window.phantom?.solana ?? window.solflare ?? window.backpack ?? window.solana;
  if (!p) throw new Error("No Solana wallet found. Install or open Phantom, Solflare or Backpack, then try again.");
  return p;
}

export async function connectSolWallet(): Promise<PublicKey> {
  const p = provider();
  const r = await p.connect();
  const pk = (r && "publicKey" in r ? r.publicKey : null) ?? p.publicKey;
  if (!pk) throw new Error("The wallet didn't share an address.");
  return new PublicKey(pk.toString());
}

export interface SolMoveItem { holding: SolHolding; amount: bigint; }

/** SOL to leave behind: fees, a new vault account (if needed) and token account rent. */
export async function solReserve(needsInit: boolean, tokenCount: number): Promise<bigint> {
  const c = connection();
  const [walletRent, ataRent] = await Promise.all([
    c.getMinimumBalanceForRentExemption(65), c.getMinimumBalanceForRentExemption(165),
  ]);
  return BigInt((needsInit ? walletRent : 0) + ataRent * tokenCount + 1_000_000); // +0.001 SOL for fees
}

async function sendAll(from: PublicKey, groups: TransactionInstruction[][], say: (m: string) => void): Promise<string[]> {
  const c = connection();
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
  const txs = groups.map((ixs) => {
    const tx = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight }).add(...ixs);
    const size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    if (size > LEGACY_TRANSACTION_SIZE_LIMIT) throw new Error("A transfer batch is too large. Move fewer tokens at once.");
    return tx;
  });
  const p = provider();
  say(txs.length > 1 ? `Approve ${txs.length} transactions in your wallet` : "Approve the transaction in your wallet");
  const signed = p.signAllTransactions && txs.length > 1 ? await p.signAllTransactions(txs) : [await p.signTransaction(txs[0]), ...await Promise.all(txs.slice(1).map((t) => p.signTransaction(t)))];
  const sigs: string[] = [];
  for (let i = 0; i < signed.length; i++) {
    say(signed.length > 1 ? `Sending ${i + 1} of ${signed.length}` : "Sending");
    const sig = await c.sendRawTransaction(signed[i].serialize(), { skipPreflight: false });
    const res = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    if (res.value.err) throw new Error(`Transaction ${i + 1} failed on-chain. Nothing after it was sent.`);
    sigs.push(sig);
  }
  return sigs;
}

/** Packs instruction groups into as few transactions as fit under the size limit. */
function pack(from: PublicKey, groups: TransactionInstruction[][]): TransactionInstruction[][] {
  const out: TransactionInstruction[][] = [];
  let cur: TransactionInstruction[] = [];
  const fits = (ixs: TransactionInstruction[]) => {
    const tx = new Transaction({ feePayer: from, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 }).add(...ixs);
    // ~130 bytes of headroom: wallets like Phantom may add their own priority-fee instructions.
    return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= LEGACY_TRANSACTION_SIZE_LIMIT - 130;
  };
  for (const g of groups) {
    if (cur.length && fits([...cur, ...g])) cur.push(...g);
    else { if (cur.length) out.push(cur); cur = [...g]; }
  }
  if (cur.length) out.push(cur);
  return out;
}

export async function moveToSolVault(
  vault: SolVault, from: PublicKey, items: SolMoveItem[], say: (m: string) => void,
): Promise<{ signatures: string[]; activated: boolean }> {
  const sol = items.find((i) => i.holding.mint === "native" && i.amount > 0n);
  const tokens = items.filter((i) => i.holding.mint !== "native" && i.amount > 0n);
  if (!sol && tokens.length === 0) throw new Error("Pick at least one asset with an amount above zero.");
  const signatures: string[] = [];

  const st = await vault.state();
  let activated = false;
  if (!st.initialized) {
    // Atomic activation: Initialize + SOL deposit, paid by the old wallet.
    say("Activating your Solana vault");
    const ixs: TransactionInstruction[] = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
      vault.initializeIx(from),
    ];
    if (sol) ixs.push(SystemProgram.transfer({ fromPubkey: from, toPubkey: vault.pda, lamports: sol.amount }));
    signatures.push(...await sendAll(from, [ixs], say));
    const check = await vault.verifyInitialized();
    if (check !== "ok") {
      vault.bumpWalletIndex();
      throw new Error("Someone initialized this vault address before you. No funds were moved. A fresh vault address has been prepared; open the Vault tab and try again.");
    }
    activated = true;
  }

  const groups: TransactionInstruction[][] = [];
  if (sol && !activated) groups.push([SystemProgram.transfer({ fromPubkey: from, toPubkey: vault.pda, lamports: sol.amount })]);
  for (const t of tokens) {
    const h = t.holding;
    const programId = new PublicKey(h.tokenProgram!);
    const mint = new PublicKey(h.mint);
    const dest = getAssociatedTokenAddressSync(mint, vault.pda, true, programId);
    groups.push([
      createAssociatedTokenAccountIdempotentInstruction(from, dest, vault.pda, mint, programId),
      createTransferCheckedInstruction(new PublicKey(h.tokenAccount!), mint, dest, from, t.amount, h.decimals, [], programId),
    ]);
  }
  if (groups.length) signatures.push(...await sendAll(from, pack(from, groups), say));
  return { signatures, activated };
}

export const packForTest = pack;
