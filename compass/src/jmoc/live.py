"""Live theater session for the JMOC planner hub.

The MEDEVAC simulator normally runs a dispatch policy from start to finish. Here
it runs on a clock the planner controls instead:

  * Up to the handover hour the optimizer works the theater on its own, so the
    planner inherits a realistic picture (patients in the system, lift tasked).
  * From the handover on, nothing moves unless the planner approves it. The
    optimizer and the AI copilot only *propose* movements; each proposal is
    re-validated against the live picture at the moment it is approved.

Everything quantitative is NOTIONAL (see ASSUMPTIONS.md). The engine still
decides outcomes (deaths, aircraft losses) from hidden random draws, and
nothing here exposes those draws or future casualties.
"""
from __future__ import annotations

import itertools
import math
import threading
from collections import deque
from dataclasses import dataclass, field
from typing import Dict, List, Optional

from src.medevac.casualties import generate_casualties
from src.medevac.engine import (EV_ARRIVE, EV_CAS, EV_LOSS_LOADED, EV_LOSS_OUT, EV_LOSS_RET, EV_R1,
                                EV_SURG_DONE, Assignment, Sim)
from src.medevac.geo import gc_interpolate, path_intersects
from src.medevac.models import ACUITY_RANK, Acuity
from src.medevac.policies import IMMEDIATE, OptimizedPolicy, legal_dest_ids
from src.medevac.scenario import build_scenario

# 9-line MEDEVAC request, line 3 (precedence)
PRECEDENCE = {
    "IMM_SURG": ("B", "Urgent-Surgical"),
    "IMM_MED": ("A", "Urgent"),
    "DELAYED": ("C", "Priority"),
    "MINIMAL": ("D", "Routine"),
}
ACUITY_TEXT = {"IMM_SURG": "Immediate, surgical", "IMM_MED": "Immediate, medical",
               "DELAYED": "Delayed", "MINIMAL": "Minimal"}
STATE_TEXT = {
    "TACEVAC": "Tactical evacuation to Role 1",
    "AWAITING": "Awaiting movement",
    "HOLD": "Stabilizing (not yet cleared to move)",
    "QUEUED_SURGERY": "Queued for surgery",
    "IN_SURGERY": "In surgery",
    "IN_TRANSIT": "In transit",
    "DONE": "Care complete",
    "DIED": "Died",
}
HOLD_RISK_H = 2.0      # horizon for the "risk if held" indicator


def _hm(t: float) -> str:
    h = int(t)
    return f"H+{h:02d}:{int(round((t - h) * 60)) % 60:02d}"


class NullPolicy:
    """After handover the engine moves nobody on its own."""
    name = "planner"

    def decide(self, sim, t):
        return []


class LiveSim(Sim):
    """Sim that keeps an operations feed of what happened."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.feed: deque = deque(maxlen=500)
        self._fid = itertools.count(1)

    def note(self, t: float, level: str, text: str, ref: Optional[dict] = None):
        self.feed.append({"id": next(self._fid), "t": round(t, 3), "level": level, "text": text,
                          "ref": ref or {}})

    def _fname(self, fid: Optional[str]) -> str:
        return self.fac[fid].name if fid in self.fac else (fid or "?")

    def _process(self, t, kind, payload, extra):
        super()._process(t, kind, payload, extra)
        if kind == EV_CAS:
            p = self.P[payload]
            lvl = "warn" if p.acuity in IMMEDIATE else "info"
            self.note(t, lvl, f"Casualty reported: {p.id} {p.service.value}, "
                              f"{ACUITY_TEXT[p.acuity.value]}, {self.zone[p.spec.zone_id].name}",
                      {"patient": p.id})
        elif kind == EV_R1:
            pass
        elif kind == EV_SURG_DONE:
            p = self.P[payload]
            if p.surgery_done and p.t_surg_end == t:
                self.note(t, "ok", f"Surgery complete: {p.id} at {self._fname(p.loc)}", {"patient": p.id})
        elif kind == EV_ARRIVE:
            m = self.missions[payload]
            n = len([pid for pid in (m.boarded or []) if self.P[pid].loc == m.dest])
            self.note(t, "ok", f"{m.asset_id} delivered {n} patient(s) to {self._fname(m.dest)}",
                      {"mission": m.id, "asset": m.asset_id})
        elif kind in (EV_LOSS_OUT, EV_LOSS_LOADED, EV_LOSS_RET):
            m = self.missions[payload]
            phase = {EV_LOSS_OUT: "outbound", EV_LOSS_LOADED: "with patients aboard",
                     EV_LOSS_RET: "returning"}[kind]
            self.note(t, "crit", f"ASSET LOST: {self.A[m.asset_id].spec.name} ({m.asset_id}) {phase}",
                      {"mission": m.id, "asset": m.asset_id})

    def _launch(self, asg, t):
        ok = super()._launch(asg, t)
        if ok and self.policy.name != "planner":
            self.note(t, "info", f"{asg.asset_id} tasked: {len(asg.patient_ids)} patient(s) "
                                 f"{self._fname(asg.origin)} to {self._fname(asg.dest)} (optimizer, pre-handover)",
                      {"asset": asg.asset_id})
        return ok

    def _kill(self, p, t, cause):
        alive = p.state not in ("DONE", "DIED")
        super()._kill(p, t, cause)
        if alive and p.state == "DIED":
            where = self._fname(p.loc) if p.loc else "point of injury"
            self.note(t, "crit", f"Patient died: {p.id} ({ACUITY_TEXT[p.acuity.value]}) at {where}, "
                                 f"{cause.replace('_', ' ').lower()}", {"patient": p.id})


@dataclass
class Proposal:
    id: int
    source: str                 # optimizer | copilot | planner
    asset_id: str
    origin: str
    dest: str
    patient_ids: List[str]
    rationale: str
    created_t: float
    status: str = "PENDING"     # PENDING, APPROVED, REJECTED, STALE
    preview: dict = field(default_factory=dict)
    decided_t: Optional[float] = None
    note: str = ""

    def to_dict(self) -> dict:
        return {"id": self.id, "source": self.source, "asset_id": self.asset_id, "origin": self.origin,
                "dest": self.dest, "patient_ids": self.patient_ids, "rationale": self.rationale,
                "created_t": round(self.created_t, 3), "status": self.status, "preview": self.preview,
                "decided_t": self.decided_t, "note": self.note}


class LiveSession:
    def __init__(self, surge_scale: float = 1.0, threats_on: bool = True, closures_on: bool = True,
                 c17_count: int = 3, hospital_ship: bool = True, seed: int = 1, start_h: float = 12.0):
        self.options = dict(surge_scale=surge_scale, threats_on=threats_on, closures_on=closures_on,
                            c17_count=c17_count, hospital_ship=hospital_ship, seed=seed, start_h=start_h)
        self.sc = build_scenario(surge_scale=surge_scale, threats_on=threats_on, closures_on=closures_on,
                                 c17_count=c17_count, hospital_ship=hospital_ship, seed=seed)
        self.sim = LiveSim(self.sc, generate_casualties(self.sc, seed), OptimizedPolicy(), seed=seed)
        self.lock = threading.RLock()
        self.proposals: Dict[int, Proposal] = {}
        self._pid = itertools.count(1)
        self.chat: List[dict] = []          # copilot transcript (text only)
        self.handover_h = start_h
        self.sim.run_until(start_h)
        self.sim.policy = NullPolicy()
        self.deaths_at_handover = self._count("DIED")
        self._announced = set()
        self._announce_windows(0.0, start_h, quiet=True)
        self.sim.note(start_h, "info", f"Planner has the watch at {_hm(start_h)}. From now on nothing moves "
                                       f"without planner approval.")

    # ------------------------------------------------------------ helpers
    @property
    def t(self) -> float:
        return self.sim.t

    def _count(self, state: str) -> int:
        return sum(1 for p in self.sim.P.values() if p.state == state)

    def _announce_windows(self, t0: float, t1: float, quiet: bool = False):
        sim = self.sim
        for c in self.sc.closures:
            for edge, txt, lvl in ((c.start_h, "CLOSED", "crit"), (c.end_h, "reopened", "ok")):
                key = ("c", c.facility_id, edge)
                if t0 - 1e-9 <= edge <= t1 + 1e-9 and key not in self._announced:
                    self._announced.add(key)
                    if not quiet:
                        sim.note(edge, lvl, f"{sim._fname(c.facility_id)} {txt}"
                                            + (f" ({c.reason})" if txt == "CLOSED" and c.reason else ""),
                                 {"facility": c.facility_id})
        for th in self.sc.threats:
            for edge, txt, lvl in ((th.start_h, "now ACTIVE", "warn"), (th.end_h, "lifted", "ok")):
                key = ("t", th.id, edge)
                if t0 - 1e-9 <= edge <= t1 + 1e-9 and key not in self._announced:
                    self._announced.add(key)
                    if not quiet:
                        sim.note(edge, lvl, f"Threat {th.name} {txt}", {"threat": th.id})

    def hold_risk(self, p) -> Optional[float]:
        """Notional probability of death within HOLD_RISK_H hours at the current hazard."""
        if p.state in ("DONE", "DIED", "PRE"):
            return None
        return 1 - math.exp(-self.sim._rate_now(p) * HOLD_RISK_H)

    def threats_on_path(self, mode, a, b, t0, t1) -> List[str]:
        out = []
        for th in self.sc.threats:
            if th.end_h <= t0 or th.start_h >= t1 or th.loss_prob.get(mode.value, 0) <= 0:
                continue
            if path_intersects(a, b, (th.lat, th.lon), th.radius_km):
                out.append(th.name)
        return out

    # ------------------------------------------------------------ clock
    def advance(self, minutes: float) -> None:
        with self.lock:
            t0 = self.t
            t1 = min(t0 + minutes / 60.0, self.sim.end_time)
            self._announce_windows(t0 + 1e-6, t1)
            self.sim.run_until(t1)
            self._refresh_pending()

    def _refresh_pending(self):
        for pr in self.proposals.values():
            if pr.status == "PENDING":
                pv = self.preview(pr.asset_id, pr.origin, pr.dest, pr.patient_ids)
                pr.preview = pv
                if not pv["ok"]:
                    pr.status = "STALE"
                    pr.note = "; ".join(pv["problems"])
                    pr.decided_t = round(self.t, 3)

    # ------------------------------------------------------------ validation
    def preview(self, asset_id: str, origin: str, dest: str, patient_ids: List[str]) -> dict:
        """Check a movement against the live picture and estimate it. Never changes state."""
        sim, t = self.sim, self.t
        problems, warnings = [], []
        a = sim.A.get(asset_id)
        if a is None:
            return {"ok": False, "problems": [f"Unknown asset {asset_id}"], "warnings": []}
        if not a.alive:
            problems.append(f"{asset_id} has been lost")
        elif a.busy or a.free_at > t + 1e-9:
            problems.append(f"{asset_id} is tasked until {_hm(a.free_at)}")
        o, d = sim.fac.get(origin), sim.fac.get(dest)
        if o is None or d is None:
            return {"ok": False, "problems": problems + [f"Unknown facility {origin if o is None else dest}"],
                    "warnings": []}
        if not ((o.role == 1 and d.role in (2, 3)) or (o.role == 2 and d.role == 3) or (o.role == 3 and d.role == 4)):
            problems.append(f"Role {o.role} to Role {d.role} is not an allowed hop "
                            "(R1 to R2/R3, R2 to R3, R3 to R4)")
        pts = []
        if not patient_ids:
            problems.append("No patients selected")
        for pid in patient_ids:
            p = sim.P.get(pid)
            if p is None or p.state == "PRE":
                problems.append(f"Unknown patient {pid}")
                continue
            pts.append(p)
            if p.loc != origin:
                problems.append(f"{pid} is not at {o.name}")
            elif p.state == "HOLD":
                problems.append(f"{pid} is not cleared to move until {_hm(p.ready_t)}")
            elif p.state != "AWAITING":
                problems.append(f"{pid} is {STATE_TEXT.get(p.state, p.state).lower()}")
            elif p.assigned is not None:
                problems.append(f"{pid} is already manifested on another mission")
            if d.role > p.final_role:
                problems.append(f"{pid} needs care only to Role {p.final_role}")
        if len(pts) > a.spec.litters:
            problems.append(f"{asset_id} carries {a.spec.litters} litters; {len(pts)} selected")
        free = sim.free_beds(dest)
        if free < len(pts):
            problems.append(f"{d.name} has {max(0, free)} bed(s) free")
        spec = a.spec
        d1, d2, d3 = sim.dist(spec.base_id, origin), sim.dist(origin, dest), sim.dist(dest, spec.base_id)
        if d1 + d2 > spec.range_km or d3 > spec.range_km:
            problems.append(f"Out of range for {asset_id} ({int(d1 + d2)} km loaded leg, range {int(spec.range_km)} km)")
        plan = sim.plan(asset_id, origin, dest, t)
        out = {"ok": False, "problems": problems, "warnings": warnings}
        if plan is None:
            if not any("range" in x for x in problems):
                problems.append("Origin or destination closed at the planned time")
            return out
        b, ol, dl = sim.node_ll(spec.base_id), sim.node_ll(origin), sim.node_ll(dest)
        crossed = sorted(set(self.threats_on_path(spec.mode, b, ol, t, plan.t_pickup)
                             + self.threats_on_path(spec.mode, ol, dl, plan.t_pickup, plan.t_deliver)
                             + self.threats_on_path(spec.mode, dl, b, plan.t_deliver, plan.t_return)))
        if plan.risk_total >= 0.10:
            warnings.append(f"High route risk {plan.risk_total:.0%} ({', '.join(crossed)})")
        elif crossed:
            warnings.append(f"Route crosses {', '.join(crossed)}")
        icu = [p for p in pts if p.needs_icu]
        if len(icu) > spec.crit_slots:
            warnings.append(f"{len(icu) - spec.crit_slots} ICU patient(s) without an en-route critical-care slot")
        svc = {p.service for p in pts}
        if any(s != spec.service for s in svc):
            warnings.append("Cross-service lift (joint movement)")
        held = sum(self.hold_risk(p) or 0 for p in pts)
        out.update({
            "ok": not problems,
            "t_pickup": round(plan.t_pickup, 3), "t_deliver": round(plan.t_deliver, 3),
            "t_free": round(plan.t_free, 3),
            "risk_total": round(plan.risk_total, 4), "risk_loaded": round(plan.risk_load, 4),
            "threats": crossed, "distance_km": int(d2),
            "expected_hold_deaths_2h": round(held, 3),
        })
        return out

    # ------------------------------------------------------------ proposals
    def propose(self, source: str, asset_id: str, origin: str, dest: str, patient_ids: List[str],
                rationale: str) -> Proposal:
        with self.lock:
            pr = Proposal(next(self._pid), source, asset_id, origin, dest, list(patient_ids), rationale,
                          self.t, preview=self.preview(asset_id, origin, dest, patient_ids))
            self.proposals[pr.id] = pr
            return pr

    def recommend(self) -> List[Proposal]:
        """Ask the optimizer for a dispatch plan; replace its earlier pending proposals."""
        with self.lock:
            for pr in self.proposals.values():
                if pr.source == "optimizer" and pr.status == "PENDING":
                    pr.status, pr.note, pr.decided_t = "STALE", "superseded by a newer recommendation", round(self.t, 3)
            out = []
            for asg in OptimizedPolicy().decide(self.sim, self.t):
                out.append(self.propose("optimizer", asg.asset_id, asg.origin, asg.dest, asg.patient_ids,
                                        self._explain(asg)))
            return out

    def _explain(self, asg: Assignment) -> str:
        sim = self.sim
        pts = [sim.P[i] for i in asg.patient_ids]
        lead = max(pts, key=lambda p: sim.base_rate(p))
        a, d = sim.A[asg.asset_id].spec, sim.fac[asg.dest]
        pl = sim.plan(asg.asset_id, asg.origin, asg.dest, self.t)
        bits = [f"Lead patient {lead.id} ({ACUITY_TEXT[lead.acuity.value]}), waiting "
                f"{max(0.0, self.t - lead.ready_t):.1f} h at {sim.fac[asg.origin].name}."]
        if pl:
            bits.append(f"{a.name} delivers to {d.name} at {_hm(pl.t_deliver)}, route risk {pl.risk_total:.0%}.")
        if lead.needs_dcs and not lead.surgery_done and d.or_tables:
            bits.append(f"Surgical queue at destination about {sim.queue_wait_estimate(asg.dest, self.t):.1f} h.")
        if len(pts) > 1:
            bits.append(f"Bundles {len(pts)} compatible patients.")
        if sim.fac[asg.origin].role == 1 and d.role == 3:
            bits.append("Bypasses Role 2 to reach definitive surgery sooner.")
        return " ".join(bits)

    def approve(self, pid: int) -> Proposal:
        with self.lock:
            pr = self.proposals.get(pid)
            if pr is None:
                raise KeyError(pid)
            if pr.status != "PENDING":
                raise ValueError(f"proposal {pid} is {pr.status.lower()}")
            pv = self.preview(pr.asset_id, pr.origin, pr.dest, pr.patient_ids)
            pr.preview = pv
            pr.decided_t = round(self.t, 3)
            if not pv["ok"]:
                pr.status, pr.note = "STALE", "; ".join(pv["problems"])
                return pr
            if not self.sim._launch(Assignment(pr.asset_id, pr.origin, pr.dest, pr.patient_ids), self.t):
                pr.status, pr.note = "STALE", "engine rejected the movement"
                return pr
            pr.status = "APPROVED"
            self.sim.note(self.t, "info", f"APPROVED #{pr.id} ({pr.source}): {pr.asset_id} moving "
                                          f"{len(pr.patient_ids)} patient(s) {self.sim._fname(pr.origin)} to "
                                          f"{self.sim._fname(pr.dest)}, ETA {_hm(pv['t_deliver'])}",
                          {"asset": pr.asset_id})
            # other pending proposals may now conflict
            self._refresh_pending()
            return pr

    def reject(self, pid: int, reason: str = "") -> Proposal:
        with self.lock:
            pr = self.proposals.get(pid)
            if pr is None:
                raise KeyError(pid)
            if pr.status == "PENDING":
                pr.status, pr.note, pr.decided_t = "REJECTED", reason, round(self.t, 3)
            return pr

    # ------------------------------------------------------------ views
    def patient_view(self, p) -> dict:
        sim, t = self.sim, self.t
        m = sim.missions.get(p.assigned) if p.assigned is not None else None
        prec = PRECEDENCE[p.acuity.value]
        loc = p.loc or sim.zone[p.spec.zone_id].r1_id
        hr = self.hold_risk(p)
        return {
            "id": p.id, "service": p.service.value, "acuity": p.acuity.value,
            "acuity_text": ACUITY_TEXT[p.acuity.value], "precedence": prec[0], "precedence_text": prec[1],
            "final_role": p.final_role, "needs_dcs": p.needs_dcs, "surgery_done": p.surgery_done,
            "needs_icu": p.needs_icu, "state": "MANIFESTED" if (p.state == "AWAITING" and m) else p.state,
            "state_text": "Manifested, awaiting pickup" if (p.state == "AWAITING" and m) else STATE_TEXT.get(p.state, p.state),
            "loc": p.loc, "loc_name": sim._fname(loc), "loc_role": sim.fac[loc].role if loc in sim.fac else 0,
            "zone": p.spec.zone_id, "zone_name": sim.zone[p.spec.zone_id].name,
            "t_injury": round(p.spec.t0, 3), "ready_t": round(p.ready_t, 3),
            "waiting_h": round(t - p.ready_t, 2) if (p.state == "AWAITING" and not m) else None,
            "mission": m.id if m else None, "asset": m.asset_id if m else None,
            "dest": m.dest if m else None, "dest_name": sim._fname(m.dest) if m else None,
            "eta": round(m.plan.t_deliver, 3) if m else None,
            "hold_risk_2h": round(hr, 4) if hr is not None else None,
            "t_death": round(p.t_death, 3) if p.t_death is not None else None,
            "t_done": round(p.t_done, 3) if p.t_done is not None else None,
            "legal_dests": legal_dest_ids(sim, p, True) if (p.state == "AWAITING" and p.loc and not m) else [],
        }

    def patient_detail(self, pid: str) -> dict:
        p = self.sim.P.get(pid)
        if p is None or p.state == "PRE":
            raise KeyError(pid)
        v = self.patient_view(p)
        v["log"] = [{"t": t, "text": txt} for t, txt in p.log]
        v["nine_line"] = self.nine_line(p)
        return v

    def nine_line(self, p) -> List[dict]:
        sim = self.sim
        loc = p.loc or sim.zone[p.spec.zone_id].r1_id
        f = sim.fac.get(loc)
        prec = PRECEDENCE[p.acuity.value]
        return [
            {"line": 1, "label": "Location", "value": f"{f.name} ({f.lat:.2f}, {f.lon:.2f})" if f else loc},
            {"line": 2, "label": "Radio frequency / call sign", "value": "Not modeled"},
            {"line": 3, "label": "Patients by precedence", "value": f"1 x {prec[0]} ({prec[1]})"},
            {"line": 4, "label": "Special equipment", "value": "Ventilator / critical care" if p.needs_icu else "None"},
            {"line": 5, "label": "Patients by type", "value": "1 x Ambulatory" if p.acuity == Acuity.MINIMAL else "1 x Litter"},
            {"line": 6, "label": "Security at pickup site", "value": "Not modeled (see threat overlay)"},
            {"line": 7, "label": "Method of marking", "value": "Not modeled"},
            {"line": 8, "label": "Nationality and status", "value": f"US military ({p.service.value})"},
            {"line": 9, "label": "CBRN contamination", "value": "None reported"},
        ]

    def _asset_view(self, a) -> dict:
        sim, t = self.sim, self.t
        spec = a.spec
        base = sim.node_ll(spec.base_id)
        status, pos, mid, legs = "AVAILABLE", base, None, None
        m = None
        for mm in sim.missions.values():
            if mm.asset_id == a.id and mm.t_depart <= t + 1e-9 and (m is None or mm.id > m.id):
                m = mm
        if not a.alive:
            status = "LOST"
            pos = None
        elif m is not None and t < m.plan.t_free - 1e-9:
            pl, mid = m.plan, m.id
            o, d = sim.node_ll(m.origin), sim.node_ll(m.dest)
            if t < pl.t_pickup:
                status, pos = "OUTBOUND", gc_interpolate(base, o, (t - m.t_depart) / max(1e-6, pl.t_pickup - m.t_depart))
            elif t < pl.t_deliver:
                status, pos = "LOADED", gc_interpolate(o, d, (t - pl.t_pickup) / max(1e-6, pl.t_deliver - pl.t_pickup))
            elif t < pl.t_return:
                status, pos = "RETURNING", gc_interpolate(d, base, (t - pl.t_deliver) / max(1e-6, pl.t_return - pl.t_deliver))
            else:
                status, pos = "SERVICING", base
            legs = {"base": spec.base_id, "origin": m.origin, "dest": m.dest,
                    "t_depart": round(m.t_depart, 3), "t_pickup": round(pl.t_pickup, 3),
                    "t_deliver": round(pl.t_deliver, 3), "t_return": round(pl.t_return, 3),
                    "t_free": round(pl.t_free, 3), "patients": m.patient_ids, "risk": round(pl.risk_total, 4)}
        return {"id": a.id, "name": spec.name, "mode": spec.mode.value, "service": spec.service.value,
                "base": spec.base_id, "base_name": sim.bases[spec.base_id].name, "litters": spec.litters,
                "crit_slots": spec.crit_slots, "speed_kmh": spec.speed_kmh, "range_km": spec.range_km,
                "status": status, "mission": mid, "leg": legs,
                "free_at": round(a.free_at, 3) if status not in ("AVAILABLE", "LOST") else None,
                "lat": round(pos[0], 4) if pos else None, "lon": round(pos[1], 4) if pos else None,
                "sorties": a.missions}

    def _facility_view(self, f) -> dict:
        sim, t = self.sim, self.t
        fs = sim.F[f.id]
        closed = sim.closed(f.id, t)
        nxt = next((c for c in sorted(self.sc.closures, key=lambda c: c.start_h)
                    if c.facility_id == f.id and c.end_h > t), None)
        waiting = [p for p in sim.P.values() if p.loc == f.id and p.state in ("AWAITING", "HOLD")]
        beds = None if f.role == 1 else f.beds
        free = None if f.role == 1 else sim.free_beds(f.id)
        qwait = sim.queue_wait_estimate(f.id, t) if f.or_tables else 0.0
        if f.role == 1:
            status = "RED" if closed else ("AMBER" if sum(1 for p in waiting if p.acuity in IMMEDIATE) else "GREEN")
        else:
            frac = free / max(1, beds)
            status = ("RED" if closed or free <= 0 or frac < 0.15 else
                      "AMBER" if frac < 0.35 or qwait > 2.0 else "GREEN")
        return {"id": f.id, "name": f.name, "role": f.role, "service": f.service.value,
                "system_type": f.system_type, "afloat": f.afloat, "lat": f.lat, "lon": f.lon,
                "beds": beds, "occupied": len(fs.occ) if f.role > 1 else None, "inbound": fs.inbound,
                "free": free, "or_tables": f.or_tables, "on_table": len(fs.on_table),
                "surgery_queue": len(fs.queue), "queue_wait_h": round(qwait, 2),
                "awaiting_evac": sum(1 for p in waiting if p.state == "AWAITING"),
                "stabilizing": sum(1 for p in waiting if p.state == "HOLD"),
                "urgent_waiting": sum(1 for p in waiting if p.acuity in IMMEDIATE),
                "closed": closed, "status": status,
                "closure": ({"start_h": nxt.start_h, "end_h": nxt.end_h, "reason": nxt.reason} if nxt else None)}

    def state(self, include_feed: int = 120) -> dict:
        with self.lock:
            sim, t = self.sim, self.t
            pts = [self.patient_view(p) for p in sim.P.values() if p.state != "PRE"]
            pts.sort(key=lambda v: (v["state"] in ("DONE", "DIED"), ACUITY_RANK[Acuity(v["acuity"])],
                                    -(v["hold_risk_2h"] or 0)))
            assets = [self._asset_view(a) for a in sim.A.values()]
            facs = [self._facility_view(f) for f in self.sc.facilities]
            threats = [{"id": th.id, "name": th.name, "lat": th.lat, "lon": th.lon, "radius_km": th.radius_km,
                        "start_h": th.start_h, "end_h": th.end_h,
                        "active": th.start_h <= t < th.end_h, "upcoming": t < th.start_h}
                       for th in self.sc.threats]
            st = lambda s: sum(1 for p in pts if p["state"] == s)
            kpi = {
                "reported": len(pts),
                "awaiting": st("AWAITING"),
                "urgent_awaiting": sum(1 for p in pts if p["state"] == "AWAITING" and p["precedence"] in ("A", "B")),
                "stabilizing": st("HOLD"),
                "in_transit": st("IN_TRANSIT") + st("MANIFESTED"),
                "in_surgery": st("IN_SURGERY") + st("QUEUED_SURGERY"),
                "complete": st("DONE"),
                "died": st("DIED"),
                "died_since_handover": st("DIED") - self.deaths_at_handover,
                "lift_available": sum(1 for a in assets if a["status"] == "AVAILABLE"),
                "lift_total": sum(1 for a in assets if a["status"] != "LOST"),
                "lift_lost": sum(1 for a in assets if a["status"] == "LOST"),
                "beds_free_r2": sum(f["free"] for f in facs if f["role"] == 2 and not f["closed"]),
                "beds_free_r3": sum(f["free"] for f in facs if f["role"] == 3 and not f["closed"]),
                "pending_proposals": sum(1 for p in self.proposals.values() if p.status == "PENDING"),
            }
            return {
                "t": round(t, 3), "clock": _hm(t), "handover_h": self.handover_h,
                "end_h": sim.end_time, "horizon_h": self.sc.horizon_h, "options": self.options,
                "scenario": self.sc.name, "notional": True,
                "kpi": kpi, "patients": pts, "assets": assets, "facilities": facs, "threats": threats,
                "bases": [{"id": b.id, "name": b.name, "lat": b.lat, "lon": b.lon} for b in self.sc.bases],
                "proposals": [p.to_dict() for p in sorted(self.proposals.values(), key=lambda p: -p.id)][:60],
                "feed": list(sim.feed)[-include_feed:][::-1],
            }

    # compact text picture for the copilot
    def summary_text(self) -> str:
        s = self.state(include_feed=8)
        k = s["kpi"]
        lines = [f"Theater clock {s['clock']} (planner has had the watch since {_hm(self.handover_h)}). "
                 "All data notional.",
                 f"Patients reported {k['reported']}: {k['awaiting']} awaiting movement "
                 f"({k['urgent_awaiting']} urgent), {k['stabilizing']} stabilizing, {k['in_transit']} in transit, "
                 f"{k['in_surgery']} in or queued for surgery, {k['complete']} care complete, {k['died']} died "
                 f"({k['died_since_handover']} since handover).",
                 f"Lift: {k['lift_available']} of {k['lift_total']} available, {k['lift_lost']} lost. "
                 f"Free beds: Role 2 {k['beds_free_r2']}, Role 3 {k['beds_free_r3']}.",
                 f"Pending proposals: {k['pending_proposals']}."]
        reds = [f"{f['name']} ({'closed' if f['closed'] else str(f['free']) + ' free'})"
                for f in s["facilities"] if f["status"] == "RED" and f["role"] > 1]
        if reds:
            lines.append("RED facilities: " + ", ".join(reds))
        act = [th["name"] for th in s["threats"] if th["active"]]
        if act:
            lines.append("Active threats: " + ", ".join(act))
        lines.append("Recent events: " + " | ".join(f"{_hm(e['t'])} {e['text']}" for e in s["feed"][:8]))
        return "\n".join(lines)
