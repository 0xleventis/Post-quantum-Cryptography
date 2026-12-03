/**
 * Server-side forwarder to the Coinbase CDP bundler + paymaster endpoint.
 *
 * The CDP client key stays on the server (CDP_CLIENT_KEY). Because sponsorship
 * spends real money, requests are only forwarded when:
 *   - the method is one the app uses,
 *   - every UserOperation's sender is a QuantumVault from OUR factory, either
 *     being deployed by it (initCode checked by recomputing the CREATE2 address)
 *     or already deployed (ERC-1967 implementation slot = our implementation),
 *   - callData is execute / executeBatch, the EntryPoint is the canonical v0.7
 *     one and the chain id matches,
 *   - per-IP and per-vault rate limits allow it.
 * Rate limits use Upstash Redis when UPSTASH_REDIS_REST_URL/TOKEN are set
 * (shared across serverless instances), otherwise per-instance memory.
 */
import { JsonRpcProvider, getAddress, isAddress } from "ethers";
import {
  EXECUTE_SELECTORS, IMPLEMENTATION_SLOT, decodeCreateAccount, implementationOf, vaultAddress, type RpcUserOp,
} from "../src/lib/aa";

export const ENTRYPOINT_V07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

const PASSTHROUGH = new Set(["eth_chainId", "eth_supportedEntryPoints", "eth_getUserOperationReceipt", "eth_getUserOperationByHash"]);
const OP_METHODS = new Set(["eth_estimateUserOperationGas", "eth_sendUserOperation", "pm_getPaymasterStubData", "pm_getPaymasterData"]);
export const ALLOWED_METHODS = new Set([...PASSTHROUGH, ...OP_METHODS]);

export interface ProxyEnv {
  CDP_CLIENT_KEY?: string;
  VITE_FACTORY_BASE?: string; VITE_FACTORY_BASE_SEPOLIA?: string;
  BASE_RPC_URL?: string; BASE_SEPOLIA_RPC_URL?: string;
  UPSTASH_REDIS_REST_URL?: string; UPSTASH_REDIS_REST_TOKEN?: string;
}

interface NetCfg { chainId: number; factory?: string; rpc: string; }
function netCfg(network: string, env: ProxyEnv): NetCfg | null {
  if (network === "base") return { chainId: 8453, factory: env.VITE_FACTORY_BASE, rpc: env.BASE_RPC_URL || "https://mainnet.base.org" };
  if (network === "base-sepolia") return { chainId: 84532, factory: env.VITE_FACTORY_BASE_SEPOLIA, rpc: env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org" };
  return null;
}

/* ------------------------------------------------------------------ rate limiting */

const LIMITS = { ipPerHour: 240, vaultSendsPerHour: 30, vaultSponsorPerHour: 60 };
const mem = new Map<string, { n: number; reset: number }>();

async function hit(key: string, env: ProxyEnv): Promise<number> {
  const bucket = `qv:rl:${key}:${Math.floor(Date.now() / 3_600_000)}`;
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    try {
      const r = await fetch(`${env.UPSTASH_REDIS_REST_URL}/pipeline`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify([["INCR", bucket], ["EXPIRE", bucket, "3700"]]),
      });
      const j = await r.json();
      return Number(j?.[0]?.result ?? 0);
    } catch { /* fall through to memory */ }
  }
  const now = Date.now();
  const e = mem.get(bucket);
  if (!e || e.reset < now) { mem.set(bucket, { n: 1, reset: now + 3_600_000 }); return 1; }
  return ++e.n;
}

/* ------------------------------------------------------------------ sender policy */

const verified = new Map<string, number>(); // sender → expiry (positive results only)

export async function checkUserOp(op: RpcUserOp, cfg: NetCfg, provider?: JsonRpcProvider): Promise<string | null> {
  if (!cfg.factory || !isAddress(cfg.factory)) return "sponsorship is not configured for this network";
  if (!op || typeof op !== "object" || !isAddress(op.sender)) return "missing sender";
  const sel = String(op.callData ?? "").slice(0, 10).toLowerCase();
  if (![...EXECUTE_SELECTORS].some((s) => s.toLowerCase() === sel)) return "only vault execute calls are accepted";
  const sender = getAddress(op.sender);

  if (op.factory) {
    if (!isAddress(op.factory) || getAddress(op.factory) !== getAddress(cfg.factory)) return "unknown factory";
    const args = decodeCreateAccount(op.factoryData ?? "0x");
    if (!args) return "unexpected factory call";
    if (vaultAddress(cfg.factory, args.root, args.pubSeed, args.height, args.salt) !== sender) return "sender does not match factory data";
    return null;
  }

  const exp = verified.get(`${cfg.chainId}:${sender}`);
  if (exp && exp > Date.now()) return null;
  const p = provider ?? new JsonRpcProvider(cfg.rpc, cfg.chainId, { staticNetwork: true });
  const slot = await p.getStorage(sender, IMPLEMENTATION_SLOT);
  const impl = getAddress("0x" + slot.slice(26));
  if (impl !== getAddress(implementationOf(cfg.factory))) return "sender is not a QuantumVault";
  verified.set(`${cfg.chainId}:${sender}`, Date.now() + 10 * 60_000);
  return null;
}

/* ------------------------------------------------------------------ forwarder */

const err = (status: number, id: unknown, code: number, message: string) =>
  ({ status, json: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } });

export async function forward(network: string | undefined, body: unknown, env: ProxyEnv, ip = "unknown", provider?: JsonRpcProvider) {
  if (!env.CDP_CLIENT_KEY) return err(500, null, -32000, "CDP_CLIENT_KEY is not set on the server");
  const cfg = network ? netCfg(network, env) : null;
  if (!cfg) return err(400, null, -32602, "unknown network");
  const reqs = (Array.isArray(body) ? body : [body]) as any[];
  if (reqs.length === 0 || reqs.length > 5) return err(400, null, -32600, "bad request");

  if (await hit(`ip:${ip}`, env) > LIMITS.ipPerHour) return err(429, null, -32005, "Too many requests. Try again later.");

  for (const r of reqs) {
    if (!r || typeof r.method !== "string" || !ALLOWED_METHODS.has(r.method)) return err(403, r?.id, -32601, `method not allowed: ${r?.method}`);
    if (!OP_METHODS.has(r.method)) continue;
    const [op, entryPoint, chainId] = Array.isArray(r.params) ? r.params : [];
    if (typeof entryPoint !== "string" || entryPoint.toLowerCase() !== ENTRYPOINT_V07.toLowerCase()) return err(403, r.id, -32602, "unsupported EntryPoint");
    if (r.method.startsWith("pm_") && BigInt(chainId ?? -1) !== BigInt(cfg.chainId)) return err(403, r.id, -32602, "wrong chain id");
    let why: string | null;
    try { why = await checkUserOp(op, cfg, provider); } catch { why = "could not verify sender"; }
    if (why) return err(403, r.id, -32602, `refused: ${why}`);
    const sender = getAddress(op.sender);
    if (r.method === "eth_sendUserOperation" && await hit(`send:${sender}`, env) > LIMITS.vaultSendsPerHour) return err(429, r.id, -32005, "This vault has hit its hourly limit.");
    if (r.method === "pm_getPaymasterData" && await hit(`pm:${sender}`, env) > LIMITS.vaultSponsorPerHour) return err(429, r.id, -32005, "Gas sponsorship limit reached for this vault. Turn sponsorship off or try later.");
  }

  const res = await fetch(`https://api.developer.coinbase.com/rpc/v1/${network}/${encodeURIComponent(env.CDP_CLIENT_KEY)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "bad upstream response" } })) };
}
