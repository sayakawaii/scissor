import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { IPC, type EngineUpdate, type EvalUpdate, type FocusTarget, type ScissorBridge } from "../shared/bridge.js";

const bridge: ScissorBridge = {
  platform: process.platform,
  pickWorkspace: () => ipcRenderer.invoke(IPC.PickWorkspace),
  listSessions: () => ipcRenderer.invoke(IPC.ListSessions),
  startSession: (opts) => ipcRenderer.invoke(IPC.StartSession, opts),
  stopSession: (id) => ipcRenderer.invoke(IPC.StopSession, id),
  run: (id, prompt) => ipcRenderer.invoke(IPC.Run, id, prompt),
  cancel: (id) => ipcRenderer.invoke(IPC.Cancel, id),
  state: (id) => ipcRenderer.invoke(IPC.State, id),
  transcript: (id) => ipcRenderer.invoke(IPC.Transcript, id),
  reset: (id) => ipcRenderer.invoke(IPC.Reset, id),
  compact: (id) => ipcRenderer.invoke(IPC.Compact, id),
  replyPrompt: (promptId, reply) => ipcRenderer.send(IPC.ReplyPrompt, promptId, reply),
  onUpdate: (listener) => {
    const handler = (_e: IpcRendererEvent, update: EngineUpdate) => listener(update);
    ipcRenderer.on(IPC.Update, handler);
    return () => ipcRenderer.removeListener(IPC.Update, handler);
  },
  keyStatus: () => ipcRenderer.invoke(IPC.KeyStatus),
  setKey: (provider, key) => ipcRenderer.invoke(IPC.SetKey, provider, key),
  openExternal: (url) => ipcRenderer.invoke(IPC.OpenExternal, url),
  setNotifications: (enabled) => ipcRenderer.invoke(IPC.SetNotifications, enabled),
  usage: () => ipcRenderer.invoke(IPC.Usage),
  traceDetail: (id) => ipcRenderer.invoke(IPC.TraceDetail, id),
  experience: () => ipcRenderer.invoke(IPC.Experience),
  mcpList: () => ipcRenderer.invoke(IPC.McpList),
  mcpSave: (draft, previousName) => ipcRenderer.invoke(IPC.McpSave, draft, previousName),
  mcpRemove: (name) => ipcRenderer.invoke(IPC.McpRemove, name),
  mcpSetEnabled: (name, enabled) => ipcRenderer.invoke(IPC.McpSetEnabled, name, enabled),
  mcpTest: (name) => ipcRenderer.invoke(IPC.McpTest, name),
  evalStart: (opts) => ipcRenderer.invoke(IPC.EvalStart, opts),
  evalCancel: () => ipcRenderer.invoke(IPC.EvalCancel),
  evalHistory: () => ipcRenderer.invoke(IPC.EvalHistory),
  onEvalUpdate: (listener) => {
    const handler = (_e: IpcRendererEvent, update: EvalUpdate) => listener(update);
    ipcRenderer.on(IPC.EvalUpdate, handler);
    return () => ipcRenderer.removeListener(IPC.EvalUpdate, handler);
  },
  onFocus: (listener) => {
    const handler = (_e: IpcRendererEvent, target: FocusTarget) => listener(target);
    ipcRenderer.on(IPC.Focus, handler);
    return () => ipcRenderer.removeListener(IPC.Focus, handler);
  },
  appInfo: () => ipcRenderer.invoke(IPC.AppInfo),
  startSelfEdit: (opts) => ipcRenderer.invoke(IPC.StartSelfEdit, opts),
  getAppSettings: () => ipcRenderer.invoke(IPC.GetAppSettings),
  setAppSettings: (patch) => ipcRenderer.invoke(IPC.SetAppSettings, patch),
  voiceStatus: () => ipcRenderer.invoke(IPC.VoiceStatus),
  voiceListen: (opts) => ipcRenderer.invoke(IPC.VoiceListen, opts),
  voiceCancel: () => ipcRenderer.invoke(IPC.VoiceCancel),
  onVoicePartial: (listener) => {
    const handler = (_e: IpcRendererEvent, text: string) => listener(text);
    ipcRenderer.on(IPC.VoicePartial, handler);
    return () => ipcRenderer.removeListener(IPC.VoicePartial, handler);
  },
  voiceTranscribe: (audio, mime, locale) => ipcRenderer.invoke(IPC.VoiceTranscribe, audio, mime, locale),
  voiceSpeak: (text, locale) => ipcRenderer.invoke(IPC.VoiceSpeak, text, locale),
  voiceStopSpeaking: () => ipcRenderer.invoke(IPC.VoiceStopSpeaking),
  voiceMicAccess: () => ipcRenderer.invoke(IPC.VoiceMicAccess),
};

contextBridge.exposeInMainWorld("scissor", bridge);
