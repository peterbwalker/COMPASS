# COMPASS JMOC: joint patient-movement planner hub

COMPASS now opens as a joint medical operations center (JMOC) hub. The planner runs patient
movement in theater on a live clock. The optimizer and an AI copilot propose movements, and the
planner approves them. The MEDEVAC simulator underneath is the same one described in
`MEDEVAC_README.md`.

**All data is notional exercise data** (see `ASSUMPTIONS.md`). Don't use it for real-world planning.

## Run it

Use the same steps as before: `./compass.sh run` (or `.\compass.ps1 run` on Windows), then open
http://localhost:8000. The built hub is in `web/`, so you don't need Node to run it.

Set `ANTHROPIC_API_KEY` on the server to turn on the full AI copilot. Without a key, the copilot
switches to a rule-based offline mode that still reports status and passes along the optimizer's
recommendations.

## How a session works

1. **Pre-handover:** the optimizer runs the theater until the handover hour (default H+12), so the
   planner starts with patients already in the system and lift already tasked.
2. **Planner has the watch:** from then on, no patient moves unless the planner approves it.
   Use **Run** (5 min to 1 h of theater time per second) or the step buttons to advance the clock.
3. **Proposals:** these come from three places:
   - *Optimizer:* the cost-based dispatch policy. Click **Get optimizer recommendations**.
   - *AI copilot:* ask in plain language. It reads the picture through tools, checks each move,
     and puts it in the queue with a rationale. It can't approve or launch anything.
   - *Planner:* build a movement yourself in **Lift tasking**. Dispatching it launches it at once.
4. **Approval:** when the planner clicks Approve, the proposal is checked again against the live
   picture (beds, asset availability, range, closures, patient readiness). A proposal that no
   longer works is marked STALE with the reason, and is not launched.

The engine still decides outcomes (deaths, aircraft losses) from hidden random draws. The hub
never shows those draws or casualties that haven't happened yet.

## Workspaces

| Workspace | What it shows |
|---|---|
| COP | Theater map: facilities by Role and status, threat envelopes, lift in motion, a priority queue, the operations log, and a dotted line for the proposal or draft you're looking at |
| Patient movement board | Every patient with precedence, condition, location, status, wait time, 2-hour risk if held, destination and ETA; patient detail with a 9-line request and timeline |
| Capacity board | Beds (occupied, inbound, free), OR tables, surgical queue, closures and GREEN/AMBER/RED status for Roles 1 to 4 |
| Lift tasking | Every asset grouped by mode, plus a step-by-step movement builder with a live feasibility check |
| Approval queue and AI copilot | Right-hand panel: pending proposals with Approve and Reject, and the copilot chat |

**2-hour risk if held:** the notional probability that the patient dies in the next 2 hours if they
stay where they are, based on their current hazard rate.

## API (`/api/jmoc`)

`GET /state`, `POST /reset`, `POST /advance {minutes}`, `POST /recommend`, `POST /preview`,
`POST /dispatch`, `POST /proposals/{id}/approve`, `POST /proposals/{id}/reject`,
`GET /patients/{id}`, `POST /copilot {message}`, `GET /copilot/history`.

Each server process runs one shared session, so everyone who opens the hub sees the same picture.
**Scenario → Start scenario** resets it for everyone.

## Code

- `src/jmoc/live.py`: live session (clock, proposals, validation, views)
- `src/jmoc/copilot.py`: Claude tool-use copilot and offline fallback
- `src/api/jmoc_routes.py`: API
- `src/medevac/engine.py`: gained `step()` / `run_until()` so the simulation can be stepped on a clock; batch runs are unchanged
- `frontend/src/jmoc/`: hub UI. After a UI change, run `npm run build` in `frontend/`, then copy `frontend/dist/*` into `web/`.
- `tests/test_jmoc.py`

The old contested-logistics screen is no longer in the UI. Its code (`frontend/src/App.jsx`,
`src/api/app.py`) is still in the repo, and its API still runs.
