import { useEffect, useState } from "react";
import type { ApprovalPolicy, ProviderId } from "@scissor/core";
import type { KeyStoreStatus } from "../../shared/bridge.js";
import type { Preferences } from "../prefs.js";
import { cleanIpcError } from "../state.js";

const POLICY_HELP: Record<ApprovalPolicy, string> = {
  "plan-gate": "Approve a plan up front, then edits run without asking (dangerous actions still ask).",
  "confirm-each": "Confirm every file change and command.",
  auto: "Run everything automatically; only dangerous actions ask.",
};

interface Props {
  prefs: Preferences;
  onPrefs(p: Preferences): void;
  onClose(): void;
}

export function Settings({ prefs, onPrefs, onClose }: Props) {
  const [status, setStatus] = useState<KeyStoreStatus | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<ProviderId, string>>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = () => void window.scissor.keyStatus().then(setStatus);
  useEffect(refresh, []);

  const save = async (provider: ProviderId, key: string | null) => {
    setError(null);
    try {
      await window.scissor.setKey(provider, key);
      setDrafts((d) => ({ ...d, [provider]: "" }));
      refresh();
    } catch (err) {
      setError(cleanIpcError(err));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="link" onClick={onClose}>
            close
          </button>
        </div>

        <h3>Approval policy for new sessions</h3>
        {(Object.keys(POLICY_HELP) as ApprovalPolicy[]).map((p) => (
          <label key={p} className="radio">
            <input
              type="radio"
              name="policy"
              checked={prefs.approvalPolicy === p}
              onChange={() => onPrefs({ ...prefs, approvalPolicy: p })}
            />
            <b>{p}</b> <span className="muted">{POLICY_HELP[p]}</span>
          </label>
        ))}

        <h3>Sessions</h3>
        <label className="radio">
          <input type="checkbox" checked={prefs.trace} onChange={(e) => onPrefs({ ...prefs, trace: e.target.checked })} />
          <b>Record traces</b> <span className="muted">Write a trace to ~/.scissor/traces for the Usage page.</span>
        </label>
        <label className="radio">
          <input
            type="checkbox"
            checked={prefs.notifications}
            onChange={(e) => onPrefs({ ...prefs, notifications: e.target.checked })}
          />
          <b>Notifications</b>{" "}
          <span className="muted">Notify when a session needs you or finishes while the window isn't focused.</span>
        </label>

        <h3>API keys</h3>
        <p className="muted">
          Stored encrypted with the OS keychain and passed to the engine as environment variables. Keys in{" "}
          <code>~/.scissor/config.json</code> keep working; a key stored here takes precedence.
        </p>
        {status && !status.encryptionAvailable && (
          <div className="notice notice-warn">OS encryption is unavailable, so keys can't be stored here.</div>
        )}
        {error && <div className="notice notice-error">{error}</div>}
        {status?.providers.map((p) => (
          <div key={p.provider} className="key-row">
            <span className="key-name">{p.provider}</span>
            <span className={p.stored ? "ok-text" : "muted"}>{p.stored ? "stored" : "—"}</span>
            <input
              type="password"
              placeholder={p.envVar}
              value={drafts[p.provider] ?? ""}
              onChange={(e) => setDrafts((d) => ({ ...d, [p.provider]: e.target.value }))}
            />
            <button disabled={!drafts[p.provider]?.trim()} onClick={() => void save(p.provider, drafts[p.provider] ?? "")}>
              Save
            </button>
            {p.stored && (
              <button className="danger" onClick={() => void save(p.provider, null)}>
                Remove
              </button>
            )}
          </div>
        ))}
        <p className="muted">Changes apply to sessions started afterwards.</p>
      </div>
    </div>
  );
}
