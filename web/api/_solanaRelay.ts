/**
 * Solana fee relayer: pays the network fee for vault (WinterWallet Advance)
 * transactions, so a vault never needs an ordinary ed25519 key.
 *
 * Threat model: anyone can call this endpoint with any transaction. Inner CPIs
 * run by WinterWallet inherit signer privileges from the outer transaction, so
 * if the relayer's key were passed to an Advance, an attacker could drain or
 * reassign the relayer account. The policy below therefore requires:
 *
 *   1. fee payer = relayer, and the relayer is the ONLY required signature
 *   2. top-level programs: ComputeBudget and WinterWallet only
 *   3. every WinterWallet instruction is an Advance (discriminator 1)
 *   4. the relayer's key appears in NO instruction's account list
 *   5. compute-unit price ≤ MAX_PRICE, limit ≤ 1.4M
 *   6. simulation succeeds, and the relayer's balance drops by no more than the fee
 */
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction,
} from "@solana/web3.js";
import bs58 from "bs58";

export const WINTERWALLET_PROGRAM_ID = new PublicKey("winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa");
export const MAX_PRICE_MICROLAMPORTS = 200_000n;
export const MAX_UNITS = 1_400_000;
export const MAX_TX_BYTES = 1232;

export type PolicyResult = { ok: true; price: bigint; units: number } | { ok: false; error: string };

export function checkPolicy(tx: Transaction, relayer: PublicKey): PolicyResult {
  if (!tx.feePayer || !tx.feePayer.equals(relayer)) return { ok: false, error: "fee payer must be the relayer" };
  const msg = tx.compileMessage();
  if (msg.header.numRequiredSignatures !== 1) return { ok: false, error: "only the relayer may sign" };
  if (tx.instructions.length === 0 || tx.instructions.length > 4) return { ok: false, error: "unexpected instruction count" };

  let price = 0n, units = 200_000, advances = 0, budget = 0;
  for (const ix of tx.instructions) {
    if (ix.keys.some((k) => k.pubkey.equals(relayer))) return { ok: false, error: "relayer key may not be passed to instructions" };
    if (ix.programId.equals(ComputeBudgetProgram.programId)) {
      budget++;
      const d = ix.data;
      if (d[0] === 2 && d.length === 5) units = d.readUInt32LE(1);
      else if (d[0] === 3 && d.length === 9) price = d.readBigUInt64LE(1);
      else return { ok: false, error: "unsupported compute budget instruction" };
    } else if (ix.programId.equals(WINTERWALLET_PROGRAM_ID)) {
      if (ix.data[0] !== 1) return { ok: false, error: "only WinterWallet Advance is relayed" };
      advances++;
    } else {
      return { ok: false, error: `program not allowed: ${ix.programId.toBase58()}` };
    }
  }
  if (advances !== 1 || budget > 2) return { ok: false, error: "expected exactly one Advance" };
  if (price > MAX_PRICE_MICROLAMPORTS) return { ok: false, error: "priority fee too high" };
  if (units > MAX_UNITS) return { ok: false, error: "compute limit too high" };
  return { ok: true, price, units };
}

function loadKey(secret: string | undefined): Keypair | null {
  if (!secret) return null;
  try {
    const t = secret.trim();
    return Keypair.fromSecretKey(t.startsWith("[") ? Uint8Array.from(JSON.parse(t)) : bs58.decode(t));
  } catch { return null; }
}

// Best-effort per-instance rate limit. Use a shared store (e.g. Upstash) in production.
const hits = new Map<string, number[]>();
function limited(ip: string, perMinute = 6) {
  const now = Date.now();
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > perMinute;
}

export async function relay(
  method: string, body: any, env: { secret?: string; rpc?: string }, ip = "unknown",
): Promise<{ status: number; json: any }> {
  const key = loadKey(env.secret);
  if (!key) return { status: 500, json: { ok: false, stage: "config", error: "SOLANA_RELAYER_SECRET is not set on the server" } };
  if (method === "GET") return { status: 200, json: { feePayer: key.publicKey.toBase58() } };
  if (method !== "POST") return { status: 405, json: { ok: false, error: "GET or POST only" } };
  if (limited(ip)) return { status: 429, json: { ok: false, stage: "rate", error: "Too many requests. Wait a minute and retry." } };

  let tx: Transaction;
  try {
    const raw = Buffer.from(String(body?.tx ?? ""), "base64");
    if (raw.length === 0 || raw.length > MAX_TX_BYTES) throw new Error();
    tx = Transaction.from(raw);
  } catch { return { status: 400, json: { ok: false, stage: "policy", error: "malformed transaction" } }; }

  const pol = checkPolicy(tx, key.publicKey);
  if (!pol.ok) return { status: 403, json: { ok: false, stage: "policy", error: pol.error } };

  const conn = new Connection(env.rpc || "https://api.mainnet-beta.solana.com", "confirmed");
  tx.partialSign(key);
  if (!tx.verifySignatures()) return { status: 400, json: { ok: false, stage: "policy", error: "unexpected signatures" } };

  const before = await conn.getBalance(key.publicKey, "confirmed");
  const sim = await conn.simulateTransaction(tx, undefined, [key.publicKey]);
  if (sim.value.err) {
    return { status: 422, json: { ok: false, stage: "simulate", error: "Simulation failed; nothing was broadcast.", logs: sim.value.logs?.slice(-12) } };
  }
  const after = sim.value.accounts?.[0]?.lamports;
  const fee = 5000n + (pol.price * BigInt(pol.units)) / 1_000_000n + 1n;
  if (after == null || BigInt(before) - BigInt(after) > fee) {
    return { status: 403, json: { ok: false, stage: "simulate", error: "transaction would cost the relayer more than the fee" } };
  }

  const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  return { status: 200, json: { ok: true, signature } };
}
