import { useState } from "react";
import { Field } from "../components/Field";
import { scan, VERDICT } from "../lib/scanner";
import type { Net } from "../lib/config";

interface Model {
  address: string;
  tone: "danger" | "caution" | "safe";
  title: string;
  body: string;
  facts: { label: string; value: string }[];
  holdings: { display: string; symbol: string; key: string }[];
  safe: boolean;
}

async function scanEvm(input: string, net: Net): Promise<Model> {
  const r = await scan(input, net);
  const v = VERDICT[r.exposure];
  const pk = r.exposure === "exposed" || r.exposure === "delegated" ? "Visible on-chain"
    : r.exposure === "dormant" ? "Only its hash is public" : r.exposure === "quantum-safe" ? "No ECDSA key exists" : "Depends on the owners";
  return {
    address: r.address, ...v, safe: r.exposure === "quantum-safe",
    facts: [{ label: "Transactions sent", value: r.txCount.toLocaleString() }, { label: "Public key", value: pk }],
    holdings: r.holdings.map((h) => ({ display: h.display, symbol: h.symbol, key: h.symbol + h.address })),
  };
}

export function ScanView({ net, onMove }: { net: Net; onMove: () => void }) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [res, setRes] = useState<Model | null>(null);

  async function run(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setRes(null); setBusy(true);
    try { setRes(await scanEvm(input, net)); }
    catch (x: any) { setErr(x?.message ?? String(x)); }
    finally { setBusy(false); }
  }

  return (
    <section className="scan">
      <Field collapsed={!!res} tone={res?.tone ?? "idle"} busy={busy} />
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

        {res && (
          <div className={`verdict ${res.tone}`} aria-live="polite">
            <h2>{res.title}</h2>
            <p>{res.body}</p>
            <dl className="facts">
              <div><dt>Address</dt><dd className="mono">{res.address}</dd></div>
              {res.facts.map((f) => <div key={f.label}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}
              <div>
                <dt>Holdings at risk</dt>
                <dd>
                  {res.holdings.length === 0 ? "None of the tracked assets" : (
                    <ul className="holdings">
                      {res.holdings.map((h) => <li key={h.key}><span className="mono">{h.display}</span> {h.symbol}</li>)}
                    </ul>
                  )}
                </dd>
              </div>
            </dl>
            {!res.safe && <button className="btn primary" onClick={onMove}>Move funds to a quantum-safe vault</button>}
          </div>
        )}
      </div>
    </section>
  );
}
