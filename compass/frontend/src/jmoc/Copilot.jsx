import { useEffect, useRef, useState } from "react";
import { PrecBadge } from "./Boards.jsx";
import { hm, jmoc, pct } from "./api.js";

const SRC = { optimizer: "OPTIMIZER", copilot: "AI COPILOT", planner: "PLANNER" };

function ProposalCard({ pr, st, onAct, onHover, busy }) {
  const fac = (id) => st.facilities.find((f) => f.id === id);
  const pat = (id) => st.patients.find((p) => p.id === id);
  const pv = pr.preview || {};
  const pending = pr.status === "PENDING";
  return (
    <div className={`prop ${pr.status.toLowerCase()}`} onMouseEnter={() => onHover(pr)} onMouseLeave={() => onHover(null)}>
      <div className="prop-h">
        <span className={`src ${pr.source}`}>{SRC[pr.source]}</span>
        <span className="mono muted">#{pr.id} · {hm(pr.created_t)}</span>
        {!pending && <span className={`pstat ${pr.status.toLowerCase()}`}>{pr.status}</span>}
      </div>
      <div className="prop-route">
        <b className="mono">{pr.asset_id}</b> {fac(pr.origin)?.name} <span className="arrow">→</span> {fac(pr.dest)?.name}
      </div>
      <div className="prop-pts">
        {pr.patient_ids.map((id) => {
          const p = pat(id);
          return (
            <span key={id} className="ppt">
              {p && <PrecBadge p={p.precedence} />}<span className="mono">{id}</span>
            </span>
          );
        })}
      </div>
      {pv.t_deliver !== undefined && (
        <div className="prop-m">
          <span>ETA <b className="mono">{hm(pv.t_deliver)}</b></span>
          <span>Risk <b className={pv.risk_total >= 0.1 ? "red" : ""}>{pct(pv.risk_total)}</b></span>
          {pv.threats?.length > 0 && <span className="amber small">{pv.threats.join(", ")}</span>}
        </div>
      )}
      <div className="prop-why">{pr.rationale}</div>
      {pending && pv.warnings?.map((w, i) => <div key={i} className="warn small">! {w}</div>)}
      {pr.note && !pending && <div className="small muted">{pr.note}</div>}
      {pending && (
        <div className="prop-b">
          <button className="btn approve" disabled={busy || !pv.ok} onClick={() => onAct("approve", pr)}>Approve</button>
          <button className="btn" disabled={busy} onClick={() => onAct("reject", pr)}>Reject</button>
        </div>
      )}
    </div>
  );
}

export function Approvals({ st, setSt, setHover, onError }) {
  const [busy, setBusy] = useState(false);
  const [showHist, setShowHist] = useState(false);
  const pending = st.proposals.filter((p) => p.status === "PENDING");
  const hist = st.proposals.filter((p) => p.status !== "PENDING");

  async function act(kind, pr) {
    setBusy(true);
    try {
      const r = kind === "approve" ? await jmoc.approve(pr.id) : await jmoc.reject(pr.id, "planner");
      setSt(r.state);
      if (kind === "approve" && r.proposal.status !== "APPROVED") onError(`#${pr.id} could not launch: ${r.proposal.note}`);
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
      setHover(null);
    }
  }
  async function recommend() {
    setBusy(true);
    try {
      const r = await jmoc.recommend();
      setSt(r.state);
      if (!r.proposals.length) onError("The optimizer has nothing to recommend right now.");
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function approveAll() {
    const ok = pending.filter((p) => p.preview?.ok);
    if (!ok.length || !window.confirm(`Approve all ${ok.length} valid pending movement(s)? Each launches at the current theater time.`)) return;
    setBusy(true);
    try {
      let last = null;
      for (const p of ok) {
        try { last = await jmoc.approve(p.id); } catch { /* went stale */ }
      }
      if (last) setSt(last.state);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="approvals">
      <div className="ap-tools">
        <button className="btn" disabled={busy} onClick={recommend}>Get optimizer recommendations</button>
        {pending.length > 1 && <button className="btn" disabled={busy} onClick={approveAll}>Approve all valid</button>}
      </div>
      {!pending.length && (
        <div className="empty-note">
          Nothing waiting for a decision. Ask the copilot, get optimizer recommendations, or build a movement in Lift tasking.
        </div>
      )}
      {pending.map((pr) => <ProposalCard key={pr.id} pr={pr} st={st} onAct={act} onHover={setHover} busy={busy} />)}
      {hist.length > 0 && (
        <button className="linkbtn" onClick={() => setShowHist(!showHist)}>
          {showHist ? "Hide" : "Show"} decided ({hist.length})
        </button>
      )}
      {showHist && hist.map((pr) => <ProposalCard key={pr.id} pr={pr} st={st} onAct={act} onHover={setHover} busy />)}
    </div>
  );
}

const STARTERS = [
  "Who is most at risk right now, and what should move first?",
  "Get the urgent-surgical patients to an open OR",
  "Which facilities are about to run out of beds?",
  "Plan around the Okinawa closure",
];

export function CopilotChat({ st, setSt, onError, goApprovals }) {
  const [msgs, setMsgs] = useState([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState("");
  const end = useRef(null);

  useEffect(() => {
    jmoc.history()
      .then((h) => setMsgs(h.map((m) => ({ role: m.role, text: m.content.replace(/^\[Theater clock [^\]]+\]\n/, "") }))))
      .catch(() => {});
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [msgs, busy]);

  async function send(m) {
    const msg = (m ?? text).trim();
    if (!msg || busy) return;
    setText("");
    setMsgs((x) => [...x, { role: "user", text: msg, t: st.t }]);
    setBusy(true);
    try {
      const r = await jmoc.ask(msg);
      setMode(r.mode);
      setSt(r.state);
      setMsgs((x) => [...x, { role: "assistant", text: r.reply, proposals: r.proposals, tools: r.tools }]);
    } catch (e) {
      onError(e.message);
      setMsgs((x) => [...x, { role: "assistant", text: `Copilot error: ${e.message}`, error: true }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="chat">
      <div className="chat-log">
        {!msgs.length && (
          <div className="chat-intro">
            <p>I read the live theater picture and put movement proposals in your approval queue. I can't launch anything; you decide.</p>
            {STARTERS.map((s) => (
              <button key={s} className="starter" onClick={() => send(s)}>{s}</button>
            ))}
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={`msg ${m.role} ${m.error ? "error" : ""}`}>
            <div className="msg-body">{m.text}</div>
            {m.tools?.length > 0 && <div className="msg-tools">Checked: {[...new Set(m.tools)].map((x) => x.replace(/_/g, " ")).join(" · ")}</div>}
            {m.proposals?.length > 0 && (
              <button className="msg-props" onClick={goApprovals}>
                {m.proposals.length} proposal{m.proposals.length > 1 ? "s" : ""} in approval queue →
              </button>
            )}
          </div>
        ))}
        {busy && <div className="msg assistant"><div className="typing"><i /><i /><i /></div></div>}
        <div ref={end} />
      </div>
      {mode === "offline" && <div className="offline">Offline mode: set ANTHROPIC_API_KEY on the server for the full copilot.</div>}
      <form className="chat-in" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <textarea rows={2} value={text} placeholder="Ask the copilot…" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <button className="btn primary" disabled={busy || !text.trim()}>Send</button>
      </form>
    </div>
  );
}
