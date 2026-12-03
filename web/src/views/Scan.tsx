import { useState } from "react";
import { Field } from "../components/Field";
import { scan, VERDICT, type ScanResult } from "../lib/scanner";
import type { Net } from "../lib/config";

export function ScanView({ net, onMove }: { net: Net; onMove: () => void }) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [res, setRes] = useState<ScanResult | null>(null);

  async function run(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setRes(null); setBusy(true);
    try { setRes(await scan(input, net)); }
    catch (x: any) { setErr(x?.message ?? String(x)); }
    finally { setBusy(false); }
  }

  const v = res ? VERDICT[res.exposure] : null;
  const pkVisible = res && (res.exposure === "exposed" || res.exposure === "delegated");

  return (
    <section className="scan">
      <Field collapsed={!!res} tone={v?.tone ?? "idle"} busy={busy} />
      <div className="scan-inner">
        <h1 className="display">Has your wallet already shown its public&nbsp;key?</h1>
        <p className="lede">
          Every address that has sent a transaction on {net.name} has published its public key. Today that's
          harmless. A large quantum computer could turn it into the private key.
        </p>

        <form className="probe" onSubmit={run}>
          <label htmlFor="addr" className="sr-only">Wallet address</label>
          <input
            id="addr" className="mono" spellCheck={false} autoComplete="off"
            placeholder="0x… paste any Base address"
            value={input} onChange={(e) => setInput(e.target.value)}
          />
          <button className="btn primary" disabled={busy || !input.trim()}>{busy ? "Scanning" : "Scan"}</button>
        </form>
        {err && <p className="error" role="alert">{err}</p>}

        {res && v && (
          <div className={`verdict ${v.tone}`} aria-live="polite">
            <h2>{v.title}</h2>
            <p>{v.body}</p>
            <dl className="facts">
              <div><dt>Address</dt><dd className="mono">{res.address}</dd></div>
              <div><dt>Transactions sent</dt><dd>{res.txCount.toLocaleString()}</dd></div>
              <div><dt>Public key</dt><dd>{pkVisible ? "Visible on-chain" : res.exposure === "dormant" ? "Only its hash is public" : res.exposure === "quantum-safe" ? "No ECDSA key exists" : "Depends on the owners"}</dd></div>
              <div>
                <dt>Holdings at risk</dt>
                <dd>
                  {res.holdings.length === 0 ? "None of the tracked assets" : (
                    <ul className="holdings">
                      {res.holdings.map((h) => <li key={h.symbol + h.address}><span className="mono">{h.display}</span> {h.symbol}</li>)}
                    </ul>
                  )}
                </dd>
              </div>
            </dl>
            {res.exposure !== "quantum-safe" && (
              <button className="btn primary" onClick={onMove}>Move funds to a quantum-safe vault</button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
