import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { AppInfo, EngineHandle, HostPromptReply, SessionSummary, StartSessionOptions, VoiceStatus } from "../shared/bridge.js";
import { ChatView } from "./components/ChatView.js";
import { Composer } from "./components/Composer.js";
import { ConfirmDialog, type ConfirmChoice } from "./components/ConfirmDialog.js";
import { EvalsPage } from "./components/EvalsPage.js";
import { McpPage } from "./components/McpPage.js";
import { PromptPanel } from "./components/PromptPanel.js";
import { Settings } from "./components/Settings.js";
import { loadPrefs, savePrefs, type Preferences } from "./prefs.js";
import { SidePanel } from "./components/SidePanel.js";
import { Sidebar } from "./components/Sidebar.js";
import { UsagePage } from "./components/UsagePage.js";
import { baseName } from "./format.js";
import { effectiveStt } from "./voice.js";
import {
  cleanIpcError,
  initialAppState,
  initialEvalState,
  liveSessionIn,
  reduceApp,
  reduceEval,
  shortcutFor,
  type Action,
} from "./state.js";

const api = window.scissor;
const modKey = api.platform === "darwin" ? "⌘" : "Ctrl";

interface Confirm {
  title: string;
  body: string;
  choices: ConfirmChoice[];
}

export function App() {
  const [app, dispatch] = useReducer(reduceApp, initialAppState);
  const [evalState, evalDispatch] = useReducer(reduceEval, initialEvalState);
  const [evalHistoryKey, setEvalHistoryKey] = useState(0);
  const [recent, setRecent] = useState<SessionSummary[]>([]);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [prefs, setPrefs] = useState<Preferences>(loadPrefs);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const refreshVoice = useCallback(() => void api.voiceStatus().then(setVoiceStatus, () => setVoiceStatus(null)), []);
  useEffect(() => {
    void api.appInfo().then(setAppInfo, () => {});
    refreshVoice();
  }, [refreshVoice]);

  const act = useCallback(
    (engineId: string, action: Action) => dispatch({ type: "session", engineId, action }),
    [],
  );
  const refreshRecent = useCallback(() => void api.listSessions().then(setRecent).catch(() => {}), []);

  useEffect(() => {
    refreshRecent();
    const offUpdate = api.onUpdate((u) => {
      switch (u.kind) {
        case "event":
          return act(u.engineId, { type: "event", event: u.event });
        case "log":
          return act(u.engineId, { type: "log", level: u.level, message: u.message });
        case "prompt":
          return act(u.engineId, { type: "prompt", promptId: u.promptId, prompt: u.prompt });
        case "promptWithdrawn":
          return act(u.engineId, { type: "prompt_done", promptId: u.promptId });
        case "exit":
          return act(u.engineId, { type: "exit", code: u.code, ...(u.reason ? { reason: u.reason } : {}) });
        case "selfUpdate":
          return act(u.engineId, { type: "self_update", update: u.update });
      }
    });
    const offEval = api.onEvalUpdate((u) => {
      if (u.kind === "line") evalDispatch({ type: "line", line: u.line });
      else {
        evalDispatch({ type: "done", record: u.record });
        setEvalHistoryKey((k) => k + 1);
      }
    });
    const offFocus = api.onFocus((target) => {
      if (target.kind === "session") dispatch({ type: "activate", engineId: target.engineId });
      else dispatch({ type: "page", page: "evals" });
    });
    return () => {
      offUpdate();
      offEval();
      offFocus();
    };
  }, [act, refreshRecent]);

  useEffect(() => {
    void api.setNotifications(prefs.notifications);
  }, [prefs.notifications]);

  const start = async (opts: StartSessionOptions, launch?: () => Promise<EngineHandle>, selfEdit = false) => {
    setStarting(true);
    setStartError(null);
    try {
      const { engineId, info } = await (launch ? launch() : api.startSession({ ...opts, trace: prefs.trace }));
      dispatch({ type: "open", engineId, info, selfEdit });
      if (info.resumed) {
        const [messages, state] = await Promise.all([api.transcript(engineId), api.state(engineId)]);
        act(engineId, { type: "transcript", messages });
        act(engineId, { type: "event", event: { type: "state", todos: state.todos, scratchpad: state.scratchpad } });
      }
    } catch (err) {
      setStartError(cleanIpcError(err));
    } finally {
      setStarting(false);
    }
  };

  const openFolder = async () => {
    const dir = await api.pickWorkspace();
    if (!dir) return;
    const existing = liveSessionIn(app, dir, api.platform);
    if (!existing) return start({ workspaceRoot: dir, approvalPolicy: prefs.approvalPolicy });
    setConfirm({
      title: "Folder already open",
      body: `A session is already working in ${baseName(dir)}. Two agents editing the same files can overwrite each other's changes.`,
      choices: [
        {
          label: "Switch to it",
          tone: "primary",
          onChoose: () => {
            setConfirm(null);
            dispatch({ type: "activate", engineId: existing });
          },
        },
        {
          label: "Open another session",
          onChoose: () => {
            setConfirm(null);
            void start({ workspaceRoot: dir, approvalPolicy: prefs.approvalPolicy });
          },
        },
      ],
    });
  };

  const startSelfEdit = () => {
    const existing = app.order.find((id) => app.views[id]?.selfEdit && !app.views[id]?.ended);
    if (existing) return dispatch({ type: "activate", engineId: existing });
    void start(
      { workspaceRoot: appInfo?.selfEditRepo ?? "" },
      () => api.startSelfEdit({ approvalPolicy: prefs.approvalPolicy, trace: prefs.trace }),
      true,
    );
  };

  const speak = (text: string) => {
    setSpeaking(true);
    void api
      .voiceSpeak(text, prefs.voiceLocale || undefined)
      .catch(() => {})
      .finally(() => setSpeaking(false));
  };

  const send = async (engineId: string, text: string) => {
    act(engineId, { type: "user", text });
    try {
      const result = await api.run(engineId, text);
      act(engineId, { type: "run_end", result });
      if (prefs.speakReplies && !result.aborted && result.finalText.trim()) speak(result.finalText);
    } catch (err) {
      act(engineId, { type: "run_error", message: cleanIpcError(err) });
    }
    refreshRecent();
  };

  const reply = (engineId: string, promptId: string, r: HostPromptReply) => {
    api.replyPrompt(promptId, r);
    act(engineId, { type: "prompt_done", promptId });
  };

  const close = async (engineId: string) => {
    dispatch({ type: "close", engineId });
    await api.stopSession(engineId).catch(() => {});
    refreshRecent();
  };

  const requestClose = (engineId: string) => {
    const v = app.views[engineId];
    if (!v || v.ended || (!v.running && v.prompts.length === 0)) return void close(engineId);
    setConfirm({
      title: "Stop and close?",
      body: `The agent in ${baseName(v.info.workspaceRoot)} is still working. Closing stops it; the session is saved and can be resumed from History.`,
      choices: [
        {
          label: "Stop and close",
          tone: "danger",
          onChoose: () => {
            setConfirm(null);
            void close(engineId);
          },
        },
      ],
    });
  };

  // Keyboard shortcuts read the latest state through a ref so the listener is registered once.
  const handlers = useRef({ openFolder, requestClose, app, modalOpen: false });
  handlers.current = { openFolder, requestClose, app, modalOpen: settingsOpen || confirm !== null };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const sc = shortcutFor(e, api.platform);
      if (!sc) return;
      const h = handlers.current;
      e.preventDefault();
      if (h.modalOpen) return;
      switch (sc.type) {
        case "open":
          return void h.openFolder();
        case "closeTab":
          if (h.app.page === "sessions" && h.app.active) h.requestClose(h.app.active);
          return;
        case "tab": {
          const id = h.app.order[sc.index];
          if (id) dispatch({ type: "activate", engineId: id });
          return;
        }
        case "settings":
          return setSettingsOpen(true);
        case "page":
          return dispatch({ type: "page", page: sc.page });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const view = app.active ? app.views[app.active] : undefined;
  const pending = view?.prompts[0];

  const sessionPane = view ? (
    <>
      <header className="main-head">
        <span className="path" title={view.info.workspaceRoot}>
          {view.info.workspaceRoot}
        </span>
        <span className="muted">
          {view.info.provider} · {view.info.model}
        </span>
        {view.selfEdit && (
          <span className="selfedit-badge" title="This agent may edit scissor itself; reloads are verified and rolled back on failure.">
            self-edit · gen {view.info.generation}
          </span>
        )}
        <span className="spacer" />
        <button
          disabled={view.running || view.ended || view.selfUpdating}
          onClick={() =>
            void api
              .compact(view.engineId)
              .then((did) => {
                if (!did) act(view.engineId, { type: "notice", tone: "info", text: "Nothing to compact yet." });
              })
              .catch((err) => act(view.engineId, { type: "notice", tone: "error", text: cleanIpcError(err) }))
          }
        >
          Compact
        </button>
        <button
          disabled={view.running || view.ended || view.selfUpdating}
          onClick={() =>
            void api.reset(view.engineId).then(() =>
              act(view.engineId, { type: "notice", tone: "info", text: "Conversation reset." }),
            )
          }
        >
          Reset
        </button>
      </header>
      <div className="workspace">
        <div className="column">
          <ChatView items={view.items} running={view.running} />
          {pending && (
            <PromptPanel
              key={pending.promptId}
              pending={pending}
              onReply={(r) => reply(view.engineId, pending.promptId, r)}
            />
          )}
          <Composer
            key={view.engineId}
            running={view.running}
            disabled={view.ended || view.selfUpdating}
            {...(view.selfUpdating ? { disabledHint: "Verifying and reloading scissor…" } : {})}
            voice={{
              choice: effectiveStt(prefs.voiceStt, voiceStatus),
              locale: prefs.voiceLocale,
              autoSend: prefs.voiceAutoSend,
              speaking,
              onStopSpeaking: () => void api.voiceStopSpeaking(),
              onError: (message) => act(view.engineId, { type: "notice", tone: "warn", text: `Voice: ${message}` }),
            }}
            onSend={(t) => void send(view.engineId, t)}
            onStop={() => void api.cancel(view.engineId).catch(() => {})}
          />
        </div>
        <SidePanel view={view} />
      </div>
    </>
  ) : (
    <div className="welcome">
      <h1>✂ scissor</h1>
      <p>Open a folder to start a session, or resume one from the history.</p>
      <button className="primary" onClick={() => void openFolder()} disabled={starting}>
        Open folder…
      </button>
      <p className="muted small">
        {modKey}+O open folder · {modKey}+1…9 switch session · {modKey}+W close session · {modKey}+Shift+U/E/M usage,
        evals, MCP · {modKey}+, settings
      </p>
    </div>
  );

  return (
    <div className="layout">
      <Sidebar
        app={app}
        recent={recent}
        busy={starting}
        evalRunning={evalState.running}
        modKey={modKey}
        {...(appInfo?.selfEditRepo ? { selfEditRepo: appInfo.selfEditRepo } : {})}
        onNew={() => void openFolder()}
        onSelfEdit={startSelfEdit}
        onResume={(s) => void start({ workspaceRoot: s.workspaceRoot, resume: s.id })}
        onActivate={(id) => dispatch({ type: "activate", engineId: id })}
        onClose={requestClose}
        onPage={(page) => dispatch({ type: "page", page })}
        onSettings={() => setSettingsOpen(true)}
      />
      <main className="main">
        {startError && (
          <div className="notice notice-error banner">
            {startError}
            <button className="link" onClick={() => setSettingsOpen(true)}>
              open settings
            </button>
            <button className="link" onClick={() => setStartError(null)}>
              dismiss
            </button>
          </div>
        )}
        {app.page === "sessions" && sessionPane}
        {app.page === "usage" && <UsagePage />}
        {app.page === "evals" && (
          <EvalsPage
            state={evalState}
            historyKey={evalHistoryKey}
            onStart={() => evalDispatch({ type: "start" })}
            onFailed={() => evalDispatch({ type: "failed" })}
          />
        )}
        {app.page === "mcp" && <McpPage />}
      </main>
      {settingsOpen && (
        <Settings
          prefs={prefs}
          appInfo={appInfo}
          voiceStatus={voiceStatus}
          onPrefs={(p) => {
            setPrefs(p);
            savePrefs(p);
          }}
          onClose={() => {
            setSettingsOpen(false);
            refreshVoice();
          }}
        />
      )}
      {confirm && <ConfirmDialog {...confirm} onCancel={() => setConfirm(null)} />}
    </div>
  );
}
