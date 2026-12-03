export const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032"; // ERC-4337 v0.7
export const KEY_HEIGHT = 10; // 1,024 one-time keys per tree, then automatic rotation

export type NetKey = "base" | "baseSepolia";

export interface Net {
  key: NetKey;
  name: string;
  chainId: number;
  rpc: string;
  explorer: string;
  factory: string; // QuantumAccountFactory, empty until deployed
  bundler: string; // CDP endpoint, via our server-side proxy
  testnet: boolean;
}

const env: Record<string, string | undefined> = (import.meta as any).env ?? {};

export const NETWORKS: Record<NetKey, Net> = {
  base: {
    key: "base",
    name: "Base",
    chainId: 8453,
    rpc: env.VITE_BASE_RPC || "https://mainnet.base.org",
    explorer: "https://basescan.org",
    factory: env.VITE_FACTORY_BASE || "",
    bundler: env.VITE_BUNDLER_BASE || "/api/bundler?network=base",
    testnet: false,
  },
  baseSepolia: {
    key: "baseSepolia",
    name: "Base Sepolia",
    chainId: 84532,
    rpc: env.VITE_BASE_SEPOLIA_RPC || "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org",
    factory: env.VITE_FACTORY_BASE_SEPOLIA || "",
    bundler: env.VITE_BUNDLER_BASE_SEPOLIA || "/api/bundler?network=base-sepolia",
    testnet: true,
  },
};

export interface Token { symbol: string; address: string; }

/** Tokens checked by the scanner and offered for migration. Custom addresses can be added in the UI. */
export const TOKENS: Record<NetKey, Token[]> = {
  base: [
    { symbol: "USDC", address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
    { symbol: "WETH", address: "0x4200000000000000000000000000000000000006" },
    { symbol: "cbBTC", address: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf" },
    { symbol: "cbETH", address: "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22" },
    { symbol: "AERO", address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631" },
    { symbol: "DEGEN", address: "0x4ed4e862860bed51a9570b96d89af5e1b0efefed" },
    { symbol: "BNKR", address: "0x22af33fe49fd1fa80c7149773dde5890d3c76f3b" },
    { symbol: "DAI", address: "0x50c5725949a6f0c72e6c4a641f24049a917db0cb" },
  ],
  baseSepolia: [
    { symbol: "USDC", address: "0x036cbd53842c5426634e7929541ec2318f3dcf7e" },
  ],
};

export const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function transfer(address,uint256) returns (bool)",
];

export const ACCOUNT_ABI = [
  "function execute(address dest, uint256 value, bytes func)",
  "function executeBatch(address[] dest, uint256[] value, bytes[] func)",
  "function pqKey() view returns (bytes32 root, bytes32 pubSeed, uint32 nextLeaf, uint8 height)",
  "function remainingSignatures() view returns (uint256)",
];

export const FACTORY_ABI = [
  "function createAccount(bytes32 root, bytes32 pubSeed, uint8 height, uint256 salt) returns (address)",
  "function accountAddress(bytes32 root, bytes32 pubSeed, uint8 height, uint256 salt) view returns (address)",
];

export const ENTRYPOINT_ABI = [
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function getUserOpHash((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature) userOp) view returns (bytes32)",
];
