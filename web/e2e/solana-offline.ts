/**
 * Offline end-to-end check of the app's Solana vault pipeline.
 * Builds the exact instructions/transactions the app sends, then re-verifies
 * them the way the WinterWallet program does (advance.rs::verify_signature).
 *
 *   (web) npx tsx --tsconfig tsconfig.json e2e/solana-offline.ts
 */
import fs from "node:fs";
import path from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { SolVault, relayTx } from "../src/solana/vault";
import { packForTest } from "../src/solana/migrate";
import { recoverRoot, eqBytes, toHex } from "../src/solana/winternitz";
import { checkPolicy } from "../api/_solanaRelay";
import { createWithdrawInstruction } from "../vendor/winterwallet/src/instructions/index";
import { SIGNATURE_LEN, WINTERWALLET_ADVANCE_TAG, WINTERWALLET_INITIALIZE_TAG, LEGACY_TRANSACTION_SIZE_LIMIT } from "../vendor/winterwallet/src/constants";

const here = path.dirname(new URL(import.meta.url).pathname);
const fixture = JSON.parse(fs.readFileSync(path.resolve(here, "../vendor/winterwallet/fixtures/signing-session.json"), "utf8"));
const ok = (cond: boolean, label: string) => { if (!cond) throw new Error(label); console.log("✓", label); };
const size = (t: Transaction) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).length;

/** What the on-chain program checks for an Advance. */
function programVerifies(v: SolVault, k: number, ix: { data: Buffer; keys: { pubkey: PublicKey }[] }) {
  const d = new Uint8Array(ix.data);
  if (d[0] !== 1) return false;
  const sig = d.slice(1, 1 + SIGNATURE_LEN);
  const newRoot = d.slice(1 + SIGNATURE_LEN, 1 + SIGNATURE_LEN + 32);
  const payload = d.slice(1 + SIGNATURE_LEN + 32);
  const passthrough = ix.keys.slice(1).map((k) => k.pubkey.toBytes());
  const msg = [WINTERWALLET_ADVANCE_TAG, v.id, v.rootAt(k), newRoot, ...passthrough, payload];
  return eqBytes(recoverRoot(sig, msg), v.rootAt(k)) && eqBytes(newRoot, v.rootAt(k + 1));
}

const relayer = Keypair.generate().publicKey;
const bh = "11111111111111111111111111111111";

const v = SolVault.forTest("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about", new Map());
ok(toHex(v.id) === fixture.wallet_id && v.address === fixture.wallet_pda, "vault id and address match the upstream fixture");

// Activation: Initialize + SOL deposit in one tx paid by the old wallet
const old = Keypair.generate().publicKey;
const init = v.initializeIx(old);
const initData = new Uint8Array(init.data);
ok(eqBytes(recoverRoot(initData.slice(1, 1 + SIGNATURE_LEN), [WINTERWALLET_INITIALIZE_TAG]), v.id), "Initialize signature recovers the vault id");
ok(eqBytes(initData.slice(1 + SIGNATURE_LEN), v.rootAt(1)), "Initialize installs our next key root");
const activation = new Transaction({ feePayer: old, blockhash: bh, lastValidBlockHeight: 0 }).add(
  ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), init,
  SystemProgram.transfer({ fromPubkey: old, toPubkey: v.pda, lamports: 1_000_000_000n }),
);
ok(size(activation) <= LEGACY_TRANSACTION_SIZE_LIMIT, `activation tx fits (${size(activation)} / 1232 bytes)`);

// Position 1: SOL withdraw, identical to fixture session #1 → identical signature
const receiver = new PublicKey(fixture.receiver);
const p1 = v.planAdvance(1, [createWithdrawInstruction(v.pda, receiver, BigInt(fixture.sessions[1].lamports))]);
ok(p1.digest === fixture.sessions[1].digest, "SOL send digest matches upstream fixture");
const ix1 = v.signPlanned(1, p1);
ok(toHex(new Uint8Array(ix1.data).slice(1, 1 + SIGNATURE_LEN)) === fixture.sessions[1].signature, "SOL send signature matches upstream Rust signer byte for byte");
ok(programVerifies(v, 1, ix1 as any), "program-side verification accepts SOL send");
const t1 = relayTx(ix1, relayer, bh, 0);
ok(size(t1) <= LEGACY_TRANSACTION_SIZE_LIMIT, `SOL send tx fits (${size(t1)} / 1232 bytes)`);
ok(checkPolicy(t1, relayer).ok, "relayer policy accepts SOL send");

// Position 2: SPL transferChecked (classic Token and Token-2022)
for (const [name, prog] of [["Token", TOKEN_PROGRAM_ID], ["Token-2022", TOKEN_2022_PROGRAM_ID]] as const) {
  const mint = Keypair.generate().publicKey;
  const src = getAssociatedTokenAddressSync(mint, v.pda, true, prog);
  const dst = getAssociatedTokenAddressSync(mint, receiver, true, prog);
  const p2 = v.planAdvance(2, [createTransferCheckedInstruction(src, mint, dst, v.pda, 1_000_000n, 6, [], prog)]);
  const ix2 = v.signPlanned(2, p2);
  ok(programVerifies(v, 2, ix2 as any), `program-side verification accepts ${name} transfer`);
  ok(!programVerifies(v, 3, ix2 as any), `${name} transfer is rejected against the wrong key position`);
  const t2 = relayTx(ix2, relayer, bh, 0);
  ok(size(t2) <= LEGACY_TRANSACTION_SIZE_LIMIT, `${name} send tx fits (${size(t2)} / 1232 bytes)`);
  ok(checkPolicy(t2, relayer).ok, `relayer policy accepts ${name} send`);
}

// Tampering: swap the recipient after signing → must fail verification
const tampered = v.signPlanned(1, p1);
tampered.keys[tampered.keys.length - 1] = { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true };
ok(!programVerifies(v, 1, tampered as any), "changing the recipient after signing breaks the signature");

// Migration packing: 6 tokens + SOL from an old wallet, every tx within the limit
const groups = [[SystemProgram.transfer({ fromPubkey: old, toPubkey: v.pda, lamports: 5n })]];
for (let i = 0; i < 6; i++) {
  const mint = Keypair.generate().publicKey;
  const dest = getAssociatedTokenAddressSync(mint, v.pda, true, TOKEN_PROGRAM_ID);
  groups.push([
    createAssociatedTokenAccountIdempotentInstruction(old, dest, v.pda, mint, TOKEN_PROGRAM_ID),
    createTransferCheckedInstruction(Keypair.generate().publicKey, mint, dest, old, 1n, 6, [], TOKEN_PROGRAM_ID),
  ]);
}
const packed = packForTest(old, groups);
ok(packed.every((ixs) => size(new Transaction({ feePayer: old, blockhash: bh, lastValidBlockHeight: 0 }).add(...ixs)) <= LEGACY_TRANSACTION_SIZE_LIMIT),
  `migration of SOL + 6 tokens packs into ${packed.length} transactions, all within the limit`);

console.log("SOLANA OFFLINE E2E OK");
