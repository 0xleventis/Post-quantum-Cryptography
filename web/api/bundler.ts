import type { VercelRequest, VercelResponse } from "@vercel/node";
import { forward } from "./_forward";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const network = typeof req.query.network === "string" ? req.query.network : undefined;
  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "unknown";
  const out = await forward(network, req.body, process.env, ip);
  res.status(out.status).json(out.json);
}
