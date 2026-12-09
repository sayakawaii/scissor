import { useEffect, useState } from "react";
import type { McpServerView, McpTestResult } from "../../shared/bridge.js";
import { fmtDuration } from "../format.js";
import { draftFromForm, formFromView, type McpForm } from "../mcp-form.js";
import { cleanIpcError } from "../state.js";

const api = window.scissor;

export function McpPage() {
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [configPath, setConfigPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** `null` = no form; `""` = adding a new server; otherwise the name being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, McpTestResult | "running">>({});

  const refresh = () =>
    void api.mcpList().then(
      (r) => {
        setServers(r.servers);
        setConfigPath(r.path);
      },
      (err) => setError(cleanIpcError(err)),
    );
  useEffect(refresh, []);

  const guard = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      refresh();
    } catch (err) {
      setError(cleanIpcError(err));
    }
  };

  const test = async (name: string) => {
    setTests((t) => ({ ...t, [name]: "running" }));
    try {
      const r = await api.mcpTest(name);
      setTests((t) => ({ ...t, [name]: r }));
    } catch (err) {
      setTests((t) => ({ ...t, [name]: { ok: false, error: cleanIpcError(err), tools: [], log: [] } }));
    }
  };

  const editingView = editing ? servers?.find((s) => s.name === editing) : undefined;

  return (
    <div className="page">
      <div className="page-head">
        <h2>MCP servers</h2>
        <span className="muted path" title={configPath}>
          {configPath}
        </span>
        <span className="spacer" />
        <button className="primary" onClick={() => setEditing("")} disabled={editing !== null}>
          Add server
        </button>
      </div>
      <p className="muted">
        Enabled servers are connected when a session starts; changes apply to sessions started afterwards. Environment
        values stay in the main process and are never shown here.
      </p>
      {error && <div className="notice notice-error">{error}</div>}

      {editing !== null && (
        <McpEditor
          key={editing}
          initial={formFromView(editingView)}
          isNew={editing === ""}
          onCancel={() => setEditing(null)}
          onSave={(form) =>
            guard(async () => {
              await api.mcpSave(draftFromForm(form), editing || undefined);
              setEditing(null);
            })
          }
        />
      )}

      {servers?.length === 0 && editing === null && <p className="muted">No MCP servers configured.</p>}
      {servers?.map((s) => {
        const t = tests[s.name];
        return (
          <div key={s.name} className={`mcp-card ${s.enabled ? "" : "dim"}`}>
            <div className="mcp-head">
              <b>{s.name}</b>
              <span className="badge">{s.transport}</span>
              {!s.enabled && <span className="badge">disabled</span>}
              <span className="muted mono ellipsis grow" title={s.url ?? [s.command, ...s.args].join(" ")}>
                {s.url ?? [s.command, ...s.args].join(" ")}
              </span>
              <label className="radio">
                <input
                  type="checkbox"
                  checked={s.enabled}
                  onChange={(e) => void guard(() => api.mcpSetEnabled(s.name, e.target.checked))}
                />
                enabled
              </label>
              <button onClick={() => void test(s.name)} disabled={t === "running"}>
                {t === "running" ? "Testing…" : "Test"}
              </button>
              <button onClick={() => setEditing(s.name)} disabled={editing !== null}>
                Edit
              </button>
              <button
                className="danger"
                onClick={() => {
                  if (confirm(`Remove MCP server "${s.name}"?`)) void guard(() => api.mcpRemove(s.name));
                }}
              >
                Remove
              </button>
            </div>
            {(s.envKeys.length > 0 || s.autoApprove.length > 0) && (
              <div className="muted small">
                {s.envKeys.length > 0 && <>env: {s.envKeys.join(", ")} </>}
                {s.autoApprove.length > 0 && <>· auto-approve: {s.autoApprove.join(", ")}</>}
              </div>
            )}
            {t && t !== "running" && <TestResult result={t} />}
          </div>
        );
      })}
    </div>
  );
}

function TestResult({ result }: { result: McpTestResult }) {
  const [showLog, setShowLog] = useState(false);
  return (
    <div className="mcp-test">
      {result.ok ? (
        <div className="ok-text">
          Connected · {result.tools.length} tool(s) · {fmtDuration(result.ms)}
        </div>
      ) : (
        <div className="error-text">Failed: {result.error ?? "could not connect"}</div>
      )}
      {result.tools.length > 0 && (
        <ul className="tool-list">
          {result.tools.map((t) => (
            <li key={t.name}>
              <code>{t.name}</code> <span className="muted">{t.description.split("\n")[0]}</span>
            </li>
          ))}
        </ul>
      )}
      {result.log.length > 0 && (
        <>
          <button className="link" onClick={() => setShowLog((v) => !v)}>
            {showLog ? "hide" : "show"} server log ({result.log.length})
          </button>
          {showLog && <pre className="logs">{result.log.join("\n")}</pre>}
        </>
      )}
    </div>
  );
}

interface EditorProps {
  initial: McpForm;
  isNew: boolean;
  onSave(form: McpForm): Promise<void>;
  onCancel(): void;
}

function McpEditor({ initial, isNew, onSave, onCancel }: EditorProps) {
  const [form, setForm] = useState<McpForm>(initial);
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<McpForm>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <div className="mcp-editor">
      <h3>{isNew ? "Add server" : `Edit ${initial.name}`}</h3>
      <div className="form-grid">
        <label>Name</label>
        <input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. github" />
        <label>Transport</label>
        <div className="form-row">
          <label className="radio">
            <input type="radio" checked={form.transport === "stdio"} onChange={() => set({ transport: "stdio" })} /> local
            command (stdio)
          </label>
          <label className="radio">
            <input type="radio" checked={form.transport === "http"} onChange={() => set({ transport: "http" })} /> remote
            URL (HTTP)
          </label>
        </div>
        {form.transport === "stdio" ? (
          <>
            <label>Command</label>
            <input className="mono" value={form.command} onChange={(e) => set({ command: e.target.value })} placeholder="npx" />
            <label>Arguments</label>
            <input
              className="mono"
              value={form.args}
              onChange={(e) => set({ args: e.target.value })}
              placeholder='-y @modelcontextprotocol/server-github  (quote args with spaces: "C:\My Dir")'
            />
            <label>Working dir</label>
            <input className="mono" value={form.cwd} onChange={(e) => set({ cwd: e.target.value })} placeholder="(optional)" />
          </>
        ) : (
          <>
            <label>URL</label>
            <input className="mono" value={form.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://…/mcp" />
          </>
        )}
        <label>Environment</label>
        <div>
          {form.env.map((row, i) => (
            <div key={i} className="form-row">
              <input
                className="mono"
                value={row.key}
                disabled={row.stored}
                onChange={(e) => set({ env: form.env.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)) })}
                placeholder="NAME"
              />
              <input
                className="mono grow"
                type="password"
                value={row.value}
                onChange={(e) => set({ env: form.env.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)) })}
                placeholder={row.stored ? "(unchanged)" : "value"}
              />
              <button className="link" onClick={() => set({ env: form.env.filter((_, j) => j !== i) })}>
                remove
              </button>
            </div>
          ))}
          <button className="link" onClick={() => set({ env: [...form.env, { key: "", value: "", stored: false }] })}>
            + add variable
          </button>
        </div>
        <label>Auto-approve</label>
        <input
          className="mono"
          value={form.autoApprove}
          onChange={(e) => set({ autoApprove: e.target.value })}
          placeholder="server tool names that skip approval, without the mcp_ prefix; * for all"
        />
        <label />
        <label className="radio">
          <input type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> enabled
        </label>
      </div>
      <div className="prompt-actions">
        <button
          className="primary"
          disabled={saving}
          onClick={() => {
            setSaving(true);
            void onSave(form).finally(() => setSaving(false));
          }}
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
