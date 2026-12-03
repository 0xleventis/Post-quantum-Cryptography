import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PROGRAM_ID, connection, symbolFor } from "./config";

export type SolExposure = "exposed" | "quantum-safe" | "program";

export interface SolHolding {
  symbol: string;
  mint: string | "native";
  raw: bigint;
  decimals: number;
  display: string;
  tokenAccount?: string;
  tokenProgram?: string;
  frozen?: boolean;
}

export interface SolScan { address: string; exposure: SolExposure; owner: string | null; holdings: SolHolding[]; }

const trim = (s: string) => {
  const [i, f = ""] = s.split(".");
  const ft = f.slice(0, 6).replace(/0+$/, "");
  return ft ? `${i}.${ft}` : i;
};

export function fmtUnits(raw: bigint, decimals: number) {
  const neg = raw < 0n; let v = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const s = `${v / base}${decimals ? "." + (v % base).toString().padStart(decimals, "0") : ""}`;
  return (neg ? "-" : "") + trim(s);
}

export function parseUnits(input: string, decimals: number): bigint {
  const t = input.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") throw new Error("Enter an amount, like 0.5.");
  const [i, f = ""] = t.split(".");
  if (f.length > decimals) throw new Error(`This asset has at most ${decimals} decimal places.`);
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

export async function readSolHoldings(owner: PublicKey): Promise<SolHolding[]> {
  const c = connection();
  const [lamports, classic, t22] = await Promise.all([
    c.getBalance(owner),
    c.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }),
    c.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM_ID }).catch(() => ({ value: [] as any[] })),
  ]);
  const out: SolHolding[] = [];
  if (lamports > 0) out.push({ symbol: "SOL", mint: "native", raw: BigInt(lamports), decimals: 9, display: trim(String(lamports / LAMPORTS_PER_SOL)) });
  for (const { pubkey, account } of [...classic.value, ...t22.value]) {
    const info = (account.data as any).parsed?.info;
    if (!info) continue;
    const raw = BigInt(info.tokenAmount.amount);
    if (raw === 0n) continue;
    out.push({
      symbol: symbolFor(info.mint),
      mint: info.mint,
      raw,
      decimals: info.tokenAmount.decimals,
      display: fmtUnits(raw, info.tokenAmount.decimals),
      tokenAccount: pubkey.toBase58(),
      tokenProgram: account.owner.toBase58(),
      frozen: info.state === "frozen",
    });
  }
  return out;
}

export async function scanSolana(input: string): Promise<SolScan> {
  let pk: PublicKey;
  try { pk = new PublicKey(input.trim()); } catch { throw new Error("That isn't a valid Solana address."); }
  const info = await connection().getAccountInfo(pk);
  const owner = info?.owner.toBase58() ?? null;
  let exposure: SolExposure;
  if (info && info.owner.equals(PROGRAM_ID)) exposure = "quantum-safe";
  else if (PublicKey.isOnCurve(pk.toBytes())) exposure = "exposed";
  else exposure = "program";
  return { address: pk.toBase58(), exposure, owner, holdings: await readSolHoldings(pk) };
}

export const SOL_VERDICT: Record<SolExposure, { title: string; body: string; tone: "danger" | "caution" | "safe" }> = {
  exposed: {
    tone: "danger",
    title: "Public key exposed",
    body: "On Solana the address is the public key itself, so this key has been public since the wallet was created. A large enough quantum computer could derive the private key from the address alone.",
  },
  program: {
    tone: "caution",
    title: "Controlled by a program",
    body: "This address belongs to a program, such as a multisig or a vault. It has no key of its own; its safety depends on the keys that program accepts.",
  },
  "quantum-safe": {
    tone: "safe",
    title: "Quantum-safe vault",
    body: "This is a WinterWallet. Funds only move with a hash-based Winternitz signature, and there is no ed25519 key to attack.",
  },
};
