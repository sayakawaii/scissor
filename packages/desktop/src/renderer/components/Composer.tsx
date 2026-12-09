import { useState } from "react";

interface Props {
  running: boolean;
  disabled: boolean;
  onSend(text: string): void;
  onStop(): void;
}

export function Composer({ running, disabled, onSend, onStop }: Props) {
  const [text, setText] = useState("");
  const send = () => {
    const t = text.trim();
    if (!t || running || disabled) return;
    onSend(t);
    setText("");
  };
  return (
    <div className="composer">
      <textarea
        value={text}
        rows={3}
        disabled={disabled}
        placeholder={disabled ? "This session has ended." : "Ask scissor…  (Enter to send, Shift+Enter for a new line)"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      {running ? (
        <button className="danger" onClick={onStop}>
          Stop
        </button>
      ) : (
        <button className="primary" onClick={send} disabled={disabled || !text.trim()}>
          Send
        </button>
      )}
    </div>
  );
}
