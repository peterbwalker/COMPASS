"""AI planner copilot for the JMOC hub.

The copilot reads the live theater picture through tools and can put movement
proposals in the planner's approval queue. It cannot approve, launch or change
anything: the planner does that in the UI, and every proposal is re-checked
against the live picture when it is approved.

With ANTHROPIC_API_KEY set it uses Claude with tool use. Without a key a small
rule-based fallback still answers status questions and surfaces the optimizer's
recommendations, so the hub works offline.
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Callable, Dict, List, Optional

from .live import ACUITY_TEXT, LiveSession, _hm

MAX_TURNS = 8
HISTORY = 12

SYSTEM = """You are the AI patient-movement copilot in a joint medical operations center (JMOC) for a \
notional INDOPACOM exercise. The human planner is in charge; you support them.

Rules:
- You can read the live theater picture with tools and put movement proposals in the planner's approval \
queue with propose_movement. You cannot approve, launch, divert or cancel anything, and you must never say \
that a movement has happened or been approved. Say it is "in the approval queue".
- Before proposing, call preview_movement and only propose movements that come back ok. Fix problems \
(wrong origin, no beds, out of range, asset busy) by choosing differently rather than proposing anyway.
- Prioritize by precedence (Urgent-Surgical and Urgent first), then by 2-hour risk if held. Prefer moves \
that get surgical patients to an open operating table fastest, keep route risk low, bundle compatible \
patients from the same origin, and use critical-care slots for ICU patients.
- Allowed hops: Role 1 to Role 2 or 3, Role 2 to Role 3, Role 3 to Role 4. A patient never goes past their \
required role.
- Quote numbers only from tool results. All data is notional exercise data; say so if the planner seems to \
treat it as real.
- Be brief and operational: short paragraphs or bullets, patient and asset ids, times as H+hh:mm. End by \
saying what is waiting for the planner's decision."""

TOOLS: List[Dict[str, Any]] = [
    {"name": "get_theater_summary", "description": "Clock, patient counts, lift and bed totals, red facilities, "
     "active threats and the latest events.", "input_schema": {"type": "object", "properties": {}}},
    {"name": "list_patients", "description": "Patients in the system. filter: 'awaiting' (ready to move, not "
     "manifested), 'urgent' (awaiting with precedence A or B), 'stabilizing', 'in_transit', 'all_active'. "
     "Optional facility_id narrows to one location.",
     "input_schema": {"type": "object", "properties": {
         "filter": {"type": "string", "enum": ["awaiting", "urgent", "stabilizing", "in_transit", "all_active"]},
         "facility_id": {"type": "string"}}, "required": ["filter"]}},
    {"name": "get_capacity", "description": "Every Role 2-4 facility: free beds, inbound, OR tables, surgical "
     "queue and wait, closures, status (GREEN/AMBER/RED).", "input_schema": {"type": "object", "properties": {}}},
    {"name": "list_lift", "description": "Lift assets with mode, service, base, litters, critical-care slots, "
     "range and status. available_only=true for assets that can be tasked now.",
     "input_schema": {"type": "object", "properties": {"available_only": {"type": "boolean"}}}},
    {"name": "get_optimizer_suggestions", "description": "What the cost-based optimizer would dispatch right "
     "now (asset, origin, destination, patients, reasoning). Suggestions only; nothing is queued.",
     "input_schema": {"type": "object", "properties": {}}},
    {"name": "preview_movement", "description": "Check one movement against the live picture: problems that "
     "block it, warnings, pickup/delivery times, route risk and threats crossed.",
     "input_schema": {"type": "object", "properties": {
         "asset_id": {"type": "string"}, "origin": {"type": "string"}, "dest": {"type": "string"},
         "patient_ids": {"type": "array", "items": {"type": "string"}}},
         "required": ["asset_id", "origin", "dest", "patient_ids"]}},
    {"name": "propose_movement", "description": "Put a movement in the planner's approval queue with a one- or "
     "two-sentence rationale. Does not execute it.",
     "input_schema": {"type": "object", "properties": {
         "asset_id": {"type": "string"}, "origin": {"type": "string"}, "dest": {"type": "string"},
         "patient_ids": {"type": "array", "items": {"type": "string"}}, "rationale": {"type": "string"}},
         "required": ["asset_id", "origin", "dest", "patient_ids", "rationale"]}},
]


def _patient_line(p: dict) -> dict:
    keep = ("id", "service", "acuity_text", "precedence", "final_role", "needs_dcs", "surgery_done", "needs_icu",
            "state_text", "loc", "loc_name", "waiting_h", "hold_risk_2h", "asset", "dest", "eta")
    out = {k: p[k] for k in keep if p.get(k) is not None}
    if p.get("eta") is not None:
        out["eta"] = _hm(p["eta"])
    return out


def run_tool(sess: LiveSession, name: str, args: dict, created: List[dict]) -> Any:
    if name == "get_theater_summary":
        return sess.summary_text()
    if name == "list_patients":
        st = sess.state(include_feed=0)
        f, fac = args.get("filter", "awaiting"), args.get("facility_id")
        sel = {
            "awaiting": lambda p: p["state"] == "AWAITING",
            "urgent": lambda p: p["state"] == "AWAITING" and p["precedence"] in ("A", "B"),
            "stabilizing": lambda p: p["state"] == "HOLD",
            "in_transit": lambda p: p["state"] in ("IN_TRANSIT", "MANIFESTED"),
            "all_active": lambda p: p["state"] not in ("DONE", "DIED"),
        }.get(f, lambda p: False)
        rows = [_patient_line(p) for p in st["patients"] if sel(p) and (not fac or p["loc"] == fac)]
        return {"count": len(rows), "patients": rows[:40], "truncated": len(rows) > 40}
    if name == "get_capacity":
        st = sess.state(include_feed=0)
        return [{k: f[k] for k in ("id", "name", "role", "service", "beds", "free", "inbound", "or_tables",
                                    "surgery_queue", "queue_wait_h", "awaiting_evac", "closed", "status", "closure")}
                for f in st["facilities"] if f["role"] > 1]
    if name == "list_lift":
        st = sess.state(include_feed=0)
        rows = [{k: a[k] for k in ("id", "name", "mode", "service", "base", "litters", "crit_slots", "range_km",
                                    "status", "free_at")} for a in st["assets"]]
        if args.get("available_only"):
            rows = [r for r in rows if r["status"] == "AVAILABLE"]
        return rows
    if name == "get_optimizer_suggestions":
        from src.medevac.policies import OptimizedPolicy
        with sess.lock:
            out = []
            for asg in OptimizedPolicy().decide(sess.sim, sess.t):
                out.append({"asset_id": asg.asset_id, "origin": asg.origin, "dest": asg.dest,
                            "patient_ids": asg.patient_ids, "reasoning": sess._explain(asg)})
            return out or "The optimizer has no dispatch to suggest right now (it holds low-acuity patients " \
                          "briefly to fill lift and avoids routes above its risk limit)."
    if name == "preview_movement":
        pv = sess.preview(args["asset_id"], args["origin"], args["dest"], list(args.get("patient_ids") or []))
        return _fmt_preview(pv)
    if name == "propose_movement":
        pr = sess.propose("copilot", args["asset_id"], args["origin"], args["dest"],
                          list(args.get("patient_ids") or []), str(args.get("rationale", ""))[:600])
        if not pr.preview.get("ok"):
            pr.status, pr.note = "STALE", "; ".join(pr.preview.get("problems", []))
            return {"queued": False, "problems": pr.preview.get("problems")}
        created.append(pr.to_dict())
        return {"queued": True, "proposal_id": pr.id, "status": "awaiting planner approval"}
    return {"error": f"unknown tool {name}"}


def _fmt_preview(pv: dict) -> dict:
    out = dict(pv)
    for k in ("t_pickup", "t_deliver", "t_free"):
        if k in out:
            out[k] = _hm(out[k])
    return out


def _anthropic_client():
    import anthropic
    return anthropic.Anthropic()


def ask(sess: LiveSession, message: str, client: Any = None) -> dict:
    """One planner turn. Returns {reply, proposals, tools, mode}."""
    created: List[dict] = []
    if client is None and not os.environ.get("ANTHROPIC_API_KEY"):
        reply = offline_reply(sess, message, created)
        _remember(sess, message, reply)
        return {"reply": reply, "proposals": created, "tools": [], "mode": "offline"}

    client = client or _anthropic_client()
    model = os.environ.get("COMPASS_COPILOT_MODEL", os.environ.get("COMPASS_MEDEVAC_MODEL", "claude-sonnet-5-5"))
    msgs: List[dict] = [dict(m) for m in sess.chat[-HISTORY:]]
    msgs.append({"role": "user", "content": f"[Theater clock {_hm(sess.t)}]\n{message}"})
    used: List[str] = []
    reply = ""
    for _ in range(MAX_TURNS):
        resp = client.messages.create(model=model, max_tokens=1500, system=SYSTEM, tools=TOOLS, messages=msgs)
        blocks = list(resp.content)
        text = "".join(getattr(b, "text", "") for b in blocks if getattr(b, "type", "") == "text")
        calls = [b for b in blocks if getattr(b, "type", "") == "tool_use"]
        if not calls:
            reply = text
            break
        msgs.append({"role": "assistant", "content": [_block_dict(b) for b in blocks]})
        results = []
        for c in calls:
            used.append(c.name)
            try:
                res = run_tool(sess, c.name, dict(c.input or {}), created)
            except Exception as exc:  # keep the loop alive on a bad argument
                res = {"error": f"{type(exc).__name__}: {exc}"}
            results.append({"type": "tool_result", "tool_use_id": c.id,
                            "content": res if isinstance(res, str) else json.dumps(res, default=str)})
        msgs.append({"role": "user", "content": results})
    else:
        reply = text or "I ran out of steps working on that. Ask again with a narrower request."
    _remember(sess, message, reply)
    return {"reply": reply, "proposals": created, "tools": used, "mode": "llm"}


def _block_dict(b) -> dict:
    if getattr(b, "type", "") == "tool_use":
        return {"type": "tool_use", "id": b.id, "name": b.name, "input": b.input}
    return {"type": "text", "text": getattr(b, "text", "")}


def _remember(sess: LiveSession, message: str, reply: str):
    sess.chat.append({"role": "user", "content": f"[Theater clock {_hm(sess.t)}]\n{message}"})
    sess.chat.append({"role": "assistant", "content": reply or "(no reply)"})
    del sess.chat[:-HISTORY]


# ------------------------------------------------------------------ offline
def offline_reply(sess: LiveSession, message: str, created: List[dict]) -> str:
    m = message.lower()
    head = "(Offline copilot: no ANTHROPIC_API_KEY on the server, so I answer from fixed rules.)\n\n"
    if re.search(r"recommend|suggest|what should|plan|move|dispatch|propose|next", m):
        prs = sess.recommend()
        for p in prs:
            if p.preview.get("ok"):
                created.append(p.to_dict())
        if not prs:
            return head + ("The optimizer has nothing to dispatch right now. It holds low-acuity patients briefly "
                           "to fill lift and avoids routes above its risk limit. Use Lift tasking to build a "
                           "movement by hand.")
        lines = [f"- #{p.id} {p.asset_id}: {', '.join(p.patient_ids)} from {sess.sim._fname(p.origin)} to "
                 f"{sess.sim._fname(p.dest)}. {p.rationale}" for p in prs]
        return head + f"{len(prs)} movement(s) are in the approval queue:\n" + "\n".join(lines)
    if re.search(r"bed|capacity|surg|\bor\b|hospital|facilit", m):
        rows = run_tool(sess, "get_capacity", {}, created)
        tight = [r for r in rows if r["status"] != "GREEN"]
        txt = "\n".join(f"- {r['name']}: {r['status']}, "
                        f"{'closed' if r['closed'] else str(r['free']) + ' beds free'}, surgical queue "
                        f"{r['surgery_queue']} (~{r['queue_wait_h']} h)" for r in tight) or "All facilities GREEN."
        return head + "Facilities not GREEN:\n" + txt
    if re.search(r"urgent|critical|priority|who|patient|waiting", m):
        res = run_tool(sess, "list_patients", {"filter": "awaiting"}, created)
        rows = res["patients"][:10]
        if not rows:
            return head + "No patients are awaiting movement."
        txt = "\n".join(f"- {r['id']} {r['precedence']} {r['acuity_text']} at {r['loc_name']}, waiting "
                        f"{r.get('waiting_h', 0):.1f} h, 2-h risk if held {r.get('hold_risk_2h', 0):.0%}"
                        for r in rows)
        return head + f"{res['count']} awaiting movement, highest risk first:\n" + txt
    return head + sess.summary_text() + "\n\nAsk me to recommend movements, show urgent patients, or show capacity."
