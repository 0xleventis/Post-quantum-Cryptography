import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { forward } from "./api/_forward";
import { relay } from "./api/_solanaRelay";

const nm = (p: string) => path.resolve(__dirname, "node_modules", p);

/** Serves /api/bundler during `npm run dev`, same as the Vercel function. */
/** Serves /api/solana-relay during `npm run dev`, same as the Vercel function. */
function devSolanaRelay(env: Record<string, string>): Plugin {
  return {
    name: "dev-solana-relay",
    configureServer(server) {
      server.middlewares.use("/api/solana-relay", (req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", async () => {
          let body: unknown = null;
          try { body = raw ? JSON.parse(raw) : null; } catch { /* handled by relay */ }
          const out = await relay(req.method ?? "GET", body, { secret: env.SOLANA_RELAYER_SECRET, rpc: env.SOLANA_RPC_URL }, req.socket.remoteAddress ?? "dev")
            .catch((e) => ({ status: 502, json: { ok: false, stage: "send", error: String(e?.message ?? e) } }));
          res.statusCode = out.status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(out.json));
        });
      });
    },
  };
}

function devBundlerProxy(env: Record<string, string>): Plugin {
  return {
    name: "dev-bundler-proxy",
    configureServer(server) {
      server.middlewares.use("/api/bundler", (req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", async () => {
          const url = new URL(req.url ?? "", "http://x");
          let body: unknown = null;
          try { body = JSON.parse(raw); } catch { /* handled by forward */ }
          const out = await forward(url.searchParams.get("network") ?? undefined, body, env, req.socket.remoteAddress ?? "dev")
            .catch((e) => ({ status: 502, json: { jsonrpc: "2.0", id: null, error: { code: -32000, message: String(e?.message ?? e) } } }));
          res.statusCode = out.status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(out.json));
        });
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    plugins: [react(), devBundlerProxy(env), devSolanaRelay(env)],
    resolve: {
      // ../sdk is shared with the contracts package; make its imports resolve here.
      alias: {
        "@sdk": path.resolve(__dirname, "../sdk"),
        ethers: nm("ethers"),
        "hash-wasm": nm("hash-wasm"),
        "@noble/hashes": nm("@noble/hashes"),
      },
    },
    server: { fs: { allow: [".."] } },
    build: { target: "es2022", sourcemap: true },
  };
});
