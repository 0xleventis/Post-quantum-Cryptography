import type { VercelRequest, VercelResponse } from "@vercel/node";
import { forward } from "./_forward";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const network = typeof req.query.network === "string" ? req.query.network : undefined;
  const out = await forward(network, req.body, process.env.CDP_CLIENT_KEY);
  res.status(out.status).json(out.json);
}
