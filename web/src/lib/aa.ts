/**
 * ERC-4337 v0.7 math computed locally, so nothing security-critical depends on
 * what an RPC endpoint says. Shared by the browser app and the server proxy.
 */
import {
  AbiCoder, Interface, concat, getAddress, getCreate2Address, getCreateAddress, keccak256, toBeHex, zeroPadValue,
} from "ethers";
import { ERC1967_PROXY_CREATION_CODE } from "./proxyInitcode";

const abi = AbiCoder.defaultAbiCoder();

export const ACCOUNT_IFACE = new Interface([
  "function initialize(bytes32 root, bytes32 pubSeed, uint8 height)",
  "function execute(address dest, uint256 value, bytes func)",
  "function executeBatch(address[] dest, uint256[] value, bytes[] func)",
]);
export const FACTORY_IFACE = new Interface([
  "function createAccount(bytes32 root, bytes32 pubSeed, uint8 height, uint256 salt) returns (address)",
]);
export const EXECUTE_SELECTORS = new Set([
  ACCOUNT_IFACE.getFunction("execute")!.selector,
  ACCOUNT_IFACE.getFunction("executeBatch")!.selector,
]);
export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** Unpacked v0.7 UserOperation as sent over JSON-RPC (hex strings or bigints). */
export interface RpcUserOp {
  sender: string; nonce: string | bigint;
  factory?: string | null; factoryData?: string | null;
  callData: string;
  callGasLimit: string | bigint; verificationGasLimit: string | bigint; preVerificationGas: string | bigint;
  maxFeePerGas: string | bigint; maxPriorityFeePerGas: string | bigint;
  paymaster?: string | null; paymasterVerificationGasLimit?: string | bigint | null;
  paymasterPostOpGasLimit?: string | bigint | null; paymasterData?: string | null;
  signature: string;
}

const two128 = (hi: bigint, lo: bigint) => zeroPadValue(toBeHex((hi << 128n) | lo), 32);

export function packUserOp(op: RpcUserOp) {
  const initCode = op.factory ? concat([op.factory, op.factoryData ?? "0x"]) : "0x";
  const paymasterAndData = op.paymaster
    ? concat([op.paymaster, zeroPadValue(toBeHex(BigInt(op.paymasterVerificationGasLimit ?? 0)), 16),
      zeroPadValue(toBeHex(BigInt(op.paymasterPostOpGasLimit ?? 0)), 16), op.paymasterData ?? "0x"])
    : "0x";
  return {
    sender: op.sender,
    nonce: BigInt(op.nonce),
    initCode,
    callData: op.callData,
    accountGasLimits: two128(BigInt(op.verificationGasLimit), BigInt(op.callGasLimit)),
    preVerificationGas: BigInt(op.preVerificationGas),
    gasFees: two128(BigInt(op.maxPriorityFeePerGas), BigInt(op.maxFeePerGas)),
    paymasterAndData,
    signature: op.signature,
  };
}

/** EntryPoint v0.7 `getUserOpHash`: keccak(abi.encode(keccak(encode(op)), entryPoint, chainId)). */
export function userOpHashV07(op: RpcUserOp, entryPoint: string, chainId: number | bigint): string {
  const p = packUserOp(op);
  const inner = keccak256(abi.encode(
    ["address", "uint256", "bytes32", "bytes32", "bytes32", "uint256", "bytes32", "bytes32"],
    [p.sender, p.nonce, keccak256(p.initCode), keccak256(p.callData), p.accountGasLimits, p.preVerificationGas, p.gasFees, keccak256(p.paymasterAndData)],
  ));
  return keccak256(abi.encode(["bytes32", "address", "uint256"], [inner, entryPoint, BigInt(chainId)]));
}

/** The factory deploys the implementation in its constructor: its first CREATE (contract nonce 1). */
export const implementationOf = (factory: string) => getCreateAddress({ from: factory, nonce: 1 });

/** Mirror of QuantumAccountFactory.accountAddress. */
export function vaultAddress(factory: string, root: string, pubSeed: string, height: number, salt: bigint = 0n): string {
  const impl = implementationOf(factory);
  const initData = ACCOUNT_IFACE.encodeFunctionData("initialize", [root, pubSeed, height]);
  const initCode = concat([ERC1967_PROXY_CREATION_CODE, abi.encode(["address", "bytes"], [impl, initData])]);
  const s = keccak256(abi.encode(["bytes32", "bytes32", "uint8", "uint256"], [root, pubSeed, height, salt]));
  return getAddress(getCreate2Address(factory, s, keccak256(initCode)));
}

/** Decodes a factoryData blob if it is our createAccount call. */
export function decodeCreateAccount(factoryData: string) {
  try {
    const d = FACTORY_IFACE.decodeFunctionData("createAccount", factoryData);
    return { root: d[0] as string, pubSeed: d[1] as string, height: Number(d[2]), salt: BigInt(d[3]) };
  } catch { return null; }
}
