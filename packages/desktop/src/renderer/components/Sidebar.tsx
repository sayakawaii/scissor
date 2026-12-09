import type { SessionSummary } from "../../shared/bridge.js";
import { baseName } from "../format.js";
import type { AppState, Page } from "../state.js";

interface Props {
  app: AppState;
  recent: SessionSummary[];
  busy: boolean;
  evalRunning: boolean;
  modKey: string;
  /** Set when the app runs from a scissor checkout and can edit itself. */
  selfEditRepo?: string;
  onNew(): void;
  onSelfEdit(): void;
  onResume(s: SessionSummary): void;
  onActivate(engineId: string): void;
  onClose(engineId: string): void;
  onPage(page: Page): void;
  onSettings(): void;
}

const PAGES: { page: Page; label: string; key: string }[] = [
  { page: "sessions", label: "Sessions", key: "S" },
  { page: "usage", label: "Usage", key: "U" },
  { page: "evals", label: "Evals", key: "E" },
  { page: "mcp", label: "MCP", key: "M" },
];

export function Sidebar(props: Props) {
  const { app, recent, busy, evalRunning, modKey, selfEditRepo, onNew, onSelfEdit, onResume, onActivate, onClose, onPage, onSettings } = props;
  const openIds = new Set(app.order.map((id) => app.views[id]?.info.sessionId));
  return (
    <nav className="sidebar">
      <div className="brand">✂ scissor</div>
      <div className="nav">
        {PAGES.map((p) => (
          <button
            key={p.page}
            className={`nav-item ${app.page === p.page ? "nav-active" : ""}`}
            onClick={() => onPage(p.page)}
            title={`${modKey}+Shift+${p.key}`}
          >
            {p.label}
            {p.page === "sessions" && app.unread.length > 0 && <span className="unread-dot" />}
            {p.page === "evals" && evalRunning && <span className="dot dot-running" />}
          </button>
        ))}
      </div>
      <button className="primary block" onClick={onNew} disabled={busy} title={`${modKey}+O`}>
        {busy ? "Starting…" : "Open folder…"}
      </button>
      {selfEditRepo && (
        <button
          className="block self-edit-btn"
          onClick={onSelfEdit}
          disabled={busy}
          title={`Let the agent modify scissor itself (${selfEditRepo}); each reload is type-checked and built, and rolled back if it fails.`}
        >
          ✂ Self-edit scissor
        </button>
      )}

      {app.order.length > 0 && <h3>Open</h3>}
      {app.order.map((id, i) => {
        const v = app.views[id]!;
        return (
          <div
            key={id}
            className={`tab ${app.active === id && app.page === "sessions" ? "tab-active" : ""}`}
            onClick={() => onActivate(id)}
            title={`${v.info.workspaceRoot}${i < 9 ? `  (${modKey}+${i + 1})` : ""}`}
          >
            <span className={`dot ${v.running ? "dot-running" : v.ended ? "dot-error" : "dot-ok"}`} />
            <span className="tab-name">{v.selfEdit ? "scissor (self-edit)" : baseName(v.info.workspaceRoot)}</span>
            {v.prompts.length > 0 ? (
              <span className="badge">needs you</span>
            ) : (
              app.unread.includes(id) && <span className="unread-dot" title="New activity" />
            )}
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

      <button className="link settings-link" onClick={onSettings} title={`${modKey}+,`}>
        ⚙ Settings
      </button>
    </nav>
  );
}
