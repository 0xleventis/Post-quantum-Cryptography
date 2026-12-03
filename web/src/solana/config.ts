import { Connection, PublicKey } from "@solana/web3.js";
import { WINTERWALLET_PROGRAM_ID } from "../../vendor/winterwallet/src/constants";

const env: Record<string, string | undefined> = (import.meta as any).env ?? {};

export const SOLANA = {
  key: "solana" as const,
  name: "Solana",
  rpc: env.VITE_SOLANA_RPC || "https://api.mainnet-beta.solana.com",
  explorer: "https://solscan.io",
  relayer: env.VITE_SOLANA_RELAYER || "/api/solana-relay",
};

export const PROGRAM_ID: PublicKey = WINTERWALLET_PROGRAM_ID;

/** Display names for common mints. Anything else shows a shortened mint address. */
export const KNOWN_MINTS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  So11111111111111111111111111111111111111112: "wSOL",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK",
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: "WIF",
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
};

let conn: Connection | null = null;
export const connection = () => (conn ??= new Connection(SOLANA.rpc, "confirmed"));

export const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
export const symbolFor = (mint: string) => KNOWN_MINTS[mint] ?? shortAddr(mint);
