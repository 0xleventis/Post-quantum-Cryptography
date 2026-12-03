/**
 * Moves assets from a connected (ECDSA) wallet into the vault.
 * Uses one EIP-5792 batch (wallet_sendCalls) when the wallet supports it,
 * otherwise one transaction per asset.
 */
import { BrowserProvider, Interface, toBeHex, type Eip1193Provider } from "ethers";
import { ERC20_ABI, type Net } from "./config";
import type { Holding } from "./scanner";

declare global { interface Window { ethereum?: Eip1193Provider & { request: (a: { method: string; params?: unknown[] }) => Promise<any> } } }

const erc20 = new Interface(ERC20_ABI);

export async function connectWallet(net: Net) {
  const eth = window.ethereum;
  if (!eth) throw new Error("No browser wallet found. Install or open a wallet extension, then try again.");
  const [address] = await eth.request({ method: "eth_requestAccounts" });
  const chainHex = toBeHex(net.chainId);
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainHex }] });
  } catch (e: any) {
    if (e?.code === 4902) {
      await eth.request({ method: "wallet_addEthereumChain", params: [{
        chainId: chainHex, chainName: net.name, rpcUrls: [net.rpc],
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, blockExplorerUrls: [net.explorer],
      }] });
    } else throw e;
  }
  return address as string;
}

export interface MoveItem { holding: Holding; amount: bigint; }

/** ETH to leave behind so the old wallet can pay for the migration itself. */
export async function gasReserve(net: Net, tokenCount: number): Promise<bigint> {
  const p = new BrowserProvider(window.ethereum!, net.chainId);
  const fee = await p.getFeeData();
  const perGas = fee.maxFeePerGas ?? fee.gasPrice ?? 100_000_000n;
  const gas = 21_000n + 70_000n * BigInt(tokenCount);
  const reserve = perGas * gas * 3n;
  const floor = 50_000_000_000_000n; // 0.00005 ETH, covers Base's L1 data fee
  return reserve > floor ? reserve : floor;
}

export async function moveToVault(
  net: Net, from: string, vault: string, items: MoveItem[], onStatus: (m: string) => void,
): Promise<string[]> {
  const eth = window.ethereum!;
  // Tokens first, ETH last, so gas money is still there for the token transfers.
  const ordered = [...items.filter((i) => i.holding.address !== "native"), ...items.filter((i) => i.holding.address === "native")];
  const calls = ordered.filter((i) => i.amount > 0n).map((i) =>
    i.holding.address === "native"
      ? { to: vault, value: toBeHex(i.amount), data: "0x" }
      : { to: i.holding.address, value: "0x0", data: erc20.encodeFunctionData("transfer", [vault, i.amount]) },
  );
  if (calls.length === 0) throw new Error("Pick at least one asset with an amount above zero.");

  // 1) Try a single batched approval (EIP-5792).
  try {
    onStatus("Confirm the batch in your wallet");
    const res = await eth.request({
      method: "wallet_sendCalls",
      params: [{ version: "2.0.0", from, chainId: toBeHex(net.chainId), atomicRequired: false, calls }],
    });
    const id = typeof res === "string" ? res : res?.id;
    onStatus("Waiting for the batch to confirm");
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const st = await eth.request({ method: "wallet_getCallsStatus", params: [id] }).catch(() => null);
      const code = st?.status;
      if (code === 200 || code === "CONFIRMED") return (st.receipts ?? []).map((r: any) => r.transactionHash);
      if (typeof code === "number" && code >= 400) throw new Error("The wallet reported the batch as failed.");
    }
    return [];
  } catch (e: any) {
    const unsupported = e?.code === 4200 || e?.code === -32601 || /not supported|unsupported|does not exist|method not found/i.test(e?.message ?? "");
    if (!unsupported) throw e;
  }

  // 2) Fallback: one transaction per asset.
  const signer = await new BrowserProvider(eth, net.chainId).getSigner(from);
  const hashes: string[] = [];
  for (let i = 0; i < calls.length; i++) {
    onStatus(`Confirm transfer ${i + 1} of ${calls.length} in your wallet`);
    const tx = await signer.sendTransaction({ to: calls[i].to, value: BigInt(calls[i].value), data: calls[i].data });
    onStatus(`Waiting for transfer ${i + 1} of ${calls.length}`);
    await tx.wait();
    hashes.push(tx.hash);
  }
  return hashes;
}
