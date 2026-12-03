/**
 * Server-side forwarder to the Coinbase CDP bundler + paymaster endpoint.
 * The CDP client key stays on the server (env CDP_CLIENT_KEY); the browser
 * only ever talks to /api/bundler. Only the JSON-RPC methods the app needs
 * are allowed through.
 */
export const ALLOWED_METHODS = new Set([
  "eth_chainId",
  "eth_supportedEntryPoints",
  "eth_estimateUserOperationGas",
  "eth_sendUserOperation",
  "eth_getUserOperationReceipt",
  "eth_getUserOperationByHash",
  "pm_getPaymasterStubData",
  "pm_getPaymasterData",
]);

const NETWORKS = new Set(["base", "base-sepolia"]);

export async function forward(network: string | undefined, body: unknown, key: string | undefined) {
  if (!key) return { status: 500, json: { jsonrpc: "2.0", id: null, error: { code: -32000, message: "CDP_CLIENT_KEY is not set on the server" } } };
  if (!network || !NETWORKS.has(network)) return { status: 400, json: { jsonrpc: "2.0", id: null, error: { code: -32602, message: "unknown network" } } };
  const reqs = Array.isArray(body) ? body : [body];
  if (reqs.length === 0 || reqs.length > 5) return { status: 400, json: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "bad request" } } };
  for (const r of reqs as any[]) {
    if (!r || typeof r.method !== "string" || !ALLOWED_METHODS.has(r.method)) {
      return { status: 403, json: { jsonrpc: "2.0", id: r?.id ?? null, error: { code: -32601, message: `method not allowed: ${r?.method}` } } };
    }
  }
  const res = await fetch(`https://api.developer.coinbase.com/rpc/v1/${network}/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "bad upstream response" } })) };
}
