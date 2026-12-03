import { useEffect, useState } from "react";
import { NETWORKS, type NetKey } from "./lib/config";
import { openNetwork, type NetSession } from "./lib/vault";
import { ScanView } from "./views/Scan";
import { VaultView } from "./views/Vault";
import { MoveView } from "./views/Move";


type Tab = "scan" | "vault" | "move";
const IDLE_LOCK_MS = 10 * 60_000;
const TABS: { id: Tab; label: string }[] = [
  { id: "scan", label: "Scan" },
  { id: "vault", label: "Vault" },
  { id: "move", label: "Move funds" },
];

export default function App() {
  const [tab, setTab] = useState<Tab>("scan");
  const [netKey, setNetKey] = useState<NetKey>("base");
  const [entropy, setEntropy] = useState<Uint8Array | null>(null);
  const [sessions, setSessions] = useState<Partial<Record<NetKey, NetSession>>>({});
  const [opening, setOpening] = useState(false);
  const [sessionError, setSessionError] = useState("");
  const net = NETWORKS[netKey];

  // Open the signer for the current network whenever the vault is unlocked.
  useEffect(() => {
    if (!entropy) { setSessions({}); return; }
    if (sessions[netKey]) return;
    let live = true;
    setOpening(true); setSessionError("");
    openNetwork(entropy, net)
      .then((s) => live && setSessions((m) => ({ ...m, [netKey]: s })))
      .catch((e) => live && setSessionError(e?.message ?? String(e)))
      .finally(() => live && setOpening(false));
    return () => { live = false; };
  }, [entropy, netKey]);

  // #8: lock automatically after 10 minutes without interaction, so an unattended
  // unlocked tab doesn't keep the recovery phrase in memory.
  useEffect(() => {
    if (!entropy) return;
    let last = Date.now();
    const touch = () => { last = Date.now(); };
    const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
    events.forEach((e) => window.addEventListener(e, touch, { passive: true }));
    const timer = window.setInterval(() => { if (Date.now() - last > IDLE_LOCK_MS) setEntropy(null); }, 15_000);
    return () => { events.forEach((e) => window.removeEventListener(e, touch)); window.clearInterval(timer); };
  }, [entropy]);

  const session = sessions[netKey] ?? null;

  return (
    <div className="shell">
      <header className="bar">
        <a className="brand" href="#" onClick={(e) => { e.preventDefault(); setTab("scan"); }}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#8B6CFF" /><stop offset="1" stopColor="#9FE7FF" /></linearGradient></defs>
            <ellipse cx="12" cy="12" rx="10" ry="4" fill="none" stroke="url(#g)" strokeWidth="1.6" />
            <ellipse cx="12" cy="12" rx="10" ry="4" fill="none" stroke="url(#g)" strokeWidth="1.6" transform="rotate(60 12 12)" />
            <ellipse cx="12" cy="12" rx="10" ry="4" fill="none" stroke="url(#g)" strokeWidth="1.6" transform="rotate(-60 12 12)" />
            <circle cx="12" cy="12" r="1.8" fill="#ECEAF7" />
          </svg>
          QuantumVault
        </a>
        <nav aria-label="Sections">
          {TABS.map((t) => (
            <button key={t.id} className="tab" aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}>{t.label}</button>
          ))}
        </nav>
        <label className="net">
          <span className="sr-only">Network</span>
          <select value={netKey} onChange={(e) => setNetKey(e.target.value as NetKey)}>
            {Object.values(NETWORKS).map((n) => <option key={n.key} value={n.key}>{n.name}</option>)}
          </select>
        </label>
      </header>

      {!net.testnet && tab !== "scan" && (
        <p className="notice" role="note">
          beta stage
        </p>
      )}

      <main>
        {tab === "scan" && <ScanView key={netKey} net={net} onMove={() => setTab("move")} />}
        {tab === "vault" && (
          <VaultView net={net} entropy={entropy} setEntropy={setEntropy} session={session} sessionError={sessionError} opening={opening} />
        )}
        {tab === "move" && <MoveView net={net} session={session} goVault={() => setTab("vault")} />}
      </main>

      <footer className="foot">
        <p>
          Hash-based signatures (WOTS+ under a Merkle tree) verified on-chain by an ERC-4337 account on Base.
          Your recovery phrase never leaves this browser.{" "}
          <a className="link" href="https://github.com/0xLeventis/quantumvault" target="_blank" rel="noreferrer">Source code</a>
        </p>
      </footer>
    </div>
  );
}
