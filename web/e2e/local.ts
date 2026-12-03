/**
 * End-to-end check of the web app's wallet code against a local Hardhat chain.
 *
 *   (repo root) npx hardhat node
 *   (repo root) npx hardhat compile
 *   (web)       npx tsx --tsconfig tsconfig.json e2e/local.ts
 *
 * Runs the real browser modules (vault.ts, userop.ts, scanner.ts) with a tiny
 * stub bundler that forwards UserOperations to the real v0.7 EntryPoint, which
 * is placed at its canonical address.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ContractFactory, JsonRpcProvider, NonceManager, Wallet, Contract, Interface, parseEther, formatEther, concat, zeroPadValue, toBeHex } from "ethers";

// ---- browser shims
const mem = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};

const RPC = "http://127.0.0.1:8545";
const EP = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const art = (p: string) => JSON.parse(fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../artifacts", p), "utf8"));

async function main() {
  const provider = new JsonRpcProvider(RPC, 31337, { staticNetwork: true });
  const funderWallet = new Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", provider); // hardhat #0
  const funder = new NonceManager(funderWallet);
  const bundlerEOA = new NonceManager(new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", provider)); // hardhat #1

  // Real EntryPoint at the canonical address
  const epArt = art("@account-abstraction/contracts/core/EntryPoint.sol/EntryPoint.json");
  const tmp = await new ContractFactory(epArt.abi, epArt.bytecode, funder).deploy();
  await tmp.waitForDeployment();
  await provider.send("hardhat_setCode", [EP, await provider.getCode(await tmp.getAddress())]);
  const ep = new Contract(EP, epArt.abi, bundlerEOA);

  const fArt = art("contracts/QuantumAccountFactory.sol/QuantumAccountFactory.json");
  const factory = await new ContractFactory(fArt.abi, fArt.bytecode, funder).deploy(EP);
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();

  // ---- stub bundler (JSON-RPC)
  const receipts = new Map<string, any>();
  const packOp = (op: any) => ({
    sender: op.sender, nonce: op.nonce,
    initCode: op.factory ? concat([op.factory, op.factoryData]) : "0x",
    callData: op.callData,
    accountGasLimits: zeroPadValue(toBeHex((BigInt(op.verificationGasLimit) << 128n) | BigInt(op.callGasLimit)), 32),
    preVerificationGas: op.preVerificationGas,
    gasFees: zeroPadValue(toBeHex((BigInt(op.maxPriorityFeePerGas) << 128n) | BigInt(op.maxFeePerGas)), 32),
    paymasterAndData: "0x",
    signature: op.signature,
  });
  const server = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const { id, method, params } = JSON.parse(raw);
      const reply = (result: any, error?: any) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id, result, error })); };
      try {
        if (method === "eth_estimateUserOperationGas") {
          return reply({ verificationGasLimit: toBeHex(params[0].factory ? 700_000 : 300_000), callGasLimit: toBeHex(120_000), preVerificationGas: toBeHex(60_000) });
        }
        if (method === "eth_sendUserOperation") {
          const packed = packOp(params[0]);
          const hash = await ep.getUserOpHash(packed);
          const tx = await ep.handleOps([packed], await bundlerEOA.getAddress());
          const r = await tx.wait();
          const ev = r.logs.map((l: any) => { try { return ep.interface.parseLog(l); } catch { return null; } })
            .find((e: any) => e?.name === "UserOperationEvent");
          receipts.set(hash, { success: ev?.args.success, receipt: { transactionHash: tx.hash } });
          return reply(hash);
        }
        if (method === "eth_getUserOperationReceipt") return reply(receipts.get(params[0]) ?? null);
        reply(null, { code: -32601, message: `stub: ${method}` });
      } catch (e: any) {
        reply(null, { code: -32000, message: e?.shortMessage ?? e?.message });
      }
    });
  });
  await new Promise<void>((r) => server.listen(4337, r));

  // ---- the app's real modules
  const { openNetwork, saveVault, unlockVault, newPhrase } = await import("../src/lib/vault");
  const { sendFromVault, readVault } = await import("../src/lib/userop");
  const { scan } = await import("../src/lib/scanner");
  const net = { key: "baseSepolia" as const, name: "Local", chainId: 31337, rpc: RPC, explorer: "", factory: factoryAddr, bundler: "http://127.0.0.1:4337", testnet: true };

  const phrase = newPhrase();
  await saveVault(phrase, "correct horse battery");
  const entropy = await unlockVault("correct horse battery");
  let t = Date.now();
  const session = await openNetwork(entropy, net);
  console.log(`vault ${session.address}  (keys ready in ${Date.now() - t} ms)`);
  t = Date.now();
  await openNetwork(entropy, net);
  console.log(`reopen from cache: ${Date.now() - t} ms`);

  await (await funder.sendTransaction({ to: session.address, value: parseEther("1") })).wait();
  const bob = Wallet.createRandom().address;
  const log = (m: string) => console.log("   ·", m);

  console.log("op 1: deploy + send 0.1 ETH");
  const r1 = await sendFromVault(session, [{ to: bob, value: parseEther("0.1"), data: "0x" }], { sponsor: false, onStatus: log });
  console.log("   leaf", r1.leaf, "tx", r1.txHash);

  console.log("op 2: batch of two transfers");
  const r2 = await sendFromVault(session, [
    { to: bob, value: parseEther("0.01"), data: "0x" },
    { to: bob, value: parseEther("0.02"), data: "0x" },
  ], { sponsor: false, onStatus: log });
  console.log("   leaf", r2.leaf);

  const st = await readVault(session);
  const bobBal = await provider.getBalance(bob);
  console.log(`bob has ${formatEther(bobBal)} ETH; vault nextLeaf=${st.nextLeaf}, keys left=${st.remaining}`);
  if (bobBal !== parseEther("0.13")) throw new Error("unexpected recipient balance");
  if (st.nextLeaf !== 2) throw new Error("unexpected leaf state");

  const s = await scan(session.address, net);
  console.log(`scanner on vault: ${s.exposure}`);
  if (s.exposure !== "quantum-safe") throw new Error("scanner should flag the vault as quantum-safe");
  const s2 = await scan(funderWallet.address, net);
  console.log(`scanner on funder EOA: ${s2.exposure} (${s2.txCount} txs)`);
  if (s2.exposure !== "exposed") throw new Error("scanner should flag a used EOA as exposed");

  // ---- security fixes (#1, #2, #3)
  const { userOpHashV07, packUserOp, vaultAddress, implementationOf } = await import("../src/lib/aa");
  const { checkUserOp } = await import("../api/_forward");
  const fac = new Contract(factoryAddr, fArt.abi, provider);
  const k0 = session.initialKey;
  const local = vaultAddress(factoryAddr, k0.root, k0.pubSeed, k0.height, 0n);
  const onchain: string = await fac.accountAddress(k0.root, k0.pubSeed, k0.height, 0);
  if (local !== onchain || local !== session.address) throw new Error("#2 local CREATE2 address mismatch");
  if ((await fac.accountImplementation()).toLowerCase() !== implementationOf(factoryAddr).toLowerCase()) throw new Error("#2 implementation mismatch");
  console.log("#2 vault address computed locally matches the factory ✓");

  const acct = new Interface(["function execute(address,uint256,bytes)", "function transfer(address,uint256)"]);
  const sample: any = {
    sender: session.address, nonce: "0x5", callData: acct.encodeFunctionData("execute", [bob, 1n, "0x"]),
    callGasLimit: "0x1d4c0", verificationGasLimit: "0x493e0", preVerificationGas: "0xea60",
    maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x5f5e100",
    paymaster: bob, paymasterVerificationGasLimit: "0x186a0", paymasterPostOpGasLimit: "0xc350", paymasterData: "0x1234",
    signature: "0xdead",
  };
  const want: string = await ep.getUserOpHash(packUserOp(sample));
  if (userOpHashV07(sample, EP, 31337) !== want) throw new Error("#1 local userOpHash mismatch");
  if (userOpHashV07(sample, EP, 8453) === want) throw new Error("#1 chain id not bound");
  console.log("#1 userOpHash computed locally matches EntryPoint (with paymaster fields) ✓");

  const cfg = { chainId: 31337, factory: factoryAddr, rpc: RPC };
  const expectPolicy = async (label: string, op: any, ok: boolean) => {
    const why = await checkUserOp(op, cfg, provider);
    if ((why === null) !== ok) throw new Error(`#3 policy wrong for: ${label} (${why})`);
    console.log(`#3 ${ok ? "sponsor" : "refuse "} ${label}${why ? ` (${why})` : ""} ✓`);
  };
  await expectPolicy("deployed QuantumVault", sample, true);
  await expectPolicy("ordinary wallet as sender", { ...sample, sender: await funder.getAddress() }, false);
  await expectPolicy("some other contract as sender", { ...sample, sender: factoryAddr }, false);
  await expectPolicy("non-execute callData", { ...sample, callData: acct.encodeFunctionData("transfer", [bob, 1n]) }, false);
  const fresh = Wallet.createRandom().address;
  const otherRoot = zeroPadValue("0x99", 32);
  const fd = new Interface(fArt.abi).encodeFunctionData("createAccount", [otherRoot, otherRoot, 10, 0]);
  const newVault = vaultAddress(factoryAddr, otherRoot, otherRoot, 10, 0n);
  await expectPolicy("new vault deployed by our factory", { ...sample, sender: newVault, factory: factoryAddr, factoryData: fd }, true);
  await expectPolicy("initCode from a different factory", { ...sample, sender: newVault, factory: fresh, factoryData: fd }, false);
  await expectPolicy("initCode not matching sender", { ...sample, sender: fresh, factory: factoryAddr, factoryData: fd }, false);

  console.log("E2E OK");
  server.close();
}

main().catch((e) => { console.error("E2E FAILED:", e?.shortMessage ?? e?.message ?? e); process.exit(1); });
