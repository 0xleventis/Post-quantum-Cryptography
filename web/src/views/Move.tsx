import { useState } from "react";
import { formatUnits, parseUnits } from "ethers";
import type { Net } from "../lib/config";
import { readHoldings, type Holding } from "../lib/scanner";
import { connectWallet, gasReserve, moveToVault } from "../lib/migrate";
import type { NetSession } from "../lib/vault";

interface Row { h: Holding; on: boolean; amount: string; }

export function MoveView({ net, session, goVault }: { net: Net; session: NetSession | null; goVault: () => void }) {
  const [from, setFrom] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const [hashes, setHashes] = useState<string[] | null>(null);

  if (!session) {
    return (
      <section className="panel">
        <h1 className="title">Move funds into your vault</h1>
        <p className="lede">Unlock or create a vault on {net.name} first. That gives your funds somewhere quantum-safe to go.</p>
        <button className="btn primary" onClick={goVault}>Open vault</button>
      </section>
    );
  }

  async function connect() {
    setErr(""); setBusy(true);
    try {
      const a = await connectWallet(net);
      if (a.toLowerCase() === session!.address.toLowerCase()) throw new Error("That's the vault itself. Connect the old wallet you want to move funds out of.");
      setFrom(a);
      const hs = await readHoldings(a, net);
      const tokenCount = hs.filter((h) => h.address !== "native").length;
      const reserve = hs.some((h) => h.address === "native") ? await gasReserve(net, tokenCount) : 0n;
      setRows(hs.map((h) => {
        const max = h.address === "native" ? (h.raw > reserve ? h.raw - reserve : 0n) : h.raw;
        return { h, on: max > 0n, amount: formatUnits(max, h.decimals) };
      }));
    } catch (x: any) { setErr(x?.message ?? String(x)); } finally { setBusy(false); }
  }

  async function move() {
    setErr(""); setLog([]); setHashes(null); setBusy(true);
    try {
      const items = rows.filter((r) => r.on).map((r) => ({ holding: r.h, amount: parseUnits(r.amount || "0", r.h.decimals) }));
      for (const i of items) if (i.amount > i.holding.raw) throw new Error(`The ${i.holding.symbol} amount is more than the wallet holds.`);
      const hs = await moveToVault(net, from, session!.address, items, (m) => setLog((l) => [...l, m]));
      setHashes(hs);
    } catch (x: any) { setErr(x?.shortMessage ?? x?.message ?? String(x)); } finally { setBusy(false); }
  }

  const selected = rows.filter((r) => r.on).length;

  return (
    <section className="panel">
      <h1 className="title">Move funds into your vault</h1>
      <p className="lede">
        Connect the wallet you're moving away from. Its assets go to your vault at <span className="mono nowrap">{session.address.slice(0, 8)}…{session.address.slice(-6)}</span>, where no ECDSA key can move them.
      </p>

      {!from ? (
        <button className="btn primary" onClick={connect} disabled={busy}>{busy ? "Connecting" : "Connect old wallet"}</button>
      ) : (
        <div className="stack">
          <p className="muted">From <span className="mono">{from}</span></p>
          {rows.length === 0 ? <p className="muted">This wallet holds none of the tracked assets on {net.name}.</p> : (
            <table className="assets">
              <thead><tr><th scope="col"><span className="sr-only">Include</span></th><th scope="col">Asset</th><th scope="col">Balance</th><th scope="col">Amount to move</th></tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.h.address}>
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
          {rows.some((r) => r.h.address === "native") && <p className="muted small">A little ETH stays behind to pay for these transfers.</p>}
          <button className="btn primary" disabled={busy || selected === 0} onClick={move}>
            {busy ? "Moving" : `Move ${selected} ${selected === 1 ? "asset" : "assets"} to vault`}
          </button>
        </div>
      )}

      {log.length > 0 && <ol className="log" aria-live="polite">{log.map((l, i) => <li key={i}>{l}</li>)}</ol>}
      {err && <p className="error" role="alert">{err}</p>}
      {hashes && (
        <div className="ok stack">
          <p>Moved. Your funds are now in the vault.</p>
          {hashes.map((h) => <a key={h} className="link mono small" href={`${net.explorer}/tx/${h}`} target="_blank" rel="noreferrer">{h.slice(0, 22)}…</a>)}
          <p className="muted">Stop using the old wallet for anything valuable. Its public key stays on-chain forever.</p>
        </div>
      )}
    </section>
  );
}
