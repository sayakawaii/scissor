import { useEffect, useRef, useState } from "react";
import { describeCall, isUnifiedDiff, type ChatItem } from "../state.js";
import { DiffView, Markdown, Output } from "./Content.js";

type ToolItem = Extract<ChatItem, { kind: "tool" }>;

function ToolCard({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const detail = item.preview?.detail;
  const desc = describeCall(item.call, item.preview);
  return (
    <div className={`tool tool-${item.status}`}>
      <button className="tool-head" onClick={() => setOpen(!open)}>
        <span className={`dot dot-${item.status}`} />
        <span className="tool-name">{item.call.name}</span>
        <span className="tool-desc">{desc}</span>
        {item.preview?.dangerous && <span className="badge badge-danger">dangerous</span>}
        <span className="chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="tool-body">
          {detail ? (
            isUnifiedDiff(detail) ? <DiffView diff={detail} /> : <Output text={detail} />
          ) : (
            <Output text={JSON.stringify(item.call.arguments, null, 2)} />
          )}
          {item.result && (
            <>
              <div className="tool-sep">result</div>
              <Output text={item.result.content} error={item.result.isError} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Reasoning({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="reasoning">
      <button className="link" onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} thinking
      </button>
      {open && <pre className="reasoning-body">{text}</pre>}
    </div>
  );
}

export function ChatView({ items, running }: { items: ChatItem[]; running: boolean }) {
  const end = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  // Follow new output only while the user is at the bottom.
  useEffect(() => {
    if (stick.current) end.current?.scrollIntoView({ block: "end" });
  }, [items]);

  return (
    <div
      className="chat"
      ref={scroller}
      onScroll={() => {
        const el = scroller.current;
        if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      {items.length === 0 && <div className="empty">Ask scissor to do something in this workspace.</div>}
      {items.map((it) => {
        switch (it.kind) {
          case "user":
            return (
              <div key={it.id} className="msg msg-user">
                {it.text}
              </div>
            );
          case "assistant":
            return (
              <div key={it.id} className="msg msg-assistant">
                <Markdown text={it.text} />
              </div>
            );
          case "reasoning":
            return <Reasoning key={it.id} text={it.text} />;
          case "tool":
            return <ToolCard key={it.id} item={it} />;
          case "notice":
            return (
              <div key={it.id} className={`notice notice-${it.tone}`}>
                {it.text}
              </div>
            );
        }
      })}
      {running && <div className="working">working…</div>}
      <div ref={end} />
    </div>
  );
}
