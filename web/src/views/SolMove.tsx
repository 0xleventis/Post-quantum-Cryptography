import { useState } from "react";
import type { PublicKey } from "@solana/web3.js";
import { SOLANA } from "../solana/config";
import { readSolHoldings, fmtUnits, parseUnits, type SolHolding } from "../solana/scanner";
import { connectSolWallet, moveToSolVault, solReserve } from "../solana/migrate";
import type { SolVault } from "../solana/vault";

interface Row { h: SolHolding; on: boolean; amount: string; }

export function SolMoveView({ vault, goVault }: { vault: SolVault | null; goVault: () => void }) {
  const [from, setFrom] = useState<PublicKey | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [needsInit, setNeedsInit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const [sigs, setSigs] = useState<string[] | null>(null);

  if (!vault) {
    return (
      <section className="panel">
        <h1 className="title">Move funds into your vault</h1>
        <p className="lede">Unlock or create your vault first. The same recovery phrase protects your Base and Solana vaults.</p>
        <button className="btn primary" onClick={goVault}>Open vault</button>
      </section>
    );
  }

  async function connect() {
    setErr(""); setBusy(true);
    try {
      const pk = await connectSolWallet();
      if (pk.equals(vault!.pda)) throw new Error("That's the vault itself. Connect the wallet you want to move funds out of.");
      setFrom(pk);
      const [hs, st] = await Promise.all([readSolHoldings(pk), vault!.state()]);
      setNeedsInit(!st.initialized);
      const tokens = hs.filter((h) => h.mint !== "native" && !h.frozen);
      const reserve = await solReserve(!st.initialized, tokens.length);
      setRows(hs.filter((h) => !h.frozen).map((h) => {
        const max = h.mint === "native" ? (h.raw > reserve ? h.raw - reserve : 0n) : h.raw;
        return { h, on: max > 0n, amount: fmtUnits(max, h.decimals) };
      }));
    } catch (x: any) { setErr(x?.message ?? String(x)); } finally { setBusy(false); }
  }

  async function move() {
    setErr(""); setLog([]); setSigs(null); setBusy(true);
    try {
      const items = rows.filter((r) => r.on).map((r) => ({ holding: r.h, amount: parseUnits(r.amount || "0", r.h.decimals) }));
      for (const i of items) if (i.amount > i.holding.raw) throw new Error(`The ${i.holding.symbol} amount is more than the wallet holds.`);
      if (needsInit && !items.some((i) => i.holding.mint === "native" && i.amount > 0n)) {
        throw new Error("Include some SOL: activating the vault needs a SOL deposit in the same transaction.");
      }
      const r = await moveToSolVault(vault!, from!, items, (m) => setLog((l) => [...l, m]));
      setSigs(r.signatures);
    } catch (x: any) { setErr(x?.message ?? String(x)); } finally { setBusy(false); }
  }

  const selected = rows.filter((r) => r.on).length;
  return (
    <section className="panel">
      <h1 className="title">Move funds into your vault</h1>
      <p className="lede">
        Connect the Solana wallet you're moving away from. Its SOL and tokens go to your WinterWallet vault, which only
        moves funds with a hash-based signature.
      </p>
      {!from ? (
        <button className="btn primary" onClick={connect} disabled={busy}>{busy ? "Connecting" : "Connect Solana wallet"}</button>
      ) : (
        <div className="stack">
          <p className="muted">From <span className="mono">{from.toBase58()}</span></p>
          {needsInit && <p className="note">This first move also activates your vault. Activation and the SOL deposit go in one transaction, so if anything goes wrong, nothing moves.</p>}
          {rows.length === 0 ? <p className="muted">This wallet has no SOL or tokens.</p> : (
            <table className="assets">
              <thead><tr><th scope="col"><span className="sr-only">Include</span></th><th scope="col">Asset</th><th scope="col">Balance</th><th scope="col">Amount to move</th></tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={String(r.h.mint)}>
                    <td><input type="checkbox" aria-label={`Move ${r.h.symbol}`} checked={r.on} onChange={(e) => setRows(rows.map((x, j) => j === i ? { ...x, on: e.target.checked } : x))} /></td>
                    <td>{r.h.symbol}</td>
                    <td className="mono">{r.h.display}</td>
                    <td><input className="mono" inputMode="decimal" aria-label={`${r.h.symbol} amount`} value={r.amount} disabled={!r.on}
                      onChange={(e) => setRows(rows.map((x, j) => j === i ? { ...x, amount: e.target.value } : x))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted small">A little SOL stays behind for fees{needsInit ? ", the vault account" : ""} and new token accounts.</p>
          <button className="btn primary" disabled={busy || selected === 0} onClick={move}>
            {busy ? "Moving" : needsInit ? `Activate vault and move ${selected} ${selected === 1 ? "asset" : "assets"}` : `Move ${selected} ${selected === 1 ? "asset" : "assets"} to vault`}
          </button>
        </div>
      )}
      {log.length > 0 && <ol className="log" aria-live="polite">{log.map((l, i) => <li key={i}>{l}</li>)}</ol>}
      {err && <p className="error" role="alert">{err}</p>}
      {sigs && (
        <div className="ok stack">
          <p>Moved. Your funds are now in the vault.</p>
          {sigs.map((s) => <a key={s} className="link mono small" href={`${SOLANA.explorer}/tx/${s}`} target="_blank" rel="noreferrer">{s.slice(0, 22)}…</a>)}
          <p className="muted">Stop using the old wallet for anything valuable. Its address is its public key, so the exposure is permanent.</p>
        </div>
      )}
    </section>
  );
}
