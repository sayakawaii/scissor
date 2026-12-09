import { useState } from "react";
import type { SessionView } from "../state.js";

const TODO_MARK = { pending: "○", in_progress: "◐", completed: "●", cancelled: "⊘" } as const;

/** Right-hand context: task list, working memory, token usage, engine log. */
export function SidePanel({ view }: { view: SessionView }) {
  const [showLogs, setShowLogs] = useState(false);
  const { todos, scratchpad, usage, info } = view;
  return (
    <aside className="side">
      <section>
        <h3>Session</h3>
        <div className="kv">
          <span>model</span>
          <span title={info.model}>{info.model}</span>
          <span>approval</span>
          <span>{info.approvalPolicy}</span>
          <span>sandbox</span>
          <span>{info.sandbox}</span>
          <span>tokens</span>
          <span>
            {usage.promptTokens.toLocaleString()} in · {usage.completionTokens.toLocaleString()} out
          </span>
        </div>
      </section>
      <section>
        <h3>Tasks</h3>
        {todos.length === 0 ? (
          <div className="muted">No task list yet.</div>
        ) : (
          <ul className="todos">
            {todos.map((t) => (
              <li key={t.id} className={`todo todo-${t.status}`}>
                <span className="todo-mark">{TODO_MARK[t.status]}</span> {t.content}
              </li>
            ))}
          </ul>
        )}
      </section>
      {(scratchpad.goal || scratchpad.nextStep || scratchpad.lastError) && (
        <section>
          <h3>Working memory</h3>
          {scratchpad.goal && <p><b>Goal</b> {scratchpad.goal}</p>}
          {scratchpad.nextStep && <p><b>Next</b> {scratchpad.nextStep}</p>}
          {scratchpad.lastError && <p className="error-text"><b>Last error</b> {scratchpad.lastError}</p>}
        </section>
      )}
      <section>
        <button className="link" onClick={() => setShowLogs(!showLogs)}>
          {showLogs ? "▾" : "▸"} engine log ({view.logs.length})
        </button>
        {showLogs && <pre className="logs">{view.logs.join("\n") || "(empty)"}</pre>}
      </section>
    </aside>
  );
}
