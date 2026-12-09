import { useEffect, useRef, useState } from "react";
import type { EvalRecord, EvalSuite } from "../../shared/bridge.js";
import { fmtDuration, fmtPercent, splitList } from "../format.js";
import { cleanIpcError, passRateSeries, type EvalState } from "../state.js";

const api = window.scissor;

interface Props {
  state: EvalState;
  onStart(): void;
  onFailed(): void;
  /** Bumped when a run finishes so history reloads. */
  historyKey: number;
}

export function EvalsPage({ state, onStart, onFailed, historyKey }: Props) {
  const [suite, setSuite] = useState<EvalSuite>("eval");
  const [provider, setProvider] = useState("");
  const [tasks, setTasks] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<EvalRecord[]>([]);
  const [viewing, setViewing] = useState<EvalRecord | null>(null);
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    void api.evalHistory().then(setHistory, () => setHistory([]));
  }, [historyKey]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.lines]);

  const start = async () => {
    setError(null);
    setViewing(null);
    try {
      onStart();
      await api.evalStart({
        suite,
        ...(provider.trim() ? { provider: provider.trim().replace(/\s+/g, "") } : {}),
        tasks: splitList(tasks),
      });
    } catch (err) {
      onFailed();
      setError(cleanIpcError(err));
    }
  };

  const shown = viewing ?? (state.running ? undefined : state.last);
  const series = passRateSeries(history, suite);

  return (
    <div className="page">
      <div className="page-head">
        <h2>Evals</h2>
      </div>
      <p className="muted">
        Runs the scissor CLI against real tasks with a real model. <code>eval</code> is the smoke floor;{" "}
        <code>bench</code> is the harder suite. Each run spends API credits.
      </p>

      <div className="form-row">
        <label className="radio">
          <input type="radio" checked={suite === "eval"} onChange={() => setSuite("eval")} disabled={state.running} /> eval
        </label>
        <label className="radio">
          <input type="radio" checked={suite === "bench"} onChange={() => setSuite("bench")} disabled={state.running} /> bench
        </label>
        <input
          placeholder="provider(s), e.g. deepseek or all (default: configured)"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
          disabled={state.running}
        />
        <input
          placeholder="task ids (default: all)"
          value={tasks}
          onChange={(e) => setTasks(e.target.value)}
          disabled={state.running}
        />
        {state.running ? (
          <button className="danger" onClick={() => void api.evalCancel()}>
            Cancel
          </button>
        ) : (
          <button className="primary" onClick={() => void start()}>
            Run {suite}
          </button>
        )}
      </div>
      {error && <div className="notice notice-error">{error}</div>}

      {(state.running || state.lines.length > 0) && (
        <pre className="logs eval-log" ref={logRef}>
          {state.lines.join("\n") || "Starting…"}
        </pre>
      )}

      {shown && <EvalResult record={shown} />}

      <h3>History ({suite})</h3>
      {series.length > 0 && (
        <div className="bars small" aria-label="Pass rate history">
          {series.map((p) => (
            <div key={p.id} className="bar-col" title={p.label}>
              <div className={`bar ${p.rate === 1 ? "bar-ok" : p.rate < 0.5 ? "bar-err" : ""}`} style={{ height: `${Math.max(3, p.rate * 100)}%` }} />
            </div>
          ))}
        </div>
      )}
      <div className="history-list">
        {history
          .filter((r) => r.suite === suite)
          .map((r) => (
            <button key={r.id} className={`history-item ${viewing?.id === r.id ? "tab-active" : ""}`} onClick={() => setViewing(r)}>
              <span className="history-goal">
                {r.error ? <span className="error-text">{r.error}</span> : `${r.passed}/${r.total} passed`} · {r.provider}/{r.model}
              </span>
              <span className="history-meta">
                {new Date(r.startedAt).toLocaleString()} · {fmtDuration(r.durationMs)}
              </span>
            </button>
          ))}
        {history.every((r) => r.suite !== suite) && <div className="muted">No saved {suite} runs.</div>}
      </div>
    </div>
  );
}

function EvalResult({ record }: { record: EvalRecord }) {
  if (record.error) return <div className="notice notice-warn">{record.error}</div>;
  return (
    <div className="eval-result">
      <h3>
        {record.passed}/{record.total} passed ({fmtPercent(record.total ? record.passed / record.total : 0)}) ·{" "}
        {record.provider}/{record.model} · {fmtDuration(record.durationMs)}
      </h3>
      <table className="grid">
        <thead>
          <tr>
            <th />
            <th>Task</th>
            <th className="num">Turns</th>
            <th className="num">Time</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {record.results.map((t) => (
            <tr key={t.taskId}>
              <td className={t.pass ? "ok-text" : "error-text"}>{t.pass ? "✓" : t.timedOut ? "⏱" : "✗"}</td>
              <td title={t.title}>{t.taskId}</td>
              <td className="num">{t.turns}</td>
              <td className="num muted">{fmtDuration(t.elapsedMs)}</td>
              <td className="muted ellipsis" title={t.detail}>
                {t.detail}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
