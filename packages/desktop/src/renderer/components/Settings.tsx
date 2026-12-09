import { useEffect, useState } from "react";
import type { ApprovalPolicy, ProviderId } from "@scissor/core";
import type { AppInfo, AppSettings, KeyStoreStatus, VoiceStatus } from "../../shared/bridge.js";
import type { Preferences } from "../prefs.js";
import { cleanIpcError } from "../state.js";

const POLICY_HELP: Record<ApprovalPolicy, string> = {
  "plan-gate": "Approve a plan up front, then edits run without asking (dangerous actions still ask).",
  "confirm-each": "Confirm every file change and command.",
  auto: "Run everything automatically; only dangerous actions ask.",
};

interface Props {
  prefs: Preferences;
  appInfo: AppInfo | null;
  voiceStatus: VoiceStatus | null;
  onPrefs(p: Preferences): void;
  onClose(): void;
}

export function Settings({ prefs, appInfo, voiceStatus, onPrefs, onClose }: Props) {
  const [status, setStatus] = useState<KeyStoreStatus | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<ProviderId, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [proxyDraft, setProxyDraft] = useState("");
  const [netMsg, setNetMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = () => void window.scissor.keyStatus().then(setStatus);
  useEffect(refresh, []);
  useEffect(() => {
    void window.scissor.getAppSettings().then((s) => {
      setAppSettings(s);
      setProxyDraft(s.proxy ?? "");
    });
  }, []);

  const saveApp = async (patch: Partial<AppSettings>, okText?: string) => {
    setNetMsg(null);
    try {
      const next = await window.scissor.setAppSettings(patch);
      setAppSettings(next);
      setProxyDraft(next.proxy ?? "");
      if (okText) setNetMsg({ ok: true, text: okText });
    } catch (err) {
      setNetMsg({ ok: false, text: cleanIpcError(err) });
    }
  };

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

        <h3>Network</h3>
        <p className="muted">
          An HTTP proxy for model calls, evals and Whisper — e.g. a local tunnel through a server that can reach your
          provider (<code>http://127.0.0.1:8899</code>). Leave empty to connect directly. Applies to sessions started
          afterwards.
        </p>
        <div className="form-row">
          <input
            className="mono"
            placeholder="http://127.0.0.1:8899"
            value={proxyDraft}
            onChange={(e) => setProxyDraft(e.target.value)}
          />
          <button
            disabled={!appSettings || proxyDraft.trim() === (appSettings.proxy ?? "")}
            onClick={() => void saveApp({ proxy: proxyDraft }, proxyDraft.trim() ? "Proxy saved." : "Proxy cleared.")}
          >
            Save
          </button>
        </div>
        {netMsg && <div className={`notice ${netMsg.ok ? "notice-ok" : "notice-error"}`}>{netMsg.text}</div>}

        {appInfo?.selfEditRepo && appSettings && (
          <>
            <h3>Self-edit</h3>
            <label className="radio">
              <input
                type="checkbox"
                checked={appSettings.selfEditEval}
                onChange={(e) => void saveApp({ selfEditEval: e.target.checked })}
              />
              <b>Run the eval suite before reloading</b>{" "}
              <span className="muted">
                Type-check and build always run. The eval step calls the model, so turn it off where the provider is
                unreachable.
              </span>
            </label>
          </>
        )}

        <h3>Voice</h3>
        <div className="form-grid">
          <label>Dictation</label>
          <div>
            {(["auto", "system", "whisper"] as const).map((mode) => (
              <label key={mode} className="radio">
                <input
                  type="radio"
                  name="stt"
                  checked={prefs.voiceStt === mode}
                  onChange={() => onPrefs({ ...prefs, voiceStt: mode })}
                />
                <b>{mode}</b>{" "}
                <span className="muted">
                  {mode === "auto"
                    ? "the OS recognizer when available, else Whisper"
                    : mode === "system"
                      ? voiceStatus?.systemStt
                        ? "Windows speech recognition (offline)"
                        : `unavailable: ${voiceStatus?.systemSttReason ?? "checking…"}`
                      : voiceStatus?.whisper
                        ? "OpenAI Whisper (uploads the recording)"
                        : "needs an OpenAI key (gpt below)"}
                </span>
              </label>
            ))}
          </div>
          <label>Language</label>
          <input
            className="mono"
            placeholder="system default, or e.g. zh-CN / en-US"
            value={prefs.voiceLocale}
            onChange={(e) => onPrefs({ ...prefs, voiceLocale: e.target.value.trim() })}
          />
          <label />
          <label className="radio">
            <input
              type="checkbox"
              checked={prefs.speakReplies}
              disabled={!voiceStatus?.tts}
              onChange={(e) => onPrefs({ ...prefs, speakReplies: e.target.checked })}
            />
            <b>Read replies aloud</b>{" "}
            <span className="muted">{voiceStatus?.tts ? `(${voiceStatus.ttsName})` : "no text-to-speech on this platform"}</span>
          </label>
          <label />
          <label className="radio">
            <input
              type="checkbox"
              checked={prefs.voiceAutoSend}
              onChange={(e) => onPrefs({ ...prefs, voiceAutoSend: e.target.checked })}
            />
            <b>Send dictation immediately</b> <span className="muted">instead of leaving it in the composer to edit</span>
          </label>
        </div>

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
