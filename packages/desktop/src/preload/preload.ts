import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { IPC, type EngineUpdate, type ScissorBridge } from "../shared/bridge.js";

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
};

contextBridge.exposeInMainWorld("scissor", bridge);
