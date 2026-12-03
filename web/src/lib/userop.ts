/**
 * Builds, signs and submits ERC-4337 v0.7 UserOperations for a QuantumVault
 * through the CDP bundler (+ optional CDP paymaster, ERC-7677).
 */
import { Contract, Interface, toBeHex, type BigNumberish } from "ethers";
import { packUserOp, userOpHashV07 } from "./aa";
import { QuantumSigner } from "@sdk/pq";
import { ACCOUNT_ABI, ENTRYPOINT, ENTRYPOINT_ABI, FACTORY_ABI, type Net } from "./config";
import { providerFor } from "./scanner";
import type { NetSession } from "./vault";

export interface Call { to: string; value: bigint; data: string; }

export interface VaultState {
  deployed: boolean;
  root: string;
  pubSeed: string;
  nextLeaf: number;
  height: number;
  remaining: number;
  balance: bigint;
}

const hex = (v: BigNumberish) => toBeHex(v);
const accountIface = new Interface(ACCOUNT_ABI);
const factoryIface = new Interface(FACTORY_ABI);

let rpcId = 1;
async function bundlerRpc<T = any>(net: Net, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(net.bundler, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
  });
  const j = await res.json().catch(() => null);
  if (!j) throw new Error(`Bundler returned HTTP ${res.status}.`);
  if (j.error) throw new Error(j.error.message || `Bundler error ${j.error.code}`);
  return j.result as T;
}

export async function readVault(s: NetSession): Promise<VaultState> {
  const p = providerFor(s.net);
  const [code, balance] = await Promise.all([p.getCode(s.address), p.getBalance(s.address)]);
  if (code === "0x") {
    return { deployed: false, root: s.initialKey.root, pubSeed: s.initialKey.pubSeed, nextLeaf: 0, height: s.initialKey.height,
      remaining: 1 << s.initialKey.height, balance };
  }
  const k = await new Contract(s.address, ACCOUNT_ABI, p).pqKey();
  const height = Number(k.height);
  const nextLeaf = Number(k.nextLeaf);
  return { deployed: true, root: k.root, pubSeed: k.pubSeed, nextLeaf, height, remaining: (1 << height) - nextLeaf, balance };
}

export type Status = (msg: string) => void;

type SendResult = { userOpHash: string; txHash?: string; leaf: number; rotated: boolean };

/**
 * #7: only one tab/window may sign for a vault at a time, so two tabs can never
 * reserve the same one-time key. Uses the Web Locks API where available.
 */
export function sendFromVault(s: NetSession, calls: Call[], opts: { sponsor: boolean; onStatus: Status }): Promise<SendResult> {
  const locks = (globalThis as any).navigator?.locks;
  if (!locks) return sendUnlocked(s, calls, opts);
  return locks.request(`qv-sign-${s.net.chainId}-${s.address.toLowerCase()}`, { ifAvailable: true }, (lock: unknown) => {
    if (!lock) throw new Error("Another tab is signing from this vault. Finish there first.");
    return sendUnlocked(s, calls, opts);
  });
}

async function sendUnlocked(
  s: NetSession,
  calls: Call[],
  opts: { sponsor: boolean; onStatus: Status },
): Promise<SendResult> {
  const { net } = s;
  const p = providerFor(net);
  const ep = new Contract(ENTRYPOINT, ENTRYPOINT_ABI, p);
  const chainIdHex = hex(net.chainId);
  const say = opts.onStatus;

  say("Reading vault state");
  const st = await readVault(s);
  const callData = calls.length === 1
    ? accountIface.encodeFunctionData("execute", [calls[0].to, calls[0].value, calls[0].data])
    : accountIface.encodeFunctionData("executeBatch", [calls.map((c) => c.to), calls.map((c) => c.value), calls.map((c) => c.data)]);

  const [nonce, block, prio] = await Promise.all([
    ep.getNonce(s.address, 0),
    p.getBlock("latest"),
    p.send("eth_maxPriorityFeePerGas", []).then(BigInt).catch(() => 1_000_000n),
  ]);
  const base = block?.baseFeePerGas ?? 10_000_000n;

  const op: any = {
    sender: s.address,
    nonce: hex(nonce),
    callData,
    maxFeePerGas: hex(base * 2n + prio),
    maxPriorityFeePerGas: hex(prio),
    callGasLimit: "0x0",
    verificationGasLimit: "0x0",
    preVerificationGas: "0x0",
    signature: QuantumSigner.dummySignature(st.height, st.nextLeaf),
  };
  if (!st.deployed) {
    op.factory = net.factory;
    op.factoryData = factoryIface.encodeFunctionData("createAccount",
      [s.initialKey.root, s.initialKey.pubSeed, s.initialKey.height, 0]);
  }

  let stubFinal = false;
  if (opts.sponsor) {
    say("Requesting gas sponsorship");
    const stub = await bundlerRpc(net, "pm_getPaymasterStubData", [op, ENTRYPOINT, chainIdHex, {}]);
    Object.assign(op, {
      paymaster: stub.paymaster,
      paymasterData: stub.paymasterData,
      paymasterVerificationGasLimit: stub.paymasterVerificationGasLimit ?? "0x0",
      paymasterPostOpGasLimit: stub.paymasterPostOpGasLimit ?? "0x0",
    });
    stubFinal = !!stub.isFinal;
  }

  say("Estimating gas");
  const est = await bundlerRpc(net, "eth_estimateUserOperationGas", [op, ENTRYPOINT]);
  // +60k: the dummy signature fails at the root check, so it skips the leaf / key-rotation storage writes.
  op.verificationGasLimit = hex(BigInt(est.verificationGasLimit) + 60_000n);
  op.callGasLimit = hex((BigInt(est.callGasLimit) * 12n) / 10n);
  op.preVerificationGas = hex((BigInt(est.preVerificationGas) * 11n) / 10n);
  if (op.paymaster && est.paymasterVerificationGasLimit) op.paymasterVerificationGasLimit = est.paymasterVerificationGasLimit;

  if (opts.sponsor && !stubFinal) {
    const pd = await bundlerRpc(net, "pm_getPaymasterData", [op, ENTRYPOINT, chainIdHex, {}]);
    op.paymaster = pd.paymaster;
    op.paymasterData = pd.paymasterData;
  }
  if (!opts.sponsor) {
    const need = (BigInt(op.verificationGasLimit) + BigInt(op.callGasLimit) + BigInt(op.preVerificationGas)) * BigInt(op.maxFeePerGas);
    const value = calls.reduce((a, c) => a + c.value, 0n);
    if (st.balance < need + value) {
      throw new Error("Not enough ETH in the vault to cover this amount plus gas. Lower the amount or turn on gas sponsorship.");
    }
  }

  // #1: the hash we sign is computed locally from the op we built, with the pinned
  // EntryPoint and chain id. The RPC's answer is only a cross-check.
  const userOpHashForSig = userOpHashV07(op, ENTRYPOINT, net.chainId);
  const rpcHash: string = await ep.getUserOpHash(packUserOp(op)).catch(() => userOpHashForSig);
  if (rpcHash.toLowerCase() !== userOpHashForSig.toLowerCase()) {
    throw new Error("The network returned an unexpected transaction hash, so nothing was signed. Check the RPC endpoint.");
  }
  say("Signing with a one-time quantum-safe key");
  const sig = await s.signer.signUserOpHash(userOpHashForSig, { root: st.root, nextLeaf: st.nextLeaf, pubSeed: st.pubSeed });
  op.signature = sig.signature;

  say("Submitting");
  const userOpHash: string = await bundlerRpc(net, "eth_sendUserOperation", [op, ENTRYPOINT]);

  say("Waiting for confirmation");
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const rcpt = await bundlerRpc(net, "eth_getUserOperationReceipt", [userOpHash]).catch(() => null);
    if (rcpt) {
      if (rcpt.success === false) throw new Error("The transaction was included but reverted. Check the recipient and amount.");
      return { userOpHash, txHash: rcpt.receipt?.transactionHash, leaf: sig.leaf, rotated: !!sig.rotatedTo };
    }
  }
  return { userOpHash, leaf: sig.leaf, rotated: !!sig.rotatedTo };
}
