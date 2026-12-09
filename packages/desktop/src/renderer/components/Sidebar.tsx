import type { SessionSummary } from "../../shared/bridge.js";
import type { AppState } from "../state.js";

interface Props {
  app: AppState;
  recent: SessionSummary[];
  busy: boolean;
  onNew(): void;
  onResume(s: SessionSummary): void;
  onActivate(engineId: string): void;
  onClose(engineId: string): void;
  onSettings(): void;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

export function Sidebar({ app, recent, busy, onNew, onResume, onActivate, onClose, onSettings }: Props) {
  const openIds = new Set(app.order.map((id) => app.views[id]?.info.sessionId));
  return (
    <nav className="sidebar">
      <div className="brand">✂ scissor</div>
      <button className="primary block" onClick={onNew} disabled={busy}>
        {busy ? "Starting…" : "Open folder…"}
      </button>

      {app.order.length > 0 && <h3>Open</h3>}
      {app.order.map((id) => {
        const v = app.views[id]!;
        return (
          <div
            key={id}
            className={`tab ${app.active === id ? "tab-active" : ""}`}
            onClick={() => onActivate(id)}
            title={v.info.workspaceRoot}
          >
            <span className={`dot ${v.running ? "dot-running" : v.ended ? "dot-error" : "dot-ok"}`} />
            <span className="tab-name">{baseName(v.info.workspaceRoot)}</span>
            {v.prompts.length > 0 && <span className="badge">needs you</span>}
            <button
              className="tab-close"
              title="Close session"
              onClick={(e) => {
                e.stopPropagation();
                onClose(id);
              }}
            >
              ×
            </button>
          </div>
        );
      })}

      <h3>History</h3>
      <div className="history">
        {recent.filter((s) => !openIds.has(s.id)).map((s) => (
          <button key={s.id} className="history-item" onClick={() => onResume(s)} disabled={busy} title={s.workspaceRoot}>
            <span className="history-goal">{s.goal ?? "(no prompt yet)"}</span>
            <span className="history-meta">
              {baseName(s.workspaceRoot)} · {new Date(s.updatedAt).toLocaleString()}
            </span>
          </button>
        ))}
        {recent.length === 0 && <div className="muted">No saved sessions.</div>}
      </div>

      <button className="link settings-link" onClick={onSettings}>
        ⚙ Settings
      </button>
    </nav>
  );
}
