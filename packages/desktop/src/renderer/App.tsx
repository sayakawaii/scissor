import { useCallback, useEffect, useReducer, useState } from "react";
import type { HostPromptReply, SessionSummary, StartSessionOptions } from "../shared/bridge.js";
import { ChatView } from "./components/ChatView.js";
import { Composer } from "./components/Composer.js";
import { PromptPanel } from "./components/PromptPanel.js";
import { loadPrefs, savePrefs, Settings, type Preferences } from "./components/Settings.js";
import { SidePanel } from "./components/SidePanel.js";
import { Sidebar } from "./components/Sidebar.js";
import { cleanIpcError, initialAppState, reduceApp, type Action } from "./state.js";

const api = window.scissor;

export function App() {
  const [app, dispatch] = useReducer(reduceApp, initialAppState);
  const [recent, setRecent] = useState<SessionSummary[]>([]);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [prefs, setPrefs] = useState<Preferences>(loadPrefs);

  const act = useCallback(
    (engineId: string, action: Action) => dispatch({ type: "session", engineId, action }),
    [],
  );
  const refreshRecent = useCallback(() => void api.listSessions().then(setRecent).catch(() => {}), []);

  useEffect(() => {
    refreshRecent();
    return api.onUpdate((u) => {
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
      }
    });
  }, [act, refreshRecent]);

  const start = async (opts: StartSessionOptions) => {
    setStarting(true);
    setStartError(null);
    try {
      const { engineId, info } = await api.startSession(opts);
      dispatch({ type: "open", engineId, info });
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
    if (dir) await start({ workspaceRoot: dir, approvalPolicy: prefs.approvalPolicy });
  };

  const send = async (engineId: string, text: string) => {
    act(engineId, { type: "user", text });
    try {
      const result = await api.run(engineId, text);
      act(engineId, { type: "run_end", result });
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

  const view = app.active ? app.views[app.active] : undefined;
  const pending = view?.prompts[0];

  return (
    <div className="layout">
      <Sidebar
        app={app}
        recent={recent}
        busy={starting}
        onNew={() => void openFolder()}
        onResume={(s) => void start({ workspaceRoot: s.workspaceRoot, resume: s.id })}
        onActivate={(id) => dispatch({ type: "activate", engineId: id })}
        onClose={(id) => void close(id)}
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
        {view ? (
          <>
            <header className="main-head">
              <span className="path" title={view.info.workspaceRoot}>
                {view.info.workspaceRoot}
              </span>
              <span className="muted">
                {view.info.provider} · {view.info.model}
              </span>
              <span className="spacer" />
              <button
                disabled={view.running || view.ended}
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
                disabled={view.running || view.ended}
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
                  running={view.running}
                  disabled={view.ended}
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
          </div>
        )}
      </main>
      {settingsOpen && (
        <Settings
          prefs={prefs}
          onPrefs={(p) => {
            setPrefs(p);
            savePrefs(p);
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
