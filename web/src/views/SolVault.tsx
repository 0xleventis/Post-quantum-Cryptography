import { useEffect, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { Locked, Panel, Progress } from "./Vault";
import { SOLANA } from "../solana/config";
import { readSolHoldings, fmtUnits, parseUnits, type SolHolding } from "../solana/scanner";
import { PendingError, SolVault, solWithdraw, splTransfer, type SolVaultState } from "../solana/vault";

export function SolVaultView(props: {
  entropy: Uint8Array | null;
  setEntropy: (e: Uint8Array | null) => void;
  vault: SolVault | null;
  error: string;
  goMove: () => void;
}) {
  if (!props.entropy) return <Locked setEntropy={props.setEntropy} />;
  if (!props.vault) {
    return props.error
      ? <Panel title="Vault unavailable"><p className="error">{props.error}</p></Panel>
      : <Panel title="Preparing your keys"><p className="muted">Deriving your Solana one-time keys from your recovery phrase.</p><Progress /></Panel>;
  }
  return <SolDashboard vault={props.vault} onLock={() => props.setEntropy(null)} goMove={props.goMove} />;
}

function SolDashboard({ vault, onLock, goMove }: { vault: SolVault; onLock: () => void; goMove: () => void }) {
  const [st, setSt] = useState<SolVaultState | null>(null);
  const [holdings, setHoldings] = useState<SolHolding[]>([]);
  const [scanN, setScanN] = useState(0);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);

  async function refresh() {
    setErr("");
    try {
      const s = await vault.state(setScanN);
      setSt(s);
      if (s.initialized) setHoldings(await readSolHoldings(vault.pda));
    } catch (e: any) { setErr(e?.message ?? String(e)); }
  }
  useEffect(() => { refresh(); }, [vault]);

  if (err && !st) return <Panel title="Vault on Solana"><p className="error">{err}</p><button className="btn ghost" onClick={refresh}>Try again</button></Panel>;
  if (!st) return <Panel title="Vault on Solana"><p className="muted">{scanN ? `Finding your current key (checked ${scanN})` : "Reading your vault"}</p><Progress /></Panel>;

  if (!st.initialized) {
    return (
      <section className="panel">
        <div className="row between"><h1 className="title">Activate your Solana vault</h1><button className="btn ghost small" onClick={onLock}>Lock</button></div>
        <p className="lede">
          Your Solana vault activates with your first deposit. Connect Phantom, Solflare or Backpack in Move funds;
          activation and your SOL deposit happen in one transaction.
        </p>
        <p className="muted">
          The vault address appears here once it's active, so nothing can be sent to it before it's protected.
        </p>
        <button className="btn primary" onClick={goMove}>Activate from Move funds</button>
      </section>
    );
  }

  const spendable = BigInt(Math.max(0, st.lamports - st.rentExempt));
  return (
    <section className="panel">
      <div className="row between">
        <h1 className="title">Vault on Solana</h1>
        <button className="btn ghost small" onClick={onLock}>Lock</button>
      </div>
      <div className="addr">
        <span className="mono">{vault.address}</span>
        <button className="btn ghost small" onClick={() => { navigator.clipboard.writeText(vault.address); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
          {copied ? "Copied" : "Copy address"}
        </button>
        <a className="link" href={`${SOLANA.explorer}/account/${vault.address}`} target="_blank" rel="noreferrer">View on Solscan</a>
      </div>

      {st.pending && <Pending vault={vault} onDone={refresh} />}

      <dl className="facts">
        <div><dt>SOL</dt><dd><span className="mono">{fmtUnits(spendable, 9)}</span><span className="muted small">Plus {fmtUnits(BigInt(st.rentExempt), 9)} SOL kept to hold the vault open.</span></dd></div>
        <div><dt>One-time keys used</dt><dd>{st.child!.toLocaleString()}<span className="muted small">Every send uses a fresh key from your recovery phrase. There's no limit.</span></dd></div>
        {holdings.filter((h) => h.mint !== "native").length > 0 && (
          <div><dt>Tokens</dt><dd><ul className="holdings">{holdings.filter((h) => h.mint !== "native").map((h) => <li key={h.mint}><span className="mono">{h.display}</span> {h.symbol}</li>)}</ul></dd></div>
        )}
      </dl>

      {!st.pending && <SolSend vault={vault} st={st} holdings={holdings} spendable={spendable} onSent={refresh} />}
    </section>
  );
}

function Pending({ vault, onDone }: { vault: SolVault; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [err, setErr] = useState("");
  return (
    <div className="pending stack">
      <p>A transaction from this vault was signed but hasn't confirmed. Its one-time key can't sign anything else, so retry it to continue.</p>
      <button className="btn primary" disabled={busy} onClick={async () => {
        setBusy(true); setErr(""); setLog([]);
        try { await vault.retry((m) => setLog((l) => [...l, m])); onDone(); }
        catch (e: any) { setErr(e?.message ?? String(e)); } finally { setBusy(false); }
      }}>{busy ? "Retrying" : "Retry transaction"}</button>
      {log.length > 0 && <ol className="log">{log.map((l, i) => <li key={i}>{l}</li>)}</ol>}
      {err && <p className="error" role="alert">{err}</p>}
    </div>
  );
}

function SolSend({ vault, st, holdings, spendable, onSent }: {
  vault: SolVault; st: SolVaultState; holdings: SolHolding[]; spendable: bigint; onSent: () => void;
}) {
  const options: SolHolding[] = [
    { symbol: "SOL", mint: "native", raw: spendable, decimals: 9, display: fmtUnits(spendable, 9) },
    ...holdings.filter((h) => h.mint !== "native"),
  ];
  const [asset, setAsset] = useState("native");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const [done, setDone] = useState("");
  const h = options.find((o) => o.mint === asset) ?? options[0];

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setDone(""); setLog([]);
    let recipient: PublicKey;
    try { recipient = new PublicKey(to.trim()); } catch { setErr("Enter a valid Solana address."); return; }
    let raw: bigint;
    try { raw = parseUnits(amount, h.decimals); } catch (x: any) { setErr(x.message); return; }
    if (raw <= 0n) { setErr("Enter an amount above zero."); return; }
    if (raw > h.raw) { setErr("That's more than the vault holds."); return; }
    setBusy(true);
    try {
      setLog(["Checking the transfer"]);
      const inner = h.mint === "native" ? await solWithdraw(vault, st, recipient, raw) : await splTransfer(vault, h, recipient, raw);
      const sig = await vault.advance(inner, (m) => setLog((l) => [...l, m]));
      setDone(sig);
      onSent();
    } catch (x: any) {
      setErr(x?.message ?? String(x));
      if (x instanceof PendingError) onSent();
    } finally { setBusy(false); }
  }

  return (
    <form className="send stack" onSubmit={send}>
      <h2 className="subtitle">Send</h2>
      <div className="grid2">
        <label>Asset
          <select value={asset} onChange={(e) => setAsset(e.target.value)}>
            {options.map((o) => <option key={o.mint} value={o.mint}>{o.symbol} ({o.display})</option>)}
          </select>
        </label>
        <label>Amount
          <span className="with-action">
            <input inputMode="decimal" className="mono" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
            <button type="button" className="btn ghost small" onClick={() => setAmount(h.display)}>Max</button>
          </span>
        </label>
      </div>
      <label>Recipient<input className="mono" spellCheck={false} value={to} onChange={(e) => setTo(e.target.value)} placeholder="Solana address" /></label>
      <p className="muted small">Network fees are paid by the QuantumVault relayer. Tokens can only go to wallets that already hold an account for that token.</p>
      <button className="btn primary" disabled={busy}>{busy ? "Sending" : "Send"}</button>
      {log.length > 0 && <ol className="log" aria-live="polite">{log.map((l, i) => <li key={i}>{l}</li>)}</ol>}
      {err && <p className="error" role="alert">{err}</p>}
      {done && <p className="ok">Sent. <a className="link" href={`${SOLANA.explorer}/tx/${done}`} target="_blank" rel="noreferrer">View transaction</a></p>}
    </form>
  );
}
