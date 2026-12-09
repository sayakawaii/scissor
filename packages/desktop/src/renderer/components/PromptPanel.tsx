import { useState } from "react";
import type { HostPromptReply } from "../../shared/bridge.js";
import { isUnifiedDiff, type PendingPrompt } from "../state.js";
import { DiffView, Markdown, Output } from "./Content.js";

interface Props {
  pending: PendingPrompt;
  onReply(reply: HostPromptReply): void;
}

/** The decision the agent is blocked on, shown above the composer. */
export function PromptPanel({ pending, onReply }: Props) {
  const { prompt } = pending;
  switch (prompt.kind) {
    case "approval":
      return <Approval params={prompt.params} onReply={onReply} />;
    case "askUser":
      return <AskUser params={prompt.params} onReply={onReply} />;
    case "plan":
      return <Plan params={prompt.params} onReply={onReply} />;
  }
}

function Approval({
  params,
  onReply,
}: {
  params: Extract<PendingPrompt["prompt"], { kind: "approval" }>["params"];
  onReply: Props["onReply"];
}) {
  const { preview, call } = params;
  return (
    <div className={`prompt ${preview.dangerous ? "prompt-danger" : ""}`}>
      <div className="prompt-title">
        Approve <code>{call.name}</code>: {preview.summary}
        {preview.dangerous && <span className="badge badge-danger">dangerous</span>}
      </div>
      {preview.detail && (
        <div className="prompt-detail">
          {isUnifiedDiff(preview.detail) ? <DiffView diff={preview.detail} /> : <Output text={preview.detail} />}
        </div>
      )}
      <div className="prompt-actions">
        <button className="primary" autoFocus onClick={() => onReply({ decision: "approve" })}>
          Approve
        </button>
        {!preview.dangerous && (
          <button onClick={() => onReply({ decision: "always" })}>Always allow {call.name}</button>
        )}
        <button className="danger" onClick={() => onReply({ decision: "reject" })}>
          Reject
        </button>
      </div>
    </div>
  );
}

function AskUser({
  params,
  onReply,
}: {
  params: Extract<PendingPrompt["prompt"], { kind: "askUser" }>["params"];
  onReply: Props["onReply"];
}) {
  const options = params.options ?? [];
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState("");
  const toggle = (o: string) => setPicked((p) => (p.includes(o) ? p.filter((x) => x !== o) : [...p, o]));
  const submit = () => {
    const parts = [...picked, text.trim()].filter(Boolean);
    if (parts.length > 0) onReply({ answer: parts.join(", ") });
  };
  return (
    <div className="prompt">
      <div className="prompt-title">The agent asks</div>
      <Markdown text={params.question} />
      {options.length > 0 && (
        <div className="options">
          {options.map((o) =>
            params.allowMultiple ? (
              <label key={o} className="option">
                <input type="checkbox" checked={picked.includes(o)} onChange={() => toggle(o)} /> {o}
              </label>
            ) : (
              <button key={o} className="option" onClick={() => onReply({ answer: o })}>
                {o}
              </button>
            ),
          )}
        </div>
      )}
      <div className="prompt-actions">
        <input
          className="grow"
          placeholder={options.length > 0 ? "Or type your own answer…" : "Your answer…"}
          value={text}
          autoFocus={options.length === 0}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
        <button className="primary" onClick={submit} disabled={picked.length === 0 && !text.trim()}>
          Answer
        </button>
      </div>
    </div>
  );
}

function Plan({
  params,
  onReply,
}: {
  params: Extract<PendingPrompt["prompt"], { kind: "plan" }>["params"];
  onReply: Props["onReply"];
}) {
  const [feedback, setFeedback] = useState("");
  return (
    <div className="prompt">
      <div className="prompt-title">Review the plan</div>
      <Markdown text={params.summary} />
      <ol className="plan-steps">
        {params.steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>
      <textarea
        placeholder="Feedback for a revision (optional)…"
        value={feedback}
        rows={2}
        onChange={(e) => setFeedback(e.target.value)}
      />
      <div className="prompt-actions">
        <button className="primary" autoFocus onClick={() => onReply({ action: "approve" })}>
          Approve plan
        </button>
        <button
          disabled={!feedback.trim()}
          onClick={() => onReply({ action: "revise", feedback: feedback.trim() })}
        >
          Request changes
        </button>
        <button className="danger" onClick={() => onReply({ action: "reject" })}>
          Reject
        </button>
      </div>
    </div>
  );
}
