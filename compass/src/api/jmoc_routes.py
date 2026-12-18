"""FastAPI router for the JMOC planner hub (live, planner-in-the-loop MEDEVAC).

One shared live session per server process: everyone who opens the hub sees the
same theater picture, like a shared common operating picture. POST /reset starts
a new one.
"""
from __future__ import annotations

import threading
from typing import List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from src.jmoc import copilot
from src.jmoc.live import LiveSession

router = APIRouter(prefix="/api/jmoc", tags=["jmoc"])

_lock = threading.Lock()
_session: Optional[LiveSession] = None


def session() -> LiveSession:
    global _session
    with _lock:
        if _session is None:
            _session = LiveSession()
        return _session


class ResetRequest(BaseModel):
    surge_scale: float = Field(1.0, ge=0.1, le=4.0)
    threats_on: bool = True
    closures_on: bool = True
    c17_count: int = Field(3, ge=0, le=5)
    hospital_ship: bool = True
    seed: int = 1
    start_h: float = Field(12.0, ge=0, le=96)


class AdvanceRequest(BaseModel):
    minutes: float = Field(15, gt=0, le=720)


class Movement(BaseModel):
    asset_id: str
    origin: str
    dest: str
    patient_ids: List[str]
    rationale: str = ""


class RejectRequest(BaseModel):
    reason: str = ""


class CopilotRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=2000)


@router.get("/state")
def get_state():
    return session().state()


@router.post("/reset")
def reset(req: ResetRequest):
    global _session
    new = LiveSession(**req.model_dump())
    with _lock:
        _session = new
    return new.state()


@router.post("/advance")
def advance(req: AdvanceRequest):
    s = session()
    s.advance(req.minutes)
    return s.state()


@router.post("/recommend")
def recommend():
    s = session()
    prs = s.recommend()
    return {"proposals": [p.to_dict() for p in prs], "state": s.state()}


@router.post("/preview")
def preview(m: Movement):
    s = session()
    with s.lock:
        return s.preview(m.asset_id, m.origin, m.dest, m.patient_ids)


@router.post("/dispatch")
def dispatch(m: Movement):
    """Planner-built movement: queued and approved in one step (the planner is the approver)."""
    s = session()
    with s.lock:
        pr = s.propose("planner", m.asset_id, m.origin, m.dest, m.patient_ids, m.rationale or "Planner tasking")
        pr = s.approve(pr.id)
        if pr.status != "APPROVED":
            raise HTTPException(409, pr.note or "movement not possible")
        return {"proposal": pr.to_dict(), "state": s.state()}


@router.post("/proposals/{pid}/approve")
def approve(pid: int):
    s = session()
    try:
        pr = s.approve(pid)
    except KeyError:
        raise HTTPException(404, f"no proposal {pid}")
    except ValueError as exc:
        raise HTTPException(409, str(exc))
    return {"proposal": pr.to_dict(), "state": s.state()}


@router.post("/proposals/{pid}/reject")
def reject(pid: int, req: RejectRequest):
    s = session()
    try:
        pr = s.reject(pid, req.reason)
    except KeyError:
        raise HTTPException(404, f"no proposal {pid}")
    return {"proposal": pr.to_dict(), "state": s.state()}


@router.get("/patients/{pid}")
def patient(pid: str):
    s = session()
    with s.lock:
        try:
            return s.patient_detail(pid)
        except KeyError:
            raise HTTPException(404, f"no patient {pid}")


@router.get("/copilot/history")
def copilot_history():
    return session().chat


@router.post("/copilot")
def ask_copilot(req: CopilotRequest):
    s = session()
    try:
        out = copilot.ask(s, req.message)
    except Exception as exc:  # LLM / network failure
        raise HTTPException(502, f"copilot failed: {type(exc).__name__}: {str(exc)[:200]}")
    out["state"] = s.state()
    return out
