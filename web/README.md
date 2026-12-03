# QuantumVault web app

Static Vite + React site with three screens:

- **Scan:** paste any Base address to see whether its public key is already on-chain, and what's at risk.
- **Vault:** create or restore a quantum-safe vault (24-word recovery phrase), view one-time keys left, and send ETH or tokens.
- **Move funds:** connect an old wallet and sweep ETH and tokens into the vault, in one EIP-5792 batch when the wallet supports it.

Everything secret stays in the browser. The recovery phrase is encrypted with your password (PBKDF2 600k → AES-GCM). One-time key usage is recorded in localStorage *before* each signature, so a key is never reused.

Pick **Solana** in the network menu for the same three screens on Solana (see the root README for how the Solana vault works).

## Run locally

```bash
cp .env.example .env      # set VITE_FACTORY_BASE_SEPOLIA and CDP_CLIENT_KEY
npm install --legacy-peer-deps
npm run dev
```

`npm run dev` also serves `/api/bundler`, so the CDP key never reaches the browser in development either.

## Deploy (Vercel)

1. Import the repo and set **Root Directory** to `web`.
2. Add env vars: `VITE_FACTORY_BASE_SEPOLIA` and `CDP_CLIENT_KEY` (server-only).
3. In the CDP portal, set a sponsorship policy (per-user and global caps) before turning sponsorship on for the public.
4. For Solana: create a **new, dedicated** keypair for the relayer, fund it with a small amount of SOL, and set
   `SOLANA_RELAYER_SECRET` and `SOLANA_RPC_URL` (server-only). Set `VITE_SOLANA_RPC` to a browser-safe RPC URL
   (a provider key restricted to your domain); the public endpoint is heavily rate-limited.

`api/bundler.ts` forwards only the ERC-4337 / ERC-7677 methods the app uses to `api.developer.coinbase.com`.

`api/solana-relay.ts` pays fees only for a single WinterWallet Advance per transaction. The relayer's key may not
appear in any instruction, the priority fee is capped, every transaction is simulated first, and the relayer's
balance may drop by no more than the fee. Its rate limit is per instance; use a shared store in production.

## Tests

```bash
npx tsx --tsconfig tsconfig.json e2e/solana-fixtures.ts      # our Winternitz signer vs Blueshift's Rust golden vectors
npx tsx --tsconfig tsconfig.json e2e/solana-offline.ts       # vault txs built by the app, re-verified like the program does
npx tsx --tsconfig tsconfig.json e2e/solana-relay-policy.ts  # attacks on the fee relayer must be refused
```

## End-to-end test (Base)

Runs the app's real wallet modules against a local chain, with the real v0.7 EntryPoint at its canonical address:

```bash
# repo root
npx hardhat compile && npx hardhat node
# web/
npx tsx --tsconfig tsconfig.json e2e/local.ts
```
