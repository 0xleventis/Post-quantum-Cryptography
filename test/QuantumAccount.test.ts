import { expect } from "chai";
import { ethers } from "hardhat";
import { keccak_256 } from "@noble/hashes/sha3";
import { getBytes, hexlify, toBeHex, zeroPadValue, concat, Wallet } from "ethers";
import {
  PQKeyTree, QuantumSigner, MemoryLedger, opDigest, encodeSignature, LEN,
  enableFastHasher, disableFastHasher,
} from "../sdk/pq";

const HEIGHT = 4; // 16 signatures per tree in tests (prod default: 10 → 1024)

const pack = (hi: bigint, lo: bigint) => zeroPadValue(toBeHex((hi << 128n) | lo), 32);

describe("QuantumAccount (post-quantum ERC-4337 wallet)", function () {
  let ep: any, factory: any, bundler: any, alice: any;
  let seed: Uint8Array, signer: QuantumSigner, ledger: MemoryLedger;
  let account: any, accountAddr: string;

  async function onChainKey() {
    const k = await account.pqKey();
    return { root: k.root as string, nextLeaf: Number(k.nextLeaf), height: Number(k.height), pubSeed: k.pubSeed as string };
  }

  async function buildOp(callData: string, initCode = "0x") {
    const nonce = await ep.getNonce(accountAddr, 0);
    return {
      sender: accountAddr,
      nonce,
      initCode,
      callData,
      accountGasLimits: pack(600_000n, 300_000n),
      preVerificationGas: 100_000n,
      gasFees: pack(1_000_000_000n, 2_000_000_000n),
      paymasterAndData: "0x",
      signature: "0x",
    };
  }

  async function signAndSend(op: any, opts: { forceRotate?: boolean; nextLeafOverride?: number } = {}) {
    const hash = await ep.getUserOpHash(op);
    const code = await ethers.provider.getCode(accountAddr);
    const state = code === "0x"
      ? { root: (await signer.currentKey()).root, nextLeaf: 0 }
      : await onChainKey();
    if (opts.nextLeafOverride !== undefined) state.nextLeaf = opts.nextLeafOverride;
    const res = await signer.signUserOpHash(hash, state, opts.forceRotate);
    op.signature = res.signature;
    const tx = await ep.connect(bundler).handleOps([op], bundler.address);
    return { tx, receipt: await tx.wait(), res };
  }

  const transferCall = (to: string, wei: bigint) =>
    account.interface.encodeFunctionData("execute", [to, wei, "0x"]);

  before(async () => {
    [bundler, alice] = await ethers.getSigners();
    ep = await (await ethers.getContractFactory("EntryPoint")).deploy();
    factory = await (await ethers.getContractFactory("QuantumAccountFactory")).deploy(await ep.getAddress());

    seed = keccak_256(new TextEncoder().encode("test seed — never use"));
    ledger = new MemoryLedger();
    signer = new QuantumSigner(seed, ledger, HEIGHT);
    const pk = await signer.currentKey();
    accountAddr = await factory.accountAddress(pk.root, pk.pubSeed, pk.height, 0);
    account = await ethers.getContractAt("QuantumAccount", accountAddr);
    // fund the counterfactual address
    await bundler.sendTransaction({ to: accountAddr, value: ethers.parseEther("10") });
  });

  it("deploys counterfactually via initCode and sends ETH with a PQ signature", async () => {
    const pk = await signer.currentKey();
    const initCode = concat([
      await factory.getAddress(),
      factory.interface.encodeFunctionData("createAccount", [pk.root, pk.pubSeed, pk.height, 0]),
    ]);
    const op = await buildOp(transferCall(alice.address, ethers.parseEther("1")), initCode);
    const before = await ethers.provider.getBalance(alice.address);
    const { receipt } = await signAndSend(op);
    expect(await ethers.provider.getBalance(alice.address)).to.equal(before + ethers.parseEther("1"));
    expect((await onChainKey()).nextLeaf).to.equal(1);
    console.log("      gas (deploy + first op):", receipt.gasUsed.toString());
  });

  it("second op uses the next leaf; reports gas for a normal transfer", async () => {
    const op = await buildOp(transferCall(alice.address, 1n));
    const { receipt, res } = await signAndSend(op);
    expect(res.leaf).to.equal(1);
    expect((await onChainKey()).nextLeaf).to.equal(2);
    console.log("      gas (steady-state transfer, handleOps total):", receipt.gasUsed.toString());
    console.log("      signature size (bytes):", (op.signature.length - 2) / 2);
  });

  it("rejects replaying an already-consumed leaf (one-time property enforced on-chain)", async () => {
    const op = await buildOp(transferCall(alice.address, 1n));
    const hash = await ep.getUserOpHash(op);
    // Forge a signature at leaf 0 using the tree directly (bypassing the ledger on purpose)
    const t = signer.tree(0);
    const key = t.publicKey();
    const m = opDigest(key, hash, 0);
    op.signature = encodeSignature(0, t.wotsSign(0, m), t.authPath(0));
    await expect(ep.handleOps([op], bundler.address)).to.be.revertedWithCustomError(ep, "FailedOp");
  });

  it("rejects a tampered signature (single flipped chain value)", async () => {
    const op = await buildOp(transferCall(alice.address, 1n));
    const hash = await ep.getUserOpHash(op);
    const t = signer.tree(0);
    const leaf = (await onChainKey()).nextLeaf;
    const m = opDigest(t.publicKey(), hash, leaf);
    const wots = t.wotsSign(leaf, m);
    wots[10] = hexlify(keccak_256(getBytes(wots[10])));
    op.signature = encodeSignature(leaf, wots, t.authPath(leaf));
    await expect(ep.handleOps([op], bundler.address)).to.be.revertedWithCustomError(ep, "FailedOp");
  });

  it("rejects a valid signature replayed onto a different operation", async () => {
    const op1 = await buildOp(transferCall(alice.address, 1n));
    const hash1 = await ep.getUserOpHash(op1);
    const t = signer.tree(0);
    const leaf = 10; // unused leaf, reserve manually
    const sig = encodeSignature(leaf, t.wotsSign(leaf, opDigest(t.publicKey(), hash1, leaf)), t.authPath(leaf));
    const op2 = await buildOp(transferCall(alice.address, ethers.parseEther("5")));
    op2.signature = sig;
    await expect(ep.handleOps([op2], bundler.address)).to.be.revertedWithCustomError(ep, "FailedOp");
    await ledger.setHighWater(0, 10); // leaf 10 was exposed in this test: burn it in the ledger
  });

  it("rejects an ECDSA-signed op and direct calls from any EOA", async () => {
    const op = await buildOp(transferCall(alice.address, 1n));
    const w = Wallet.createRandom();
    op.signature = await w.signMessage(getBytes(await ep.getUserOpHash(op)));
    await expect(ep.handleOps([op], bundler.address)).to.be.reverted;
    await expect(account.connect(alice).execute(alice.address, 1n, "0x")).to.be.revertedWithCustomError(account, "NotAuthorized");
  });

  it("rejects parallel nonce keys (keeps leaves strictly sequential)", async () => {
    const op = await buildOp(transferCall(alice.address, 1n));
    op.nonce = await ep.getNonce(accountAddr, 7);
    await expect(signAndSend(op)).to.be.reverted;
  });

  it("ledger skips burned leaves; a lower leaf is then refused", async () => {
    const op = await buildOp(transferCall(alice.address, 1n));
    const { res } = await signAndSend(op);
    // 10 was burned manually; 11 was reserved by the reverted parallel-nonce op.
    // The ledger never re-issues a leaf that was handed out, even if its op failed.
    expect(res.leaf).to.equal(12);
    expect((await onChainKey()).nextLeaf).to.equal(13);
    // leaf 5 (never used, but below nextLeaf) must now be rejected
    const op2 = await buildOp(transferCall(alice.address, 1n));
    const t = signer.tree(0);
    const h2 = await ep.getUserOpHash(op2);
    op2.signature = encodeSignature(5, t.wotsSign(5, opDigest(t.publicKey(), h2, 5)), t.authPath(5));
    await expect(ep.handleOps([op2], bundler.address)).to.be.revertedWithCustomError(ep, "FailedOp");
  });

  it("refuses the final leaf without a rotation (no lock-out possible)", async () => {
    const op = await buildOp(transferCall(alice.address, 1n));
    const hash = await ep.getUserOpHash(op);
    const t = signer.tree(0);
    const last = t.leafCount - 1;
    op.signature = encodeSignature(last, t.wotsSign(last, opDigest(t.publicKey(), hash, last)), t.authPath(last));
    await expect(ep.handleOps([op], bundler.address)).to.be.revertedWithCustomError(ep, "FailedOp");
  });

  it("auto-rotates to a fresh key tree near exhaustion; old tree is dead afterwards", async () => {
    const oldRoot = (await onChainKey()).root;
    // leaf 13 → normal; leaf 14 → within margin, rotation forced
    await signAndSend(await buildOp(transferCall(alice.address, 1n)));
    const { res } = await signAndSend(await buildOp(transferCall(alice.address, 1n)));
    expect(res.leaf).to.equal(14);
    expect(res.rotatedTo).to.not.equal(undefined);
    const k = await onChainKey();
    expect(k.root).to.equal(res.rotatedTo!.root);
    expect(k.nextLeaf).to.equal(0);
    expect(k.root).to.not.equal(oldRoot);

    // new epoch signs fine (signer auto-detects the landed rotation)
    const { res: r2 } = await signAndSend(await buildOp(transferCall(alice.address, 1n)));
    expect(r2.epoch).to.equal(1);
    expect(r2.leaf).to.equal(0);

    // old tree's unused leaf 15 is now worthless
    const op = await buildOp(transferCall(alice.address, 1n));
    const t0 = signer.tree(0);
    const h = await ep.getUserOpHash(op);
    op.signature = encodeSignature(15, t0.wotsSign(15, opDigest(t0.publicKey(), h, 15)), t0.authPath(15),
      signer.tree(1).publicKey());
    await expect(ep.handleOps([op], bundler.address)).to.be.revertedWithCustomError(ep, "FailedOp");
  });

  it("restore on a new device: finds the key epoch from chain and skips ahead past possibly-pending leaves", async () => {
    // A fresh ledger (restored phrase) that starts at epoch 0 while the chain is already at epoch 1.
    class FreshLedger extends MemoryLedger {
      private touched = false;
      async isFresh() { return !this.touched; }
      async setHighWater(e: number, l: number) { this.touched = true; return super.setHighWater(e, l); }
    }
    const restored = new QuantumSigner(seed, new FreshLedger(), HEIGHT);
    const before = await onChainKey();
    expect(before.nextLeaf).to.be.lessThan(4);
    const op = await buildOp(transferCall(alice.address, 1n));
    const hash = await ep.getUserOpHash(op);
    const r = await restored.signUserOpHash(hash, { root: before.root, nextLeaf: before.nextLeaf, pubSeed: before.pubSeed });
    expect(r.epoch).to.equal(1); // discovered from the on-chain pubSeed
    // skip-ahead clamps to the last leaf of this small test tree, which forces a rotation
    expect(r.leaf).to.equal(15);
    expect(r.rotatedTo).to.not.equal(undefined);
    op.signature = r.signature;
    await (await ep.handleOps([op], bundler.address)).wait();
    const after = await onChainKey();
    expect(after.root).to.equal(r.rotatedTo!.root);
    // keep the main test signer in sync with the new epoch
    await ledger.setEpoch(2);
  });

  it("restore with no pubSeed hint and a wrong seed is refused", async () => {
    const other = new QuantumSigner(keccak_256(new TextEncoder().encode("someone else")), new MemoryLedger(), HEIGHT);
    const k = await onChainKey();
    let threw = false;
    try { await other.signUserOpHash(ethers.ZeroHash, { root: k.root, nextLeaf: k.nextLeaf, pubSeed: k.pubSeed }); } catch { threw = true; }
    expect(threw).to.equal(true);
  });

  it("only a PQ-signed op can upgrade the account", async () => {
    const impl2 = await (await ethers.getContractFactory("QuantumAccount")).deploy(await ep.getAddress());
    await expect(account.connect(alice).upgradeToAndCall(await impl2.getAddress(), "0x"))
      .to.be.revertedWithCustomError(account, "NotAuthorized");
    const call = account.interface.encodeFunctionData("execute", [
      accountAddr, 0n, account.interface.encodeFunctionData("upgradeToAndCall", [await impl2.getAddress(), "0x"]),
    ]);
    await signAndSend(await buildOp(call));
    const slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
    const implAddr = "0x" + (await ethers.provider.getStorage(accountAddr, slot)).slice(26);
    expect(implAddr.toLowerCase()).to.equal((await impl2.getAddress()).toLowerCase());
  });

  it("refuses ERC-1271 (one-time keys must not sign off-chain)", async () => {
    expect(await account.isValidSignature(ethers.ZeroHash, "0x")).to.equal("0xffffffff");
  });

  it("dummy signature has the real size for gas estimation", async () => {
    const d = QuantumSigner.dummySignature(10, 1022);
    expect((d.length - 2) / 2).to.be.greaterThan(LEN * 32);
  });
});

describe("SDK key cache", function () {
  it("a tree restored from cached public levels signs valid signatures", async function () {
    const s = keccak_256(new TextEncoder().encode("cache"));
    const store = new Map<number, string[][]>();
    const cache = { load: (e: number) => store.get(e), save: (e: number, l: string[][]) => void store.set(e, l) };
    const a = new QuantumSigner(s, new MemoryLedger(), 4, cache);
    const key = await a.currentKey();
    expect(store.has(0)).to.equal(true);
    const b = new QuantumSigner(s, new MemoryLedger(), 4, cache); // rebuilt from cache
    const r = await b.signUserOpHash(ethers.ZeroHash, { root: key.root, nextLeaf: 3 });
    expect(r.leaf).to.equal(3); // self-check inside signUserOpHash passed
    // a corrupted cache must be caught before anything is broadcast
    const bad = store.get(0)!.map((l) => [...l]);
    bad[0][5] = ethers.ZeroHash;
    const c = new QuantumSigner(s, new MemoryLedger(), 4, { load: () => bad, save: () => {} });
    let threw = false;
    try { await c.signUserOpHash(ethers.ZeroHash, { root: key.root, nextLeaf: 4 }); } catch { threw = true; }
    expect(threw).to.equal(true);
  });
});

describe("Key generation (production height 10)", function () {
  it("WASM fast path builds a 1024-signature tree identical to the pure-JS path", async function () {
    const s = keccak_256(new TextEncoder().encode("perf"));
    disableFastHasher();
    let t0 = Date.now();
    const slow = new PQKeyTree(s, 0, 10);
    const slowMs = Date.now() - t0;
    await enableFastHasher();
    t0 = Date.now();
    const fast = new PQKeyTree(s, 0, 10);
    const fastMs = Date.now() - t0;
    disableFastHasher();
    expect(hexlify(fast.root)).to.equal(hexlify(slow.root));
    console.log(`      height-10 keygen: pure-JS ${slowMs} ms → WASM ${fastMs} ms`);
  });
});
