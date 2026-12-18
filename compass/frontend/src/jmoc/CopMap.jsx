import { useMemo, useRef, useState } from "react";
import landPath from "../medevac/landPath.js";
import { KM_PER_DEG, project, viewBox } from "../medevac/proj.js";
import { hm, shortName } from "./api.js";

const ROLE_OFFSET = { 1: [-0.32, 0.24], 2: [0, 0], 3: [0, 0], 4: [0, 0] };
const STATUS_COLOR = { GREEN: "#3ddc97", AMBER: "#ffb547", RED: "#ff5c5c" };
const ASSET_COLOR = { OUTBOUND: "#5cc8ff", LOADED: "#ffd166", RETURNING: "#8796a8", SERVICING: "#8796a8" };

function FacilityGlyph({ f, x, y, s }) {
  const c = STATUS_COLOR[f.status] || "#8796a8";
  if (f.role === 1)
    return <rect x={x - s * 0.55} y={y - s * 0.55} width={s * 1.1} height={s * 1.1} className="cop-fac r1" stroke={c} />;
  if (f.role === 2)
    return (
      <path d={`M${x},${y - s} L${x + s},${y} L${x},${y + s} L${x - s},${y} Z`} className="cop-fac" stroke={c} />
    );
  const r = s * 1.15;
  const pts = [...Array(6)].map((_, i) => {
    const a = (Math.PI / 3) * i + Math.PI / 6;
    return `${x + r * Math.cos(a)},${y + r * Math.sin(a)}`;
  });
  return (
    <g>
      <polygon points={pts.join(" ")} className="cop-fac" stroke={c} />
      <path d={`M${x - r * 0.45},${y} H${x + r * 0.45} M${x},${y - r * 0.45} V${y + r * 0.45}`} stroke={c} strokeWidth={s * 0.18} />
    </g>
  );
}

/**
 * Common operating picture: theater map with facilities by Role and status,
 * threat envelopes, every mission in the air or at sea, and the movement the
 * planner is looking at (hovered proposal or tasking draft) drawn dotted.
 */
export default function CopMap({ st, selected, onSelect, preview }) {
  const base0 = useMemo(() => viewBox(), []);
  const [vb, setVb] = useState(base0);
  const [hover, setHover] = useState(null);
  const drag = useRef(null);
  const svgRef = useRef(null);
  const s = Math.max(0.12, (vb.w / base0.w) * 0.32);

  const fac = useMemo(() => Object.fromEntries(st.facilities.map((f) => [f.id, f])), [st.facilities]);
  const bases = useMemo(() => Object.fromEntries(st.bases.map((b) => [b.id, b])), [st.bases]);
  const pos = (id) => {
    const f = fac[id];
    if (f) {
      const [x, y] = project(f.lat, f.lon);
      const [dx, dy] = ROLE_OFFSET[f.role];
      return [x + dx, y + dy];
    }
    const b = bases[id];
    return b ? project(b.lat, b.lon) : null;
  };

  function onWheel(e) {
    const rect = svgRef.current.getBoundingClientRect();
    const mx = vb.x + ((e.clientX - rect.left) / rect.width) * vb.w;
    const my = vb.y + ((e.clientY - rect.top) / rect.height) * vb.h;
    const k = e.deltaY > 0 ? 1.15 : 1 / 1.15;
    const w = Math.min(base0.w * 1.2, Math.max(base0.w / 10, vb.w * k));
    const h = w * (base0.h / base0.w);
    setVb({ x: mx - ((mx - vb.x) / vb.w) * w, y: my - ((my - vb.y) / vb.h) * h, w, h });
  }
  function onDown(e) {
    drag.current = { x: e.clientX, y: e.clientY, vb, moved: false };
  }
  function onMove(e) {
    if (!drag.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const dx = ((e.clientX - drag.current.x) / rect.width) * drag.current.vb.w;
    const dy = ((e.clientY - drag.current.y) / rect.height) * drag.current.vb.h;
    if (Math.abs(dx) + Math.abs(dy) > 0.05) drag.current.moved = true;
    setVb({ ...drag.current.vb, x: drag.current.vb.x - dx, y: drag.current.vb.y - dy });
  }
  const onUp = () => setTimeout(() => (drag.current = null), 0);
  const click = (sel) => (e) => {
    e.stopPropagation();
    if (!drag.current?.moved) onSelect(sel);
  };

  const grat = [];
  for (let lat = 10; lat <= 30; lat += 5) {
    const [x0, y] = project(lat, 108);
    const [x1] = project(lat, 150);
    grat.push(<line key={`a${lat}`} x1={x0} x2={x1} y1={y} y2={y} className="cop-grat" />);
    grat.push(<text key={`b${lat}`} x={project(lat, 110.3)[0]} y={y - 0.12} className="cop-gl" fontSize={s * 1.1}>{lat}°N</text>);
  }
  for (let lon = 115; lon <= 145; lon += 5) {
    const [x, y0] = project(4, lon);
    const [, y1] = project(32, lon);
    grat.push(<line key={`c${lon}`} x1={x} x2={x} y1={y0} y2={y1} className="cop-grat" />);
    grat.push(<text key={`d${lon}`} x={x + 0.1} y={project(6.4, lon)[1]} className="cop-gl" fontSize={s * 1.1}>{lon}°E</text>);
  }

  const active = st.assets.filter((a) => a.leg && a.status !== "LOST");
  const visibleFac = st.facilities.filter((f) => f.role < 4);
  const isSel = (type, id) => selected && selected.type === type && selected.id === id;
  const hovered = hover && (fac[hover] || null);

  return (
    <div className="cop-wrap">
      <svg
        ref={svgRef}
        className="cop-svg"
        viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
        preserveAspectRatio="xMidYMid meet"
        onWheel={onWheel}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerLeave={onUp}
        onClick={() => !drag.current?.moved && onSelect(null)}
      >
        <rect x={vb.x - 50} y={vb.y - 50} width={vb.w + 100} height={vb.h + 100} className="cop-sea" />
        {grat}
        <path d={landPath} className="cop-land" />

        {st.threats.filter((t) => t.active || t.upcoming).map((t) => {
          const [x, y] = project(t.lat, t.lon);
          const r = t.radius_km / KM_PER_DEG;
          return (
            <g key={t.id}>
              <circle cx={x} cy={y} r={r} className={t.active ? "cop-threat on" : "cop-threat"} />
              <text x={x} y={y - r - s * 0.4} className={t.active ? "cop-tl on" : "cop-tl"} fontSize={s * 1.05} textAnchor="middle">
                {t.name}{t.active ? "" : ` · from ${hm(t.start_h)}`}
              </text>
            </g>
          );
        })}

        {active.map((a) => {
          const L = a.leg;
          const [b, o, d] = [pos(L.base), pos(L.origin), pos(L.dest)];
          if (!b || !o || !d) return null;
          return (
            <g key={`r${a.id}`} className={isSel("asset", a.id) ? "cop-route sel" : "cop-route"}>
              {a.status === "OUTBOUND" && <line x1={b[0]} y1={b[1]} x2={o[0]} y2={o[1]} className="leg-out" strokeWidth={s * 0.12} />}
              {(a.status === "OUTBOUND" || a.status === "LOADED") && (
                <line x1={o[0]} y1={o[1]} x2={d[0]} y2={d[1]} className="leg-load" strokeWidth={s * 0.16} />
              )}
              {a.status === "RETURNING" && <line x1={d[0]} y1={d[1]} x2={b[0]} y2={b[1]} className="leg-ret" strokeWidth={s * 0.1} />}
            </g>
          );
        })}

        {preview && pos(preview.origin) && pos(preview.dest) && (
          <g className="cop-preview">
            <line x1={pos(preview.origin)[0]} y1={pos(preview.origin)[1]} x2={pos(preview.dest)[0]} y2={pos(preview.dest)[1]}
              strokeWidth={s * 0.22} strokeDasharray={`${s * 0.5} ${s * 0.35}`} />
            <circle cx={pos(preview.dest)[0]} cy={pos(preview.dest)[1]} r={s * 1.7} strokeWidth={s * 0.14} />
          </g>
        )}

        {st.bases.map((b) => {
          const [x, y] = project(b.lat, b.lon);
          return <circle key={b.id} cx={x} cy={y} r={s * 0.22} className="cop-base" />;
        })}

        {visibleFac.map((f) => {
          const [x, y] = pos(f.id);
          const n = f.awaiting_evac;
          return (
            <g key={f.id} className={`cop-fg ${isSel("facility", f.id) ? "sel" : ""} ${f.closed ? "closed" : ""}`}
              onClick={click({ type: "facility", id: f.id })}
              onMouseEnter={() => setHover(f.id)} onMouseLeave={() => setHover(null)}>
              {isSel("facility", f.id) && <circle cx={x} cy={y} r={s * 1.9} className="cop-selring" strokeWidth={s * 0.1} />}
              <FacilityGlyph f={f} x={x} y={y} s={s * (f.role === 1 ? 0.6 : 0.8)} />
              {f.role > 1 && (
                <text x={x + s * 1.3} y={y + s * 0.35} className="cop-fl" fontSize={s * 1.05}>{shortName(f.name)}</text>
              )}
              {n > 0 && (
                <g>
                  <circle cx={x - s * 0.9} cy={y - s * 0.9} r={s * 0.62} className={f.urgent_waiting ? "cop-badge urg" : "cop-badge"} />
                  <text x={x - s * 0.9} y={y - s * 0.9 + s * 0.3} fontSize={s * 0.8} textAnchor="middle" className="cop-bt">{n}</text>
                </g>
              )}
            </g>
          );
        })}

        {active.map((a) => {
          if (a.lat === null) return null;
          const [x, y] = project(a.lat, a.lon);
          const L = a.leg;
          const tgt = a.status === "OUTBOUND" ? pos(L.origin) : a.status === "LOADED" ? pos(L.dest) : pos(L.base);
          const ang = tgt ? (Math.atan2(tgt[1] - y, tgt[0] - x) * 180) / Math.PI : 0;
          const k = s * (a.mode === "STRAT_AE" ? 0.95 : 0.7);
          return (
            <g key={a.id} transform={`translate(${x},${y}) rotate(${ang})`} onClick={click({ type: "asset", id: a.id })} className="cop-asset">
              {isSel("asset", a.id) && <circle r={k * 1.9} className="cop-selring" strokeWidth={s * 0.1} />}
              <path d={`M${k},0 L${-k * 0.8},${k * 0.65} L${-k * 0.4},0 L${-k * 0.8},${-k * 0.65} Z`} fill={ASSET_COLOR[a.status]} />
            </g>
          );
        })}
      </svg>

      <div className="cop-legend">
        <span><i className="lg r1" />Role 1</span>
        <span><i className="lg r2" />Role 2</span>
        <span><i className="lg r3" />Role 3</span>
        <span><i className="lg ac" />Lift in motion</span>
        <span><i className="lg th" />Active threat</span>
        <span><i className="lg pv" />Proposed move</span>
      </div>
      <div className="cop-r4">
        <div className="cop-r4h">Role 4 (off map)</div>
        {st.facilities.filter((f) => f.role === 4).map((f) => (
          <div key={f.id} className="cop-r4r" onClick={() => onSelect({ type: "facility", id: f.id })}>
            <span>{shortName(f.name)}</span>
            <b>{f.inbound ? `${f.inbound} inbound` : `${f.free} free`}</b>
          </div>
        ))}
      </div>
      {hovered && (
        <div className="cop-tip">
          <b>{hovered.name}</b>
          <div>{hovered.system_type || `Role ${hovered.role}`}</div>
          {hovered.role > 1 && <div>Beds {hovered.free}/{hovered.beds} free · {hovered.inbound} inbound</div>}
          {hovered.or_tables > 0 && <div>OR {hovered.on_table}/{hovered.or_tables} · queue {hovered.surgery_queue}</div>}
          <div>{hovered.awaiting_evac} awaiting movement{hovered.urgent_waiting ? ` (${hovered.urgent_waiting} urgent)` : ""}</div>
          {hovered.closed && <div className="red">CLOSED</div>}
        </div>
      )}
      <div className="cop-zoom">
        <button onClick={() => setVb(base0)} title="Reset view">⌂</button>
      </div>
    </div>
  );
}
