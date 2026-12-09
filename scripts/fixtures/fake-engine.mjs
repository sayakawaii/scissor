// A stand-in for `scissor serve --stdio`, used by test-desktop.mts to drive the
// desktop SessionManager/EngineHost without a model. FAKE_MODE selects:
//   (default) session.run asks the host for approval; result reflects the reply
//   crash     session.run writes to stderr and exits 3
//   stubborn  ignores shutdown and keeps a grandchild process alive
import { spawn } from "node:child_process";
import { createLineSplitter, JsonRpcPeer, PROTOCOL_VERSION } from "@scissor/core/protocol";

const mode = process.env.FAKE_MODE ?? "default";
const peer = new JsonRpcPeer((line) => process.stdout.write(line + "\n"));
let active = null;

peer.onRequest("initialize", () => ({ protocolVersion: PROTOCOL_VERSION, engineVersion: "fake", platform: process.platform, pid: process.pid }));

peer.onRequest("session.create", (p) => {
  if (mode === "stubborn") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    peer.notify("log", { level: "info", message: `grandchild:${child.pid}` });
  }
  return {
    sessionId: "fake-session",
    provider: "deepseek",
    model: "fake",
    workspaceRoot: p.workspaceRoot,
    approvalPolicy: "confirm-each",
    generation: 0,
    sandbox: "none",
    resumed: false,
  };
});

peer.onRequest("session.run", async (p) => {
  if (mode === "crash") {
    process.stderr.write("boom: provider exploded\n");
    process.exit(3);
  }
  peer.notify("event", { type: "assistant_text", delta: `echo ${p.prompt}` });
  active = new AbortController();
  try {
    const r = await peer.request(
      "ui.approval",
      { call: { id: "c1", name: "write_file", arguments: { path: "a.txt" } }, preview: { summary: "create a.txt" } },
      { signal: active.signal },
    );
    return { finalText: r.decision === "approve" ? "approved" : "rejected", turns: 1, aborted: false };
  } catch {
    return { finalText: active.signal.aborted ? "" : "rejected", turns: 1, aborted: active.signal.aborted };
  } finally {
    active = null;
  }
});

peer.onRequest("session.cancel", () => {
  const cancelled = active !== null;
  active?.abort();
  return { cancelled };
});

peer.onRequest("shutdown", () => {
  if (mode === "stubborn") return new Promise(() => {});
  setTimeout(() => process.exit(0), 0);
  return {};
});

const feed = createLineSplitter((line) => peer.receive(line));
process.stdin.on("data", (c) => feed(c));
process.stdin.on("end", () => {
  if (mode !== "stubborn") process.exit(0);
});
