import type { VercelRequest, VercelResponse } from "@vercel/node";
import { relay } from "./_solanaRelay";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0] || "unknown";
  try {
    const out = await relay(req.method ?? "GET", req.body, { secret: process.env.SOLANA_RELAYER_SECRET, rpc: process.env.SOLANA_RPC_URL }, ip);
    res.status(out.status).json(out.json);
  } catch (e: any) {
    res.status(502).json({ ok: false, stage: "send", error: e?.message ?? "relay failed" });
  }
}
