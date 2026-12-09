import { useEffect, useState } from "react";
import type { ExperienceReport, TraceReport, UsageData } from "../../shared/bridge.js";
import { barHeights, baseName, fmtDuration, fmtPercent, fmtTokens, fmtUsd } from "../format.js";
import { cleanIpcError } from "../state.js";

const api = window.scissor;

export function UsagePage() {
  const [data, setData] = useState<UsageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<TraceReport | null>(null);
  const [experience, setExperience] = useState<ExperienceReport | null>(null);
  const [expLoading, setExpLoading] = useState(false);

  const refresh = () => {
    setError(null);
    api.usage().then(setData, (err) => setError(cleanIpcError(err)));
  };
  useEffect(refresh, []);

  useEffect(() => {
    setDetail(null);
    if (selected) void api.traceDetail(selected).then(setDetail, () => setDetail(null));
  }, [selected]);

  const loadExperience = () => {
    setExpLoading(true);
    api
      .experience()
      .then(setExperience, (err) => setError(cleanIpcError(err)))
      .finally(() => setExpLoading(false));
  };

  if (error) return <div className="page"><div className="notice notice-error">{error}</div></div>;
  if (!data) return <div className="page muted">Loading…</div>;

  const totals = data.daily.reduce(
    (acc, d) => ({ cost: acc.cost + d.costUsd, sessions: acc.sessions + d.sessions, tokens: acc.tokens + d.tokens }),
    { cost: 0, sessions: 0, tokens: 0 },
  );
  const heights = barHeights(data.daily.map((d) => d.costUsd));
  const partial = data.traces.some((t) => t.costPartial);

  return (
    <div className="page">
      <div className="page-head">
        <h2>Usage</h2>
        <span className="muted path" title={data.traceDir}>
          {data.traceDir}
        </span>
        <span className="spacer" />
        <button onClick={refresh}>Refresh</button>
      </div>

      <div className="cards">
        <div className="card">
          <div className="card-label">Cost, last 14 days</div>
          <div className="card-value">{fmtUsd(totals.cost, partial)}</div>
        </div>
        <div className="card">
          <div className="card-label">Sessions</div>
          <div className="card-value">{totals.sessions}</div>
        </div>
        <div className="card">
          <div className="card-label">Tokens</div>
          <div className="card-value">{fmtTokens(totals.tokens)}</div>
        </div>
      </div>

      <div className="bars" aria-label="Daily cost">
        {data.daily.map((d, i) => (
          <div key={d.day} className="bar-col" title={`${d.day}: ${fmtUsd(d.costUsd)} · ${d.sessions} session(s)`}>
            <div className="bar" style={{ height: `${heights[i]}%` }} />
            <div className="bar-label">{d.day.slice(5)}</div>
          </div>
        ))}
      </div>

      {data.traces.length === 0 ? (
        <p className="muted">
          No traces yet. Sessions record one when "Record traces" is on in Settings (the CLI needs <code>--trace</code>).
        </p>
      ) : (
        <div className="split">
          <table className="grid">
            <thead>
              <tr>
                <th>Started</th>
                <th>Workspace</th>
                <th>Model</th>
                <th className="num">Turns</th>
                <th className="num">Tokens</th>
                <th className="num">Cost</th>
                <th className="num">Tool err</th>
              </tr>
            </thead>
            <tbody>
              {data.traces.map((t) => (
                <tr key={t.id} className={selected === t.id ? "row-active" : ""} onClick={() => setSelected(t.id)}>
                  <td>{t.startedAt ? new Date(t.startedAt).toLocaleString() : "—"}</td>
                  <td title={t.workspaceRoot}>{t.workspaceRoot ? baseName(t.workspaceRoot) : "—"}</td>
                  <td>{t.model ?? "—"}</td>
                  <td className="num">{t.turns}</td>
                  <td className="num">{fmtTokens(t.promptTokens + t.completionTokens)}</td>
                  <td className="num">{fmtUsd(t.costUsd, t.costPartial)}</td>
                  <td className={`num ${t.toolErrors > 0 ? "error-text" : ""}`}>{t.toolErrors}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {detail && <TraceDetail report={detail} />}
        </div>
      )}

      <h3>Experience</h3>
      <p className="muted">
        Success rates per tool and state, aggregated from every trace. Reading all traces can take a moment.
      </p>
      {!experience ? (
        <button onClick={loadExperience} disabled={expLoading}>
          {expLoading ? "Aggregating…" : "Load experience report"}
        </button>
      ) : (
        <ExperienceTable report={experience} />
      )}
    </div>
  );
}

function TraceDetail({ report }: { report: TraceReport }) {
  return (
    <div className="detail">
      <h3>Session</h3>
      <div className="kv">
        <span>Duration</span>
        <span>{fmtDuration(report.durationMs)}</span>
        <span>Provider</span>
        <span>{report.provider ?? "—"}</span>
        <span>Tool calls</span>
        <span>
          {report.toolCalls} ({report.toolErrors} failed)
        </span>
        <span>Verify runs</span>
        <span>
          {report.verifyRuns} ({report.verifyFailures} failed)
        </span>
        <span>Compactions</span>
        <span>{report.compactions}</span>
        <span>Subagents</span>
        <span>{report.subagents}</span>
        {report.routes.cheap + report.routes.strong > 0 && (
          <>
            <span>Routing</span>
            <span>
              {report.routes.cheap} cheap / {report.routes.strong} strong
            </span>
          </>
        )}
      </div>
      <h3>Models</h3>
      {report.perModel.map((m) => (
        <div key={m.model} className="kv">
          <span>{m.model}</span>
          <span>
            {fmtTokens(m.promptTokens)} in / {fmtTokens(m.completionTokens)} out ·{" "}
            {m.costUsd === undefined ? "no price" : fmtUsd(m.costUsd)}
          </span>
        </div>
      ))}
      <h3>Tools</h3>
      <table className="grid compact">
        <tbody>
          {[...report.tools]
            .sort((a, b) => b.calls - a.calls)
            .map((t) => (
              <tr key={t.name}>
                <td>{t.name}</td>
                <td className="num">{t.calls}×</td>
                <td className={`num ${t.errors > 0 ? "error-text" : "muted"}`}>{t.errors} err</td>
                <td className="num muted">{fmtDuration(t.totalMs)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

function ExperienceTable({ report }: { report: ExperienceReport }) {
  if (report.stats.length === 0) return <p className="muted">No experience events yet.</p>;
  const stats = [...report.stats].sort((a, b) => b.samples - a.samples).slice(0, 60);
  return (
    <>
      <p className="muted">
        {report.events} events across {report.tasks} tasks. Rows with fewer than {report.minSamples} samples are dimmed.
      </p>
      <table className="grid">
        <thead>
          <tr>
            <th>Option</th>
            <th>State</th>
            <th className="num">Samples</th>
            <th className="num">Success</th>
            <th className="num">95% CI</th>
            <th className="num">Mean time</th>
            <th>Top error</th>
          </tr>
        </thead>
        <tbody>
          {stats.map((s) => (
            <tr key={`${s.optionId}|${s.version}|${s.stateBucket}`} className={s.confident ? "" : "dim"}>
              <td>{s.optionId}</td>
              <td className="muted">{s.stateBucket}</td>
              <td className="num">{s.samples}</td>
              <td className="num">{fmtPercent(s.successRate)}</td>
              <td className="num muted">
                {fmtPercent(s.ciLow)}–{fmtPercent(s.ciHigh)}
              </td>
              <td className="num muted">{fmtDuration(Math.round(s.meanDurationMs))}</td>
              <td className="muted ellipsis">{s.topErrors[0] ? `${s.topErrors[0].signature} ×${s.topErrors[0].count}` : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {report.stateConditioned.length > 0 && (
        <>
          <h3>State-dependent reliability</h3>
          <ul>
            {report.stateConditioned.map((f) => (
              <li key={`${f.optionId}|${f.betterBucket}|${f.worseBucket}`}>
                <b>{f.optionId}</b>: {fmtPercent(f.betterRate)} in <code>{f.betterBucket}</code> vs{" "}
                {fmtPercent(f.worseRate)} in <code>{f.worseBucket}</code>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
