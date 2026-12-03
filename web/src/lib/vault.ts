/**
 * Vault session: recovery phrase, encrypted storage, the durable leaf ledger,
 * and the per-network signer.
 *
 * - The recovery phrase is 24 BIP-39 words (256 bits of entropy).
 * - Each network gets an independent key: seed = keccak("QV1/chain" ‖ entropy ‖ chainId),
 *   so a one-time key is never shared between Base and Base Sepolia.
 * - Entropy is stored only encrypted (PBKDF2-SHA256 600k → AES-256-GCM).
 * - The leaf ledger and public tree cache live in localStorage, keyed by the
 *   network's first-epoch root.
 */
import { generateMnemonic, mnemonicToEntropy, entropyToMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { keccak_256 } from "@noble/hashes/sha3";
import { Contract, hexlify } from "ethers";
import { QuantumSigner, enableFastHasher, type LeafLedger, type PQPublicKey } from "@sdk/pq";
import { FACTORY_ABI, KEY_HEIGHT, type Net } from "./config";
import { providerFor } from "./scanner";

const STORE = "qv:vault:v1";
const enc = new TextEncoder();

export const newPhrase = () => generateMnemonic(wordlist, 256);
export const isValidPhrase = (p: string) => validateMnemonic(normalize(p), wordlist);
export const normalize = (p: string) => p.trim().toLowerCase().split(/\s+/).join(" ");

interface Stored { salt: string; iv: string; ct: string; }

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(password: string, salt: Uint8Array) {
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 600_000, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export const hasStoredVault = () => !!localStorage.getItem(STORE);
export function forgetVault() { localStorage.removeItem(STORE); }

export async function saveVault(phrase: string, password: string) {
  const entropy = mnemonicToEntropy(normalize(phrase), wordlist);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, entropy));
  const s: Stored = { salt: b64(salt), iv: b64(iv), ct: b64(ct) };
  localStorage.setItem(STORE, JSON.stringify(s));
  return entropy;
}

export async function unlockVault(password: string): Promise<Uint8Array> {
  const raw = localStorage.getItem(STORE);
  if (!raw) throw new Error("No vault is saved in this browser.");
  const s = JSON.parse(raw) as Stored;
  try {
    const key = await deriveKey(password, unb64(s.salt));
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(s.iv) }, key, unb64(s.ct)));
  } catch {
    throw new Error("Wrong password.");
  }
}

export const phraseFromEntropy = (e: Uint8Array) => entropyToMnemonic(e, wordlist);

function chainSeed(entropy: Uint8Array, chainId: number) {
  const id = new Uint8Array(8);
  new DataView(id.buffer).setBigUint64(0, BigInt(chainId));
  const tag = enc.encode("QV1/chain");
  const buf = new Uint8Array(tag.length + entropy.length + 8);
  buf.set(tag); buf.set(entropy, tag.length); buf.set(id, tag.length + entropy.length);
  return keccak_256(buf);
}

/** localStorage-backed ledger. Writes are synchronous, so a reservation is durable before signing. */
class LocalLedger implements LeafLedger {
  constructor(private readonly id: string) {}
  private read(): { epoch: number; hw: Record<string, number> } {
    try { return JSON.parse(localStorage.getItem(this.id) || "") ; } catch { return { epoch: 0, hw: {} }; }
  }
  private write(v: { epoch: number; hw: Record<string, number> }) { localStorage.setItem(this.id, JSON.stringify(v)); }
  async getHighWater(e: number) { return this.read().hw[e] ?? -1; }
  async setHighWater(e: number, l: number) { const v = this.read(); v.hw[e] = Math.max(v.hw[e] ?? -1, l); this.write(v); }
  async getEpoch() { return this.read().epoch; }
  async setEpoch(e: number) { const v = this.read(); v.epoch = e; this.write(v); }
}

export interface NetSession {
  net: Net;
  signer: QuantumSigner;
  initialKey: PQPublicKey; // epoch-0 key: fixes the vault address
  address: string;
}

let fastHasher: Promise<void> | null = null;

/** Builds (or loads from cache) the key tree for a network and resolves the vault address. */
export async function openNetwork(entropy: Uint8Array, net: Net): Promise<NetSession> {
  if (!net.factory) throw new Error(`QuantumVault isn't deployed on ${net.name} yet.`);
  fastHasher ??= enableFastHasher();
  await fastHasher;
  await new Promise((r) => setTimeout(r, 30)); // let the UI paint the progress state

  const seed = chainSeed(entropy, net.chainId);
  const id = hexlify(keccak_256(seed)).slice(2, 18);
  const cache = {
    load: (e: number) => {
      try { return JSON.parse(localStorage.getItem(`qv:tree:${id}:${e}`) || "null") ?? undefined; } catch { return undefined; }
    },
    save: (e: number, levels: string[][]) => {
      try { localStorage.setItem(`qv:tree:${id}:${e}`, JSON.stringify(levels)); } catch { /* storage full: rebuild next time */ }
    },
  };
  const signer = new QuantumSigner(seed, new LocalLedger(`qv:ledger:${id}`), KEY_HEIGHT, cache);
  const initialKey = signer.tree(0).publicKey();
  const factory = new Contract(net.factory, FACTORY_ABI, providerFor(net));
  const address: string = await factory.accountAddress(initialKey.root, initialKey.pubSeed, initialKey.height, 0);
  return { net, signer, initialKey, address };
}
