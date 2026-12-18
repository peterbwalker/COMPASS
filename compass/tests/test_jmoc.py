"""Tests for the JMOC planner hub: live session, approval flow, API and copilot."""
from types import SimpleNamespace

import pytest

from src.jmoc import copilot
from src.jmoc.live import LiveSession


@pytest.fixture()
def sess():
    s = LiveSession(seed=1, start_h=12.0)
    s.advance(60)
    return s


def _first_ok(s):
    for pr in s.recommend():
        if pr.preview["ok"]:
            return pr
    pytest.skip("optimizer had nothing to recommend at this time")


def test_nothing_moves_after_handover_without_approval():
    s = LiveSession(seed=1, start_h=12.0)
    n_missions = len(s.sim.missions)
    s.advance(240)
    assert len(s.sim.missions) == n_missions
    assert s.state()["kpi"]["awaiting"] > 0


def test_state_hides_future_casualties(sess):
    st = sess.state()
    assert all(p["t_injury"] <= st["t"] + 1e-6 for p in st["patients"])
    assert st["notional"] is True
    assert {"patients", "assets", "facilities", "threats", "proposals", "feed", "kpi"} <= set(st)


def test_approve_launches_and_logs(sess):
    pr = _first_ok(sess)
    before = len(sess.sim.missions)
    out = sess.approve(pr.id)
    assert out.status == "APPROVED"
    assert len(sess.sim.missions) == before + 1
    assert any(f"APPROVED #{pr.id}" in e["text"] for e in sess.state()["feed"])
    with pytest.raises(ValueError):
        sess.approve(pr.id)


def test_conflicting_proposal_goes_stale(sess):
    pr = _first_ok(sess)
    dup = sess.propose("copilot", pr.asset_id, pr.origin, pr.dest, pr.patient_ids, "duplicate")
    sess.approve(pr.id)
    assert sess.proposals[dup.id].status == "STALE"


def test_preview_explains_problems(sess):
    pv = sess.preview("UH60_1", "R2_BATANES", "R4_TRIPLER", ["P0001"])
    assert not pv["ok"]
    text = " ".join(pv["problems"])
    assert "not an allowed hop" in text and "range" in text


def test_reject(sess):
    pr = _first_ok(sess)
    assert sess.reject(pr.id, "hold for weather").status == "REJECTED"


def test_api_flow():
    from fastapi.testclient import TestClient
    from src.api.main import app

    c = TestClient(app)
    st = c.post("/api/jmoc/reset", json={"seed": 2, "start_h": 14}).json()
    assert st["clock"] == "H+14:00"
    st = c.post("/api/jmoc/advance", json={"minutes": 90}).json()
    assert st["t"] == pytest.approx(15.5)
    rec = c.post("/api/jmoc/recommend").json()
    ok = [p for p in rec["proposals"] if p["preview"]["ok"]]
    if ok:
        r = c.post(f"/api/jmoc/proposals/{ok[0]['id']}/approve").json()
        assert r["proposal"]["status"] == "APPROVED"
    bad = c.post("/api/jmoc/dispatch", json={"asset_id": "UH60_1", "origin": "R2_BATANES",
                                             "dest": "R4_TRIPLER", "patient_ids": ["P0001"]})
    assert bad.status_code == 409
    pid = st["patients"][0]["id"]
    d = c.get(f"/api/jmoc/patients/{pid}").json()
    assert len(d["nine_line"]) == 9
    assert c.get("/api/jmoc/patients/P9999").status_code == 404


def test_offline_copilot(sess, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    out = copilot.ask(sess, "what are the bed and surgical capacity problems?")
    assert out["mode"] == "offline" and "Offline copilot" in out["reply"]
    out = copilot.ask(sess, "recommend movements")
    assert all(p["source"] == "optimizer" for p in out["proposals"])


class FakeClient:
    """Plays a scripted tool-use conversation: summary, preview, propose, then answer."""

    def __init__(self, move):
        self.move = move
        self.calls = 0
        self.messages = self

    def create(self, **kw):
        self.calls += 1
        tu = lambda i, name, inp: SimpleNamespace(type="tool_use", id=f"t{i}", name=name, input=inp)
        if self.calls == 1:
            return SimpleNamespace(content=[tu(1, "get_theater_summary", {}), tu(2, "list_patients", {"filter": "urgent"})])
        if self.calls == 2:
            return SimpleNamespace(content=[tu(3, "preview_movement", {k: self.move[k] for k in
                                                                     ("asset_id", "origin", "dest", "patient_ids")})])
        if self.calls == 3:
            return SimpleNamespace(content=[tu(4, "propose_movement", {**self.move, "rationale": "fastest OR"})])
        # final turn must have seen tool results for every call
        last = kw["messages"][-1]["content"]
        assert last[0]["type"] == "tool_result" and "queued" in last[0]["content"]
        return SimpleNamespace(content=[SimpleNamespace(type="text", text="One move is in the approval queue.")])


def test_copilot_tool_loop_only_queues(sess):
    pr = _first_ok(sess)
    move = {"asset_id": pr.asset_id, "origin": pr.origin, "dest": pr.dest, "patient_ids": pr.patient_ids}
    sess.reject(pr.id)
    n_missions = len(sess.sim.missions)
    out = copilot.ask(sess, "get the urgent surgical patients moving", client=FakeClient(move))
    assert out["mode"] == "llm" and out["reply"].startswith("One move")
    assert out["tools"] == ["get_theater_summary", "list_patients", "preview_movement", "propose_movement"]
    assert len(out["proposals"]) == 1 and out["proposals"][0]["status"] == "PENDING"
    assert len(sess.sim.missions) == n_missions          # the copilot never launches anything
    assert len(sess.chat) == 2
