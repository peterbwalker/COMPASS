import { getBaseUrl } from "../api.js";

async function req(path, body) {
  const res = await fetch(`${getBaseUrl()}/api/jmoc${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = "";
    try {
      const j = await res.json();
      detail = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail);
    } catch {
      /* non-JSON */
    }
    throw new Error(detail || `${path} failed (${res.status})`);
  }
  return res.json();
}

export const jmoc = {
  state: () => req("/state"),
  reset: (opts) => req("/reset", opts),
  advance: (minutes) => req("/advance", { minutes }),
  recommend: () => req("/recommend", {}),
  preview: (m) => req("/preview", m),
  dispatch: (m) => req("/dispatch", m),
  approve: (id) => req(`/proposals/${id}/approve`, {}),
  reject: (id, reason = "") => req(`/proposals/${id}/reject`, { reason }),
  patient: (id) => req(`/patients/${id}`),
  history: () => req("/copilot/history"),
  ask: (message) => req("/copilot", { message }),
};

export const hm = (t) => {
  if (t === null || t === undefined) return "—";
  const h = Math.floor(t + 1e-9);
  const m = Math.round((t - h) * 60) % 60;
  return `H+${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};

export const PREC = {
  B: { label: "URG-SURG", long: "Urgent-Surgical", cls: "p-b" },
  A: { label: "URGENT", long: "Urgent", cls: "p-a" },
  C: { label: "PRIORITY", long: "Priority", cls: "p-c" },
  D: { label: "ROUTINE", long: "Routine", cls: "p-d" },
};

export const MODE_LABEL = {
  ROTARY: "Rotary-wing",
  TILTROTOR: "Tiltrotor",
  FIXED_WING: "Fixed-wing (tactical AE)",
  STRAT_AE: "Strategic AE",
  SURFACE: "Surface vessel",
};

export const pct = (x) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);

export const shortName = (n) => (n || "").replace(/^R\d\s+/, "").replace(/ aid station$/, "");
