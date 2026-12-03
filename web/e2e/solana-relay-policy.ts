/**
 * Attacks on the Solana fee relayer's policy. Each malicious transaction must be refused.
 *   (web) npx tsx --tsconfig tsconfig.json e2e/solana-relay-policy.ts
 */
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createTransferInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { checkPolicy, WINTERWALLET_PROGRAM_ID } from "../api/_solanaRelay";
import { createAdvanceInstruction } from "../vendor/winterwallet/src/instructions/index";
import { SIGNATURE_LEN } from "../vendor/winterwallet/src/constants";

const relayer = Keypair.generate().publicKey;
const wallet = Keypair.generate().publicKey;
const someone = Keypair.generate().publicKey;
const sig = new Uint8Array(SIGNATURE_LEN);
const root = new Uint8Array(32);
const bh = "11111111111111111111111111111111";

const tx = (...ixs: TransactionInstruction[]) => new Transaction({ feePayer: relayer, blockhash: bh, lastValidBlockHeight: 0 }).add(...ixs);
const budget = (price = 20_000) => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
];
const advance = (inner: TransactionInstruction[]) => createAdvanceInstruction(wallet, sig, root, inner);

const cases: [string, Transaction, boolean][] = [
  ["valid Advance (withdraw-style inner CPI)", tx(...budget(), advance([SystemProgram.transfer({ fromPubkey: wallet, toPubkey: someone, lamports: 1 })])), true],
  ["valid Advance (token transfer)", tx(...budget(), advance([createTransferInstruction(someone, someone, wallet, 1n, [], TOKEN_PROGRAM_ID)])), true],
  ["DRAIN: inner System transfer FROM the relayer", tx(...budget(), advance([SystemProgram.transfer({ fromPubkey: relayer, toPubkey: someone, lamports: 1_000_000_000 })])), false],
  ["BRICK: inner Assign of the relayer account", tx(...budget(), advance([SystemProgram.assign({ accountPubkey: relayer, programId: someone })])), false],
  ["top-level System transfer from relayer", tx(SystemProgram.transfer({ fromPubkey: relayer, toPubkey: someone, lamports: 1 })), false],
  ["Initialize (relayer would pay rent)", tx(new TransactionInstruction({ programId: WINTERWALLET_PROGRAM_ID, keys: [{ pubkey: relayer, isSigner: true, isWritable: true }], data: Buffer.from([0]) })), false],
  ["Withdraw called at top level", tx(new TransactionInstruction({ programId: WINTERWALLET_PROGRAM_ID, keys: [], data: Buffer.from([2]) })), false],
  ["two Advances in one tx", tx(...budget(), advance([]), advance([])), false],
  ["priority fee above cap", tx(...budget(10_000_000), advance([])), false],
  ["extra required signer", (() => { const t = tx(...budget(), advance([])); t.instructions.push(new TransactionInstruction({ programId: WINTERWALLET_PROGRAM_ID, keys: [{ pubkey: someone, isSigner: true, isWritable: false }], data: Buffer.from([1]) })); return t; })(), false],
  ["fee payer is not the relayer", new Transaction({ feePayer: someone, blockhash: bh, lastValidBlockHeight: 0 }).add(advance([])), false],
  ["unknown program", tx(new TransactionInstruction({ programId: someone, keys: [], data: Buffer.from([1]) })), false],
];

let failed = 0;
for (const [name, t, expectOk] of cases) {
  const r = checkPolicy(t, relayer);
  const pass = r.ok === expectOk;
  if (!pass) failed++;
  console.log(`${pass ? "✓" : "✗"} ${expectOk ? "allow " : "refuse"}  ${name}${r.ok ? "" : `  (${r.error})`}`);
}
if (failed) { console.error(`${failed} POLICY CASE(S) FAILED`); process.exit(1); }
console.log(`ALL ${cases.length} POLICY CASES PASSED`);
