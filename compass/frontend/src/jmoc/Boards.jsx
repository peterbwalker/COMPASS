import { useEffect, useMemo, useState } from "react";
import { MODE_LABEL, PREC, hm, jmoc, pct, shortName } from "./api.js";

export function PrecBadge({ p }) {
  const m = PREC[p] || PREC.D;
  return <span className={`prec ${m.cls}`}>{m.label}</span>;
}

function RiskBar({ v }) {
  if (v === null || v === undefined) return <span className="muted">—</span>;
  const cls = v >= 0.15 ? "hi" : v >= 0.05 ? "md" : "lo";
  return (
    <span className="riskbar" title="Notional probability of death within 2 h if the patient stays where they are">
      <span className={`rb ${cls}`} style={{ width: `${Math.min(100, v * 250)}%` }} />
      <em>{pct(v)}</em>
    </span>
  );
}

const STATE_CLS = {
  AWAITING: "st-await", MANIFESTED: "st-man", IN_TRANSIT: "st-tr", HOLD: "st-hold",
  QUEUED_SURGERY: "st-surg", IN_SURGERY: "st-surg", TACEVAC: "st-tac", DONE: "st-done", DIED: "st-died",
};

// ---------------------------------------------------------------- patients
const FILTERS = [
  ["awaiting", "Awaiting movement", (p) => p.state === "AWAITING"],
  ["urgent", "Urgent", (p) => p.state === "AWAITING" && (p.precedence === "A" || p.precedence === "B")],
  ["moving", "Manifested / in transit", (p) => p.state === "MANIFESTED" || p.state === "IN_TRANSIT"],
  ["care", "In care", (p) => ["HOLD", "QUEUED_SURGERY", "IN_SURGERY", "TACEVAC"].includes(p.state)],
  ["active", "All active", (p) => p.state !== "DONE" && p.state !== "DIED"],
  ["closed", "Complete / died", (p) => p.state === "DONE" || p.state === "DIED"],
];

export function PatientBoard({ st, selected, onSelect, onPlan }) {
  const [filter, setFilter] = useState("awaiting");
  const [q, setQ] = useState("");
  const rows = useMemo(() => {
    const f = FILTERS.find((x) => x[0] === filter)[2];
    const qq = q.trim().toLowerCase();
    return st.patients.filter(
      (p) => f(p) && (!qq || `${p.id} ${p.loc_name} ${p.service} ${p.acuity_text}`.toLowerCase().includes(qq)),
    );
  }, [st.patients, filter, q]);
  const counts = useMemo(
    () => Object.fromEntries(FILTERS.map(([k, , f]) => [k, st.patients.filter(f).length])),
    [st.patients],
  );
  const selId = selected?.type === "patient" ? selected.id : null;

  return (
    <div className="board">
      <div className="board-head">
        <h2>Patient movement board</h2>
        <div className="chips">
          {FILTERS.map(([k, label]) => (
            <button key={k} className={filter === k ? "chip on" : "chip"} onClick={() => setFilter(k)}>
              {label} <b>{counts[k]}</b>
            </button>
          ))}
        </div>
        <input className="search" placeholder="Search id, location, service" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="board-body split">
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>Prec</th><th>Patient</th><th>Svc</th><th>Condition</th><th>Location</th>
                <th>Status</th><th>Waiting</th><th>2-h risk if held</th><th>Destination / ETA</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} className={selId === p.id ? "sel" : ""} onClick={() => onSelect({ type: "patient", id: p.id })}>
                  <td><PrecBadge p={p.precedence} /></td>
                  <td className="mono">{p.id}</td>
                  <td>{p.service}</td>
                  <td>
                    {p.acuity_text}
                    {p.needs_dcs && !p.surgery_done && <span className="tag">DCS</span>}
                    {p.needs_icu && <span className="tag icu">ICU</span>}
                    <span className="tag ghost">to R{p.final_role}</span>
                  </td>
                  <td>{shortName(p.loc_name)} <span className="muted">R{p.loc_role}</span></td>
                  <td><span className={`state ${STATE_CLS[p.state] || ""}`}>{p.state_text}</span></td>
                  <td className="mono">{p.waiting_h !== null ? `${p.waiting_h.toFixed(1)} h` : "—"}</td>
                  <td><RiskBar v={p.hold_risk_2h} /></td>
                  <td>{p.dest_name ? <>{shortName(p.dest_name)} <span className="mono muted">{hm(p.eta)}</span></> : "—"}</td>
                </tr>
              ))}
              {!rows.length && (
                <tr><td colSpan={9} className="empty">No patients in this view.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        {selId && <PatientDetail id={selId} t={st.t} onPlan={onPlan} onClose={() => onSelect(null)} />}
      </div>
    </div>
  );
}

export function PatientDetail({ id, t, onPlan, onClose }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    jmoc.patient(id).then((x) => live && setD(x)).catch((e) => live && setErr(e.message));
    return () => { live = false; };
  }, [id, t]);
  if (err) return <div className="detail"><div className="err">{err}</div></div>;
  if (!d) return <div className="detail"><div className="muted">Loading {id}…</div></div>;
  return (
    <div className="detail">
      <div className="detail-h">
        <div>
          <div className="mono big">{d.id}</div>
          <div className="muted">{d.service} · injured {hm(d.t_injury)} · {d.zone_name}</div>
        </div>
        <button className="x" onClick={onClose}>✕</button>
      </div>
      <div className="detail-tags">
        <PrecBadge p={d.precedence} />
        <span className="tag">{d.acuity_text}</span>
        {d.needs_dcs && <span className="tag">{d.surgery_done ? "Surgery done" : "Needs DCS"}</span>}
        {d.needs_icu && <span className="tag icu">ICU en route</span>}
        <span className="tag ghost">Care to Role {d.final_role}</span>
      </div>
      <div className="kv">
        <span>Status</span><b>{d.state_text}</b>
        <span>Location</span><b>{d.loc_name}</b>
        {d.asset && (<><span>Mission</span><b>{d.asset} to {shortName(d.dest_name)}, ETA {hm(d.eta)}</b></>)}
        <span>2-h risk if held</span><b><RiskBar v={d.hold_risk_2h} /></b>
      </div>
      {d.state === "AWAITING" && (
        <button className="btn primary wide" onClick={() => onPlan({ origin: d.loc, patients: [d.id] })}>
          Plan movement for {d.id}
        </button>
      )}
      <h4>9-line MEDEVAC request</h4>
      <table className="nine">
        <tbody>
          {d.nine_line.map((l) => (
            <tr key={l.line}><td className="mono">{l.line}</td><td>{l.label}</td><td>{l.value}</td></tr>
          ))}
        </tbody>
      </table>
      <h4>Patient timeline</h4>
      <div className="timeline">
        <div><span className="mono">{hm(d.t_injury)}</span> Wounded, {d.zone_name}</div>
        {d.log.map((e, i) => (
          <div key={i}><span className="mono">{hm(e.t)}</span> {e.text}</div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- capacity
function BedBar({ f }) {
  const occ = f.occupied, inb = f.inbound, beds = f.beds;
  return (
    <div className="bedbar" title={`${occ} occupied, ${inb} inbound, ${f.free} free of ${beds}`}>
      <span className="occ" style={{ width: `${(100 * occ) / beds}%` }} />
      <span className="inb" style={{ width: `${(100 * inb) / beds}%` }} />
    </div>
  );
}

export function FacilityCard({ f, selected, onSelect }) {
  return (
    <div className={`fcard s-${f.status} ${selected ? "sel" : ""}`} onClick={() => onSelect({ type: "facility", id: f.id })}>
      <div className="fc-h">
        <span className={`dot s-${f.status}`} />
        <b>{f.name}</b>
        <span className="muted">{f.service}{f.afloat ? " · afloat" : ""}</span>
      </div>
      <div className="muted small">{f.system_type}</div>
      {f.closed && <div className="banner red">CLOSED{f.closure?.reason ? ` · ${f.closure.reason}` : ""} until {hm(f.closure?.end_h)}</div>}
      {!f.closed && f.closure && f.closure.start_h > 0 && (
        <div className="banner amber">Closure planned {hm(f.closure.start_h)} to {hm(f.closure.end_h)}</div>
      )}
      <BedBar f={f} />
      <div className="fc-stats">
        <span><b>{f.free}</b> free / {f.beds}</span>
        <span><b>{f.inbound}</b> inbound</span>
        {f.or_tables > 0 && <span>OR <b>{f.on_table}/{f.or_tables}</b></span>}
        {f.or_tables > 0 && <span>queue <b>{f.surgery_queue}</b>{f.queue_wait_h > 0 ? ` (~${f.queue_wait_h.toFixed(1)} h)` : ""}</span>}
        {f.role < 4 && <span>to move <b className={f.urgent_waiting ? "red" : ""}>{f.awaiting_evac}</b></span>}
      </div>
    </div>
  );
}

export function CapacityBoard({ st, selected, onSelect }) {
  const selId = selected?.type === "facility" ? selected.id : null;
  const r1 = st.facilities.filter((f) => f.role === 1);
  return (
    <div className="board">
      <div className="board-head">
        <h2>Capacity board</h2>
        <div className="legend-inline">
          <span><i className="sw occ" />Occupied</span><span><i className="sw inb" />Inbound</span><span><i className="sw free" />Free</span>
        </div>
      </div>
      <div className="board-body scroll">
        <div className="r1-strip">
          <h3>Role 1 · points of injury</h3>
          <div className="r1-row">
            {r1.map((f) => (
              <div key={f.id} className={`r1c s-${f.status} ${selId === f.id ? "sel" : ""}`} onClick={() => onSelect({ type: "facility", id: f.id })}>
                <span className={`dot s-${f.status}`} />
                <span>{shortName(f.name)}</span>
                <b>{f.awaiting_evac}</b><span className="muted small">to move</span>
                {f.urgent_waiting > 0 && <b className="red">{f.urgent_waiting} urgent</b>}
              </div>
            ))}
          </div>
        </div>
        {[2, 3, 4].map((role) => (
          <div key={role}>
            <h3>Role {role}{role === 2 ? " · resuscitative surgery" : role === 3 ? " · theater hospitals" : " · definitive care"}</h3>
            <div className="fgrid">
              {st.facilities.filter((f) => f.role === role).map((f) => (
                <FacilityCard key={f.id} f={f} selected={selId === f.id} onSelect={onSelect} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- lift
const ASTATUS = { AVAILABLE: "Available", OUTBOUND: "Outbound", LOADED: "Patients aboard", RETURNING: "Returning", SERVICING: "Servicing", LOST: "Lost" };

function km(a, b) {
  const R = 6371, r = Math.PI / 180;
  const dl = (b.lat - a.lat) * r, dn = (b.lon - a.lon) * r;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function LiftBoard({ st, selected, onSelect, draft, setDraft, onDispatched, setPreviewLine }) {
  const selId = selected?.type === "asset" ? selected.id : null;
  const byMode = useMemo(() => {
    const g = {};
    st.assets.forEach((a) => (g[a.mode] = g[a.mode] || []).push(a));
    return g;
  }, [st.assets]);
  return (
    <div className="board">
      <div className="board-head"><h2>Lift tasking</h2></div>
      <div className="board-body split lift">
        <TaskingForm st={st} draft={draft} setDraft={setDraft} onDispatched={onDispatched} setPreviewLine={setPreviewLine} />
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr><th>Asset</th><th>Svc</th><th>Base</th><th>Litters / CC</th><th>Status</th><th>Mission</th><th>Free at</th></tr>
            </thead>
            {Object.entries(byMode).map(([mode, list]) => (
              <tbody key={mode}>
                <tr className="grp"><td colSpan={7}>{MODE_LABEL[mode]} · {list.filter((a) => a.status === "AVAILABLE").length}/{list.length} available</td></tr>
                {list.map((a) => (
                  <tr key={a.id} className={`${selId === a.id ? "sel" : ""} ${a.status === "LOST" ? "lost" : ""}`}
                    onClick={() => {
                      onSelect({ type: "asset", id: a.id });
                      if (a.status === "AVAILABLE") setDraft((d) => ({ ...d, asset: a.id }));
                    }}>
                    <td><span className="mono">{a.id}</span> <span className="muted small">{a.name}</span></td>
                    <td>{a.service}</td>
                    <td>{shortName(a.base_name)}</td>
                    <td className="mono">{a.litters} / {a.crit_slots}</td>
                    <td><span className={`astat a-${a.status}`}>{ASTATUS[a.status]}</span></td>
                    <td className="small">{a.leg ? `${a.leg.patients.length} pt · ${st.facilities.find((f) => f.id === a.leg.origin)?.name} → ${st.facilities.find((f) => f.id === a.leg.dest)?.name}` : "—"}</td>
                    <td className="mono">{a.free_at ? hm(a.free_at) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      </div>
    </div>
  );
}

function TaskingForm({ st, draft, setDraft, onDispatched, setPreviewLine }) {
  const [pv, setPv] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const fac = useMemo(() => Object.fromEntries(st.facilities.map((f) => [f.id, f])), [st.facilities]);
  const origins = st.facilities.filter((f) => f.awaiting_evac > 0);
  const waiting = st.patients.filter((p) => p.state === "AWAITING" && p.loc === draft.origin);
  const chosen = st.patients.filter((p) => draft.patients.includes(p.id));
  const dests = useMemo(() => {
    if (!chosen.length) return [];
    let s = new Set(chosen[0].legal_dests);
    chosen.slice(1).forEach((p) => (s = new Set(p.legal_dests.filter((x) => s.has(x)))));
    return [...s].map((id) => fac[id]).filter(Boolean).sort((a, b) => a.role - b.role || b.free - a.free);
  }, [chosen, fac]);
  const o = fac[draft.origin];
  const avail = st.assets
    .filter((a) => a.status === "AVAILABLE")
    .map((a) => {
      const b = st.bases.find((x) => x.id === a.base);
      return { ...a, dist: o && b ? km(b, o) : 0 };
    })
    .sort((x, y) => x.dist / x.speed_kmh - y.dist / y.speed_kmh);

  const key = `${draft.asset}|${draft.origin}|${draft.dest}|${draft.patients.join(",")}`;
  useEffect(() => {
    setErr("");
    if (!draft.asset || !draft.origin || !draft.dest || !draft.patients.length) {
      setPv(null);
      setPreviewLine(draft.origin && draft.dest ? { origin: draft.origin, dest: draft.dest } : null);
      return;
    }
    setPreviewLine({ origin: draft.origin, dest: draft.dest });
    let live = true;
    jmoc.preview({ asset_id: draft.asset, origin: draft.origin, dest: draft.dest, patient_ids: draft.patients })
      .then((x) => live && setPv(x))
      .catch((e) => live && setErr(e.message));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, st.t]);
  useEffect(() => () => setPreviewLine(null), [setPreviewLine]);

  const toggle = (id) =>
    setDraft((d) => ({ ...d, patients: d.patients.includes(id) ? d.patients.filter((x) => x !== id) : [...d.patients, id] }));

  async function go() {
    setBusy(true);
    setErr("");
    try {
      const r = await jmoc.dispatch({ asset_id: draft.asset, origin: draft.origin, dest: draft.dest, patient_ids: draft.patients, rationale: "Planner tasking" });
      onDispatched(r);
      setDraft({ origin: "", patients: [], asset: "", dest: "" });
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="task">
      <h3>Build a movement</h3>
      <label>1 · Pickup location</label>
      <select value={draft.origin} onChange={(e) => setDraft({ origin: e.target.value, patients: [], asset: draft.asset, dest: "" })}>
        <option value="">Choose a location with patients waiting…</option>
        {origins.map((f) => (
          <option key={f.id} value={f.id}>{f.name} · {f.awaiting_evac} waiting{f.urgent_waiting ? ` (${f.urgent_waiting} urgent)` : ""}</option>
        ))}
      </select>
      {draft.origin && (
        <>
          <label>2 · Patients ({draft.patients.length} selected)</label>
          <div className="plist">
            {waiting.map((p) => (
              <label key={p.id} className={draft.patients.includes(p.id) ? "pick on" : "pick"}>
                <input type="checkbox" checked={draft.patients.includes(p.id)} onChange={() => toggle(p.id)} />
                <PrecBadge p={p.precedence} /><span className="mono">{p.id}</span>
                <span className="small">{p.acuity_text}{p.needs_icu ? " · ICU" : ""} · to R{p.final_role}</span>
                <span className="mono small muted">{pct(p.hold_risk_2h)}</span>
              </label>
            ))}
            {!waiting.length && <div className="muted small">No one is cleared to move here right now.</div>}
          </div>
        </>
      )}
      {draft.patients.length > 0 && (
        <>
          <label>3 · Destination</label>
          <select value={draft.dest} onChange={(e) => setDraft({ ...draft, dest: e.target.value })}>
            <option value="">Choose…</option>
            {dests.map((f) => (
              <option key={f.id} value={f.id} disabled={f.closed || f.free < draft.patients.length}>
                {f.name} · {f.closed ? "CLOSED" : `${f.free} beds free`}{f.or_tables ? ` · OR queue ${f.surgery_queue}` : ""}
              </option>
            ))}
          </select>
          <label>4 · Lift (closest first)</label>
          <select value={draft.asset} onChange={(e) => setDraft({ ...draft, asset: e.target.value })}>
            <option value="">Choose…</option>
            {avail.map((a) => (
              <option key={a.id} value={a.id}>
                {a.id} · {MODE_LABEL[a.mode]} · {a.service} · {a.litters} litters / {a.crit_slots} CC · {Math.round(a.dist)} km to pickup
              </option>
            ))}
          </select>
        </>
      )}
      {pv && (
        <div className={`pv ${pv.ok ? "ok" : "bad"}`}>
          {pv.t_deliver !== undefined && (
            <div className="pv-times">
              <span>Pickup <b className="mono">{hm(pv.t_pickup)}</b></span>
              <span>Delivery <b className="mono">{hm(pv.t_deliver)}</b></span>
              <span>Route risk <b className={pv.risk_total >= 0.1 ? "red" : ""}>{pct(pv.risk_total)}</b></span>
            </div>
          )}
          {pv.problems.map((x, i) => <div key={i} className="prob">✕ {x}</div>)}
          {pv.warnings.map((x, i) => <div key={i} className="warn">! {x}</div>)}
          {pv.ok && !pv.warnings.length && <div className="okline">✓ Valid movement</div>}
        </div>
      )}
      {err && <div className="err">{err}</div>}
      <button className="btn primary wide" disabled={!pv?.ok || busy} onClick={go}>
        {busy ? "Dispatching…" : "Dispatch movement"}
      </button>
      <p className="muted small">Dispatching launches the mission at the current theater time. Movements from the optimizer or copilot go through the approval queue instead.</p>
    </div>
  );
}
