# QuantumVault — post-quantum smart wallet for Base

An ERC-4337 (v0.7) smart account controlled **only** by a hash-based, post-quantum signature. If secp256k1/ECDSA is broken by a quantum computer, funds in a QuantumVault are still safe. There is no ECDSA owner key to steal.

> ⚠️ **Status: prototype, unaudited.** Use Base Sepolia only. The mainnet deploy script refuses to run without an explicit audit flag.

## Why this design

| Choice | Reason |
|---|---|
| **Hash-based signatures (WOTS+, w=16)** | Their security rests only on Keccak-256, about 128-bit even against Grover. No lattice assumptions, and the EVM verifies them natively (no precompile needed). |
| **Merkle tree of one-time keys (XMSS-style)** | One account key covers 2^h signatures (default h=10 → 1,024 tx) before rotating. |
| **Tweakable hashing** `H(pubSeed ‖ adrs ‖ x)` | Every hash call is domain-separated by account, leaf, chain and step, which blocks multi-target attacks (the same technique SPHINCS+ uses). |
| **Pure smart account, not EIP-7702** | With 7702 the old ECDSA key keeps full control. Here no such key exists. |
| **UUPS upgradeable, upgrade only via PQ-signed op** | Lets accounts move to Falcon/ML-DSA later, e.g. if Base adds a precompile, without moving funds. |

## How one-time keys are kept safe

Signing two different messages with the same WOTS leaf leaks the key. The defenses are layered:

1. **On-chain:** leaves must strictly increase, so a leaf can never be accepted twice. Skipped leaves are burned.
2. **On-chain:** only nonce key 0 is accepted, so ops are strictly sequential.
3. **On-chain:** the final leaf of a tree is rejected unless the op also installs a new key, so the account can't lock itself out.
4. **SDK:** the `LeafLedger` reserves a leaf durably **before** signing, and never re-issues one, even if the op failed or was dropped.
5. **SDK:** auto-rotates to the next key tree (derived from the same seed) two leaves before exhaustion.
6. **ERC-1271 is disabled**, because an off-chain signature would consume a leaf the chain never sees.

## Layout

```
contracts/WOTS.sol                 WOTS+ verify + Merkle root recompute (assembly hot loop)
contracts/QuantumAccount.sol       ERC-4337 account, leaf tracking, in-signature key rotation
contracts/QuantumAccountFactory.sol CREATE2 factory (address = f(PQ key) → counterfactual, unfrontrunnable)
sdk/pq.ts                          Key trees, signing, ledger, auto-rotation, WASM fast path, self-verification
test/QuantumAccount.test.ts        15 tests against the real v0.7 EntryPoint
scripts/deploy.ts                  Base Sepolia / Base deploy
web/                               Scanner + vault + migration app (Vite/React), CDP bundler proxy, e2e test
```

## Numbers (local EntryPoint)

- Steady-state transfer through `handleOps`: **~239k gas** (a plain ECDSA SimpleAccount is ~100k; on Base the difference is fractions of a cent)
- Signature size: **2,496 bytes** of calldata
- Keygen for a 1,024-tx tree: **~2 s** with the WASM hasher (~11 s in pure JS). Run it in a Web Worker and cache it.

## Run

```bash
npm install --legacy-peer-deps
npm test
DEPLOYER_KEY=0x... npm run deploy:sepolia   # prints the factory address for web/.env
```

Then see [web/README.md](web/README.md) to run and deploy the app.

## Known limits (honest list)

- **Protects user funds, not the chain.** Base's sequencer, its L1 bridge, and Ethereum consensus still use classical crypto. That is fixed by the protocol roadmaps, not by an app.
- **Assets must be moved in.** Tokens sitting at an old EOA stay exposed. The migration flow (planned) sweeps them into the vault.
- **Seed = everything.** The 32-byte master seed regenerates every key tree. Social/guardian recovery would need PQ guardians too (planned).
- **Multi-device signing needs a shared ledger.** Two devices signing independently could reuse a leaf. v1 assumes one signing device per account.
- **Not audited.** WOTS parameters follow the standard, but this exact implementation needs external review and fuzzing before mainnet.

## Roadmap

- [x] Exposure scanner: flags Base addresses whose public key is already on-chain
- [x] Web app: create vault, migrate ETH and ERC-20s, send, with the CDP bundler and paymaster
- [ ] NFT migration, swaps from the vault
- [ ] PQ guardian recovery, plus a session-key module for low-value spending
- [ ] Audit, then Base mainnet
