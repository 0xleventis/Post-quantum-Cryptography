import { Contract, JsonRpcProvider, formatUnits, getAddress, isAddress } from "ethers";
import { ACCOUNT_ABI, ERC20_ABI, TOKENS, type Net, type Token } from "./config";

export type Exposure =
  | "quantum-safe" // a QuantumVault: no ECDSA key at all
  | "exposed" // EOA that has signed a transaction: public key is on-chain
  | "dormant" // EOA that never sent anything: only a hash of the key is public
  | "delegated" // EIP-7702 EOA: the ECDSA key still controls it and has signed
  | "smart-wallet"; // other contract wallet: safety depends on its owner keys

export interface Holding { symbol: string; address: string | "native"; raw: bigint; decimals: number; display: string; }

export interface ScanResult {
  address: string;
  exposure: Exposure;
  txCount: number;
  holdings: Holding[];
  network: Net;
}

const providers = new Map<string, JsonRpcProvider>();
export function providerFor(net: Net) {
  let p = providers.get(net.key);
  if (!p) {
    p = new JsonRpcProvider(net.rpc, net.chainId, { staticNetwork: true, batchMaxCount: 20 });
    providers.set(net.key, p);
  }
  return p;
}

const trim = (s: string) => {
  const [i, f = ""] = s.split(".");
  const ft = f.slice(0, 6).replace(/0+$/, "");
  return ft ? `${i}.${ft}` : i;
};

export async function readHoldings(address: string, net: Net, extra: Token[] = []): Promise<Holding[]> {
  const provider = providerFor(net);
  const tokens = [...TOKENS[net.key], ...extra];
  const eth = await provider.getBalance(address);
  const results = await Promise.allSettled(
    tokens.map(async (t) => {
      const c = new Contract(t.address, ERC20_ABI, provider);
      const raw: bigint = await c.balanceOf(address);
      if (raw === 0n) return null;
      const decimals = Number(await c.decimals());
      let symbol = t.symbol;
      if (!symbol) symbol = String(await c.symbol()).slice(0, 12);
      return { symbol, address: t.address, raw, decimals, display: trim(formatUnits(raw, decimals)) } as Holding;
    }),
  );
  const out: Holding[] = [];
  if (eth > 0n) out.push({ symbol: "ETH", address: "native", raw: eth, decimals: 18, display: trim(formatUnits(eth, 18)) });
  for (const r of results) if (r.status === "fulfilled" && r.value) out.push(r.value);
  return out;
}

export async function scan(input: string, net: Net): Promise<ScanResult> {
  const trimmed = input.trim();
  if (!isAddress(trimmed)) throw new Error("That isn't a valid address. Paste a 0x… address of 42 characters.");
  const address = getAddress(trimmed.toLowerCase());
  const provider = providerFor(net);

  const [txCount, code] = await Promise.all([provider.getTransactionCount(address), provider.getCode(address)]);

  let exposure: Exposure;
  if (code === "0x") {
    exposure = txCount > 0 ? "exposed" : "dormant";
  } else if (code.toLowerCase().startsWith("0xef0100")) {
    exposure = "delegated";
  } else {
    try {
      const k = await new Contract(address, ACCOUNT_ABI, provider).pqKey();
      exposure = Number(k.height) > 0 ? "quantum-safe" : "smart-wallet";
    } catch {
      exposure = "smart-wallet";
    }
  }

  const holdings = await readHoldings(address, net);
  return { address, exposure, txCount, holdings, network: net };
}

export const VERDICT: Record<Exposure, { title: string; body: string; tone: "danger" | "caution" | "safe" }> = {
  exposed: {
    tone: "danger",
    title: "Public key exposed",
    body: "This wallet has signed transactions, so its public key is permanently on-chain. A large enough quantum computer could work out the private key from it and move everything.",
  },
  delegated: {
    tone: "danger",
    title: "Public key exposed (EIP-7702 account)",
    body: "This address delegates to smart-account code, but its original ECDSA key still controls it, and that key's public half is already on-chain.",
  },
  dormant: {
    tone: "caution",
    title: "Hidden for now",
    body: "This wallet has never sent a transaction, so only a hash of its public key is visible. The first transaction it sends will reveal the key.",
  },
  "smart-wallet": {
    tone: "caution",
    title: "Depends on the owner keys",
    body: "This is a smart contract wallet. Most are controlled by ECDSA or passkey (P-256) signers, which are also quantum-vulnerable once they have signed.",
  },
  "quantum-safe": {
    tone: "safe",
    title: "Quantum-safe vault",
    body: "This is a QuantumVault. It only accepts hash-based signatures, and there is no ECDSA key to attack.",
  },
};
