# QuantumVault web app

Static Vite + React site with three screens:

- **Scan:** paste any Base address to see whether its public key is already on-chain, and what's at risk.
- **Vault:** create or restore a quantum-safe vault (24-word recovery phrase), view one-time keys left, and send ETH or tokens.
- **Move funds:** connect an old wallet and sweep ETH and tokens into the vault, in one EIP-5792 batch when the wallet supports it.

Everything secret stays in the browser. The recovery phrase is encrypted with your password (PBKDF2 600k → AES-GCM). One-time key usage is recorded in localStorage *before* each signature, so a key is never reused.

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

`api/bundler.ts` forwards only the ERC-4337 / ERC-7677 methods the app uses to `api.developer.coinbase.com`.


## End-to-end test

Runs the app's real wallet modules against a local chain, with the real v0.7 EntryPoint at its canonical address:

```bash
# repo root
npx hardhat compile && npx hardhat node
# web/
npx tsx --tsconfig tsconfig.json e2e/local.ts
```
