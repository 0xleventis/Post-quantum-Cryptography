# Vendored: WinterWallet TypeScript SDK

Copied from [blueshift-gg/winterwallet](https://github.com/blueshift-gg/winterwallet/tree/master/sdk/ts)
at commit `672fc6789b1532ee680f24842d235e0be8737b61` (MIT, see LICENSE). The package isn't published to npm yet.

`fixtures/` are the upstream golden vectors; `web/e2e/solana-fixtures.ts` checks our
Winternitz signer (`web/src/solana/winternitz.ts`) against them byte for byte.

Local changes: a `// @ts-nocheck` header on files that hit type-only mismatches with newer
`@types/node` Buffer overloads. No logic changes.
