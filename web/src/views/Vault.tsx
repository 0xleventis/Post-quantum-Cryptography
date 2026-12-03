import { useEffect, useMemo, useState } from "react";
import { Interface, formatEther, getAddress, isAddress, parseUnits } from "ethers";
import { ERC20_ABI, type Net } from "../lib/config";
import { hasStoredVault, isValidPhrase, newPhrase, normalize, saveVault, unlockVault, type NetSession } from "../lib/vault";
import { readVault, sendFromVault, type VaultState } from "../lib/userop";
import { readHoldings, type Holding } from "../lib/scanner";

const erc20 = new Interface(ERC20_ABI);

type Mode = "start" | "create" | "restore";

export function VaultView(props: {
  net: Net;
  entropy: Uint8Array | null;
  setEntropy: (e: Uint8Array | null) => void;
  session: NetSession | null;
  sessionError: string;
  opening: boolean;
}) {
  const { net, entropy, session } = props;
  if (!entropy) return <Locked {...props} />;
  if (props.opening) return <Panel title="Preparing your keys"><p className="muted">Generating 1,024 one-time signing keys for {net.name}. This takes a couple of seconds the first time, then it's cached.</p><Progress /></Panel>;
  if (!session) return <Panel title="Vault unavailable"><p className="error">{props.sessionError || "Something went wrong opening the vault."}</p><p className="muted">Switch to another network, or deploy the factory and set its address in the app config.</p></Panel>;
  return <Dashboard session={session} onLock={() => props.setEntropy(null)} />;
}

export function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="panel"><h1 className="title">{title}</h1>{children}</section>;
}
export const Progress = () => <div className="progress" role="progressbar" aria-label="Working"><span /></div>;

/* ------------------------------------------------------------------ locked / create / restore */

export function Locked({ setEntropy }: { setEntropy: (e: Uint8Array) => void }) {
  const stored = hasStoredVault();
  const [mode, setMode] = useState<Mode>("start");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  if (mode === "create") return <Create onDone={setEntropy} onCancel={() => setMode("start")} />;
  if (mode === "restore") return <Restore onDone={setEntropy} onCancel={() => setMode("start")} />;

  async function unlock(e: React.FormEvent) {
    e.preventDefault(); setErr(""); setBusy(true);
    try { setEntropy(await unlockVault(pw)); } catch (x: any) { setErr(x.message); } finally { setBusy(false); }
  }

  return (
    <section className="panel">
      <h1 className="title">Your quantum-safe vault</h1>
      <p className="lede">
        A smart account on Base that only accepts hash-based signatures. It has no ECDSA key, so there is nothing
        for a quantum computer to break.
      </p>
      {stored ? (
        <form className="stack" onSubmit={unlock}>
          <label>Password
            <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
          </label>
          {err && <p className="error" role="alert">{err}</p>}
          <div className="row">
            <button className="btn primary" disabled={busy || !pw}>{busy ? "Unlocking" : "Unlock vault"}</button>
            <button type="button" className="btn ghost" onClick={() => setMode("restore")}>Restore a different vault</button>
          </div>
        </form>
      ) : (
        <div className="row">
          <button className="btn primary" onClick={() => setMode("create")}>Create vault</button>
          <button className="btn ghost" onClick={() => setMode("restore")}>Restore from recovery phrase</button>
        </div>
      )}
    </section>
  );
}

function PasswordStep({ onSubmit, busy }: { onSubmit: (pw: string) => void; busy: boolean }) {
  const [a, setA] = useState(""); const [b, setB] = useState("");
  const ok = a.length >= 10 && a === b;
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok) onSubmit(a); }}>
      <p className="muted">This password encrypts the vault in this browser only. Your recovery phrase is what actually restores it.</p>
      <label>Password (10+ characters)<input type="password" autoComplete="new-password" value={a} onChange={(e) => setA(e.target.value)} /></label>
      <label>Repeat password<input type="password" autoComplete="new-password" value={b} onChange={(e) => setB(e.target.value)} /></label>
      {b && a !== b && <p className="error">The passwords don't match.</p>}
      <button className="btn primary" disabled={!ok || busy}>{busy ? "Encrypting" : "Save vault"}</button>
    </form>
  );
}

function Create({ onDone, onCancel }: { onDone: (e: Uint8Array) => void; onCancel: () => void }) {
  const phrase = useMemo(() => newPhrase(), []);
  const words = phrase.split(" ");
  const checks = useMemo(() => {
    const idx = new Set<number>();
    while (idx.size < 3) idx.add(crypto.getRandomValues(new Uint32Array(1))[0] % 24);
    return [...idx].sort((x, y) => x - y);
  }, []);
  const [step, setStep] = useState(1);
  const [wrote, setWrote] = useState(false);
  const [answers, setAnswers] = useState<string[]>(["", "", ""]);
  const [busy, setBusy] = useState(false);
  const confirmed = checks.every((i, k) => answers[k].trim().toLowerCase() === words[i]);

  return (
    <section className="panel">
      <ol className="steps" aria-label="Create vault">
        {["Write down your recovery phrase", "Confirm it", "Set a password"].map((s, i) => (
          <li key={s} aria-current={step === i + 1 ? "step" : undefined} className={step > i + 1 ? "done" : ""}>{s}</li>
        ))}
      </ol>

      {step === 1 && (
        <div className="stack">
          <p className="lede">These 24 words are the only way to recover your vault. Write them on paper, in order. Don't screenshot them or store them online.</p>
          <ol className="phrase">{words.map((w, i) => <li key={i}><span className="mono">{w}</span></li>)}</ol>
          <label className="check"><input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} /> I wrote all 24 words down</label>
          <div className="row">
            <button className="btn primary" disabled={!wrote} onClick={() => setStep(2)}>Continue</button>
            <button className="btn ghost" onClick={onCancel}>Cancel</button>
          </div>
        </div>
      )}

      {step === 2 && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (confirmed) setStep(3); }}>
          <p className="lede">Type the words at these positions.</p>
          {checks.map((i, k) => (
            <label key={i}>Word {i + 1}
              <input className="mono" autoComplete="off" spellCheck={false} value={answers[k]}
                onChange={(e) => setAnswers(answers.map((a, j) => (j === k ? e.target.value : a)))} />
            </label>
          ))}
          <div className="row">
            <button className="btn primary" disabled={!confirmed}>Confirm</button>
            <button type="button" className="btn ghost" onClick={() => setStep(1)}>Show the words again</button>
          </div>
        </form>
      )}

      {step === 3 && (
        <PasswordStep busy={busy} onSubmit={async (pw) => { setBusy(true); onDone(await saveVault(phrase, pw)); }} />
      )}
    </section>
  );
}

function Restore({ onDone, onCancel }: { onDone: (e: Uint8Array) => void; onCancel: () => void }) {
  const [phrase, setPhrase] = useState("");
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const valid = isValidPhrase(phrase);
  return (
    <section className="panel">
      <h1 className="title">Restore from recovery phrase</h1>
      {!ok ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (valid) setOk(true); }}>
          <label>Recovery phrase (24 words)
            <textarea className="mono" rows={4} spellCheck={false} autoComplete="off" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
          </label>
          {phrase.trim() && !valid && <p className="muted">Keep typing. The phrase isn't valid yet.</p>}
          <p className="muted">Restoring replaces any vault saved in this browser. Keys already used on-chain are detected and skipped automatically.</p>
          <div className="row">
            <button className="btn primary" disabled={!valid}>Continue</button>
            <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
          </div>
        </form>
      ) : (
        <PasswordStep busy={busy} onSubmit={async (pw) => { setBusy(true); onDone(await saveVault(normalize(phrase), pw, true)); }} />
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ dashboard */

function Dashboard({ session, onLock }: { session: NetSession; onLock: () => void }) {
  const { net, address } = session;
  const [st, setSt] = useState<VaultState | null>(null);
  const [holdings, setHoldings] = useState<Holding[]>([]);
  const [copied, setCopied] = useState(false);

  async function refresh() {
    const [s, h] = await Promise.all([readVault(session), readHoldings(address, net)]);
    setSt(s); setHoldings(h);
  }
  useEffect(() => { refresh().catch(() => {}); }, [session]);

  const total = st ? 1 << st.height : 1024;
  return (
    <section className="panel">
      <div className="row between">
        <h1 className="title">Vault on {net.name}</h1>
        <button className="btn ghost small" onClick={onLock}>Lock</button>
      </div>

      <div className="addr">
        <span className="mono">{address}</span>
        <button className="btn ghost small" onClick={() => { navigator.clipboard.writeText(address); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
          {copied ? "Copied" : "Copy address"}
        </button>
        <a className="link" href={`${net.explorer}/address/${address}`} target="_blank" rel="noreferrer">View on explorer</a>
      </div>
      {st && !st.deployed && <p className="muted">Not deployed yet. You can already receive funds at this address; the vault deploys with your first transaction.</p>}

      <dl className="facts">
        <div><dt>ETH</dt><dd className="mono">{st ? formatEther(st.balance) : "…"}</dd></div>
        <div>
          <dt>One-time keys left</dt>
          <dd>
            {st ? `${st.remaining.toLocaleString()} of ${total.toLocaleString()}` : "…"}
            <meter min={0} max={total} value={st?.remaining ?? total} low={total * 0.1} />
            <span className="muted small">A fresh set is installed automatically before these run out.</span>
          </dd>
        </div>
        {holdings.filter((h) => h.address !== "native").length > 0 && (
          <div><dt>Tokens</dt><dd><ul className="holdings">{holdings.filter((h) => h.address !== "native").map((h) => <li key={h.address}><span className="mono">{h.display}</span> {h.symbol}</li>)}</ul></dd></div>
        )}
      </dl>

      <Send session={session} holdings={holdings} onSent={refresh} />
    </section>
  );
}

function Send({ session, holdings, onSent }: { session: NetSession; holdings: Holding[]; onSent: () => void }) {
  const [asset, setAsset] = useState("native");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [sponsor, setSponsor] = useState(true);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<{ tx?: string; op: string } | null>(null);

  const options: Holding[] = holdings.some((h) => h.address === "native")
    ? holdings : [{ symbol: "ETH", address: "native", raw: 0n, decimals: 18, display: "0" }, ...holdings];
  const h = options.find((o) => o.address === asset) ?? options[0];

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setDone(null); setLog([]);
    if (!isAddress(to.trim())) { setErr("Enter a valid recipient address."); return; }
    let raw: bigint;
    try { raw = parseUnits(amount.trim(), h.decimals); } catch { setErr("Enter an amount, like 0.01."); return; }
    if (raw <= 0n) { setErr("Enter an amount above zero."); return; }
    const dest = getAddress(to.trim().toLowerCase());
    const call = h.address === "native"
      ? { to: dest, value: raw, data: "0x" }
      : { to: h.address, value: 0n, data: erc20.encodeFunctionData("transfer", [dest, raw]) };
    setBusy(true);
    try {
      const r = await sendFromVault(session, [call], { sponsor, onStatus: (m) => setLog((l) => [...l, m]) });
      setDone({ tx: r.txHash, op: r.userOpHash });
      if (r.rotated) setLog((l) => [...l, "Installed a fresh set of one-time keys"]);
      onSent();
    } catch (x: any) {
      setErr(x?.message ?? String(x));
    } finally { setBusy(false); }
  }

  return (
    <form className="send stack" onSubmit={send}>
      <h2 className="subtitle">Send</h2>
      <div className="grid2">
        <label>Asset
          <select value={asset} onChange={(e) => setAsset(e.target.value)}>
            {options.map((o) => <option key={o.address} value={o.address}>{o.symbol} ({o.display})</option>)}
          </select>
        </label>
        <label>Amount
          <span className="with-action">
            <input inputMode="decimal" className="mono" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
            {h.address !== "native" && <button type="button" className="btn ghost small" onClick={() => setAmount(h.display)}>Max</button>}
          </span>
        </label>
      </div>
      <label>Recipient<input className="mono" spellCheck={false} value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" /></label>
      <label className="check"><input type="checkbox" checked={sponsor} onChange={(e) => setSponsor(e.target.checked)} /> Sponsor gas with the Coinbase paymaster</label>
      <button className="btn primary" disabled={busy}>{busy ? "Sending" : "Send"}</button>
      {log.length > 0 && <ol className="log" aria-live="polite">{log.map((l, i) => <li key={i}>{l}</li>)}</ol>}
      {err && <p className="error" role="alert">{err}</p>}
      {done && (
        <p className="ok">Sent. {done.tx
          ? <a className="link" href={`${session.net.explorer}/tx/${done.tx}`} target="_blank" rel="noreferrer">View transaction</a>
          : <span className="mono small">UserOp {done.op.slice(0, 18)}… still confirming</span>}
        </p>
      )}
    </form>
  );
}
