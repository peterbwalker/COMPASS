import { useCallback, useEffect, useRef, useState } from "react";
import CopMap from "./CopMap.jsx";
import { CapacityBoard, FacilityCard, LiftBoard, PatientBoard, PatientDetail, PrecBadge } from "./Boards.jsx";
import { Approvals, CopilotChat } from "./Copilot.jsx";
import { MODE_LABEL, hm, jmoc, pct, shortName } from "./api.js";
import "./jmoc.css";

const VIEWS = [
  ["cop", "COP", "Common operating picture"],
  ["patients", "PTS", "Patient movement board"],
  ["capacity", "CAP", "Capacity board"],
  ["lift", "LIFT", "Lift tasking"],
];
const SPEEDS = [[5, "5 min/s"], [15, "15 min/s"], [30, "30 min/s"], [60, "1 h/s"]];

function Kpi({ label, value, sub, tone }) {
  return (
    <div className={`kpi ${tone || ""}`}>
      <div className="kpi-v">{value}</div>
      <div className="kpi-l">{label}</div>
      {sub !== undefined && <div className="kpi-s">{sub}</div>}
    </div>
  );
}

function Settings({ st, onReset, onClose }) {
  const o = st.options;
  const [f, setF] = useState({ ...o });
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  return (
    <div className="settings" onClick={(e) => e.stopPropagation()}>
      <h4>New exercise scenario</h4>
      <p className="muted small">Starts a fresh theater for everyone viewing this hub. The optimizer runs the theater until the handover hour, then the planner takes the watch.</p>
      <label>Planner takes the watch at hour <input type="number" min={0} max={96} value={f.start_h} onChange={(e) => set("start_h", +e.target.value)} /></label>
      <label>Casualty surge × <input type="number" step={0.25} min={0.25} max={4} value={f.surge_scale} onChange={(e) => set("surge_scale", +e.target.value)} /></label>
      <label>Strategic AE aircraft <input type="number" min={0} max={5} value={f.c17_count} onChange={(e) => set("c17_count", +e.target.value)} /></label>
      <label>Random seed <input type="number" min={1} value={f.seed} onChange={(e) => set("seed", +e.target.value)} /></label>
      <label className="ck"><input type="checkbox" checked={f.threats_on} onChange={(e) => set("threats_on", e.target.checked)} /> Threat envelopes</label>
      <label className="ck"><input type="checkbox" checked={f.closures_on} onChange={(e) => set("closures_on", e.target.checked)} /> Facility closures</label>
      <label className="ck"><input type="checkbox" checked={f.hospital_ship} onChange={(e) => set("hospital_ship", e.target.checked)} /> Hospital ship in theater</label>
      <div className="row">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" onClick={() => onReset(f)}>Start scenario</button>
      </div>
    </div>
  );
}

function SelectionCard({ st, selected, onSelect, onPlan }) {
  if (!selected) return null;
  if (selected.type === "facility") {
    const f = st.facilities.find((x) => x.id === selected.id);
    if (!f) return null;
    const here = st.patients.filter((p) => p.loc === f.id && p.state === "AWAITING");
    return (
      <div className="selcard">
        <button className="x" onClick={() => onSelect(null)}>✕</button>
        {f.role > 1 ? <FacilityCard f={f} selected onSelect={() => {}} /> : (
          <div className="fcard"><div className="fc-h"><span className={`dot s-${f.status}`} /><b>{f.name}</b></div></div>
        )}
        {here.length > 0 && (
          <>
            <div className="selcard-h">Awaiting movement here</div>
            {here.slice(0, 8).map((p) => (
              <div key={p.id} className="mini-p" onClick={() => onSelect({ type: "patient", id: p.id })}>
                <PrecBadge p={p.precedence} /><span className="mono">{p.id}</span><span className="small">{p.acuity_text}</span>
                <span className="mono small">{pct(p.hold_risk_2h)}</span>
              </div>
            ))}
            <button className="btn primary wide" onClick={() => onPlan({ origin: f.id, patients: here.filter((p) => p.precedence === "A" || p.precedence === "B").map((p) => p.id) })}>
              Plan movement from here
            </button>
          </>
        )}
      </div>
    );
  }
  if (selected.type === "asset") {
    const a = st.assets.find((x) => x.id === selected.id);
    if (!a) return null;
    const fn = (id) => shortName(st.facilities.find((f) => f.id === id)?.name);
    return (
      <div className="selcard">
        <button className="x" onClick={() => onSelect(null)}>✕</button>
        <div className="mono big">{a.id}</div>
        <div className="muted">{a.name} · {MODE_LABEL[a.mode]} · {a.service}</div>
        <div className="kv">
          <span>Status</span><b>{a.status}</b>
          <span>Base</span><b>{a.base_name}</b>
          <span>Capacity</span><b>{a.litters} litters · {a.crit_slots} critical-care</b>
          {a.leg && (<><span>Route</span><b>{fn(a.leg.origin)} → {fn(a.leg.dest)}</b>
            <span>Pickup / delivery</span><b className="mono">{hm(a.leg.t_pickup)} / {hm(a.leg.t_deliver)}</b>
            <span>Back on station</span><b className="mono">{hm(a.leg.t_free)}</b>
            <span>Patients</span><b className="mono">{a.leg.patients.join(", ")}</b></>)}
        </div>
      </div>
    );
  }
  if (selected.type === "patient") {
    return (
      <div className="selcard wide">
        <PatientDetail id={selected.id} t={st.t} onPlan={onPlan} onClose={() => onSelect(null)} />
      </div>
    );
  }
  return null;
}

function CopView({ st, selected, onSelect, preview, onPlan }) {
  const queue = st.patients.filter((p) => p.state === "AWAITING").slice(0, 10);
  return (
    <div className="cop">
      <CopMap st={st} selected={selected} onSelect={onSelect} preview={preview} />
      <div className="pq">
        <div className="pq-h">Priority queue <span className="muted">· awaiting movement, highest risk first</span></div>
        {queue.map((p) => (
          <div key={p.id} className={`pq-r ${selected?.id === p.id ? "sel" : ""}`} onClick={() => onSelect({ type: "patient", id: p.id })}>
            <PrecBadge p={p.precedence} />
            <span className="mono">{p.id}</span>
            <span className="pq-loc">{shortName(p.loc_name)}</span>
            <span className="mono small muted">{p.waiting_h?.toFixed(1)} h</span>
            <span className={`mono small ${p.hold_risk_2h >= 0.15 ? "red" : p.hold_risk_2h >= 0.05 ? "amber" : ""}`}>{pct(p.hold_risk_2h)}</span>
          </div>
        ))}
        {!queue.length && <div className="muted small pad">No patients awaiting movement.</div>}
      </div>
      <SelectionCard st={st} selected={selected} onSelect={onSelect} onPlan={onPlan} />
      <div className="feed">
        <div className="feed-h">Operations log</div>
        <div className="feed-list">
          {st.feed.slice(0, 60).map((e) => (
            <div key={e.id} className={`fe ${e.level}`} onClick={() => e.ref.patient && onSelect({ type: "patient", id: e.ref.patient })}>
              <span className="mono">{hm(e.t)}</span> {e.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function JmocApp() {
  const [st, setSt] = useState(null);
  const [view, setView] = useState("cop");
  const [rightTab, setRightTab] = useState("approvals");
  const [selected, setSelected] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(15);
  const [err, setErr] = useState("");
  const [settings, setSettings] = useState(false);
  const [hoverProp, setHoverProp] = useState(null);
  const [draftLine, setDraftLine] = useState(null);
  const [draft, setDraft] = useState({ origin: "", patients: [], asset: "", dest: "" });
  const inflight = useRef(false);

  const flash = useCallback((m) => {
    setErr(m);
    setTimeout(() => setErr((x) => (x === m ? "" : x)), 6000);
  }, []);

  const load = useCallback(() => jmoc.state().then(setSt).catch((e) => flash(`Cannot reach COMPASS backend: ${e.message}`)), [flash]);
  useEffect(() => { load(); }, [load]);

  // keep in sync with other viewers while paused
  useEffect(() => {
    if (playing) return;
    const h = setInterval(() => !inflight.current && load(), 5000);
    return () => clearInterval(h);
  }, [playing, load]);

  const step = useCallback(async (minutes) => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const s = await jmoc.advance(minutes);
      setSt(s);
      if (s.t >= s.end_h - 1e-6) setPlaying(false);
    } catch (e) {
      flash(e.message);
      setPlaying(false);
    } finally {
      inflight.current = false;
    }
  }, [flash]);

  useEffect(() => {
    if (!playing) return;
    const h = setInterval(() => step(speed), 1000);
    return () => clearInterval(h);
  }, [playing, speed, step]);

  const onPlan = useCallback(({ origin, patients }) => {
    setDraft({ origin, patients: patients || [], asset: "", dest: "" });
    setView("lift");
  }, []);

  async function reset(opts) {
    setSettings(false);
    setPlaying(false);
    try {
      setSt(await jmoc.reset(opts));
      setSelected(null);
    } catch (e) {
      flash(e.message);
    }
  }

  if (!st) {
    return (
      <div className="jmoc boot">
        <div className="cls">UNCLASSIFIED // EXERCISE // NOTIONAL DATA</div>
        <div className="boot-msg">{err || "Connecting to COMPASS…"}</div>
      </div>
    );
  }
  const k = st.kpi;
  const preview = hoverProp ? { origin: hoverProp.origin, dest: hoverProp.dest } : view === "lift" ? draftLine : null;

  return (
    <div className="jmoc" onClick={() => settings && setSettings(false)}>
      <div className="cls">UNCLASSIFIED // EXERCISE // NOTIONAL DATA — NOT FOR REAL-WORLD PLANNING</div>
      <header className="top">
        <div className="brand">
          <div className="logo">C</div>
          <div>
            <div className="b1">COMPASS <span>JMOC</span></div>
            <div className="b2">Joint patient movement · INDOPACOM</div>
          </div>
        </div>
        <div className="clock">
          <div className="clk mono">{st.clock}</div>
          <div className="clk-s">Planner watch since {hm(st.handover_h)}</div>
        </div>
        <div className="ctl">
          <button className={`btn ${playing ? "on" : ""}`} onClick={() => setPlaying(!playing)} title="Run the theater clock">
            {playing ? "❚❚ Pause" : "▶ Run"}
          </button>
          <select value={speed} onChange={(e) => setSpeed(+e.target.value)}>
            {SPEEDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <button className="btn" onClick={() => step(15)} disabled={playing}>+15 min</button>
          <button className="btn" onClick={() => step(60)} disabled={playing}>+1 h</button>
          <button className="btn ghost" onClick={(e) => { e.stopPropagation(); setSettings(!settings); }}>Scenario</button>
          {settings && <Settings st={st} onReset={reset} onClose={() => setSettings(false)} />}
        </div>
      </header>

      <div className="kpis">
        <Kpi label="Awaiting movement" value={k.awaiting} sub={`${k.urgent_awaiting} urgent`} tone={k.urgent_awaiting ? "red" : ""} />
        <Kpi label="Stabilizing" value={k.stabilizing} />
        <Kpi label="Manifested / in transit" value={k.in_transit} />
        <Kpi label="In / queued for surgery" value={k.in_surgery} />
        <Kpi label="Care complete" value={k.complete} tone="green" />
        <Kpi label="Died" value={k.died} sub={`${k.died_since_handover} on your watch`} tone={k.died_since_handover ? "red" : ""} />
        <Kpi label="Lift available" value={`${k.lift_available}/${k.lift_total}`} sub={k.lift_lost ? `${k.lift_lost} lost` : "none lost"} tone={k.lift_lost ? "amber" : ""} />
        <Kpi label="Beds free R2 · R3" value={`${k.beds_free_r2} · ${k.beds_free_r3}`} />
        <Kpi label="Awaiting your decision" value={k.pending_proposals} tone={k.pending_proposals ? "accent" : ""} />
      </div>

      <div className="main">
        <nav className="rail">
          {VIEWS.map(([id, ab, label]) => (
            <button key={id} className={view === id ? "on" : ""} onClick={() => setView(id)} title={label}>
              <span className="ab">{ab}</span><span className="rl">{label}</span>
            </button>
          ))}
        </nav>
        <section className="work">
          {view === "cop" && <CopView st={st} selected={selected} onSelect={setSelected} preview={preview} onPlan={onPlan} />}
          {view === "patients" && <PatientBoard st={st} selected={selected} onSelect={setSelected} onPlan={onPlan} />}
          {view === "capacity" && <CapacityBoard st={st} selected={selected} onSelect={setSelected} />}
          {view === "lift" && (
            <LiftBoard st={st} selected={selected} onSelect={setSelected} draft={draft} setDraft={setDraft}
              setPreviewLine={setDraftLine}
              onDispatched={(r) => { setSt(r.state); flash(`Dispatched: ${r.proposal.asset_id}, ETA ${hm(r.proposal.preview.t_deliver)}`); }} />
          )}
        </section>
        <aside className="side">
          <div className="tabs">
            <button className={rightTab === "approvals" ? "on" : ""} onClick={() => setRightTab("approvals")}>
              Approval queue {k.pending_proposals > 0 && <b className="cnt">{k.pending_proposals}</b>}
            </button>
            <button className={rightTab === "copilot" ? "on" : ""} onClick={() => setRightTab("copilot")}>AI copilot</button>
          </div>
          <div className="side-body">
            {rightTab === "approvals"
              ? <Approvals st={st} setSt={setSt} setHover={setHoverProp} onError={flash} />
              : <CopilotChat st={st} setSt={setSt} onError={flash} goApprovals={() => setRightTab("approvals")} />}
          </div>
        </aside>
      </div>
      {err && <div className="toast" onClick={() => setErr("")}>{err}</div>}
    </div>
  );
}
