import { useState } from "react";
import { appendTranscript, type SttChoice } from "../voice.js";
import { VoiceButton } from "./VoiceButton.js";

export interface ComposerVoice {
  choice: SttChoice;
  locale: string;
  autoSend: boolean;
  speaking: boolean;
  onStopSpeaking(): void;
  onError(message: string): void;
}

interface Props {
  running: boolean;
  disabled: boolean;
  /** Shown instead of the normal hint while disabled. */
  disabledHint?: string;
  voice?: ComposerVoice;
  onSend(text: string): void;
  onStop(): void;
}

export function Composer({ running, disabled, disabledHint, voice, onSend, onStop }: Props) {
  const [text, setText] = useState("");
  const send = (value = text) => {
    const t = value.trim();
    if (!t || running || disabled) return;
    onSend(t);
    setText("");
  };
  const dictated = (transcript: string) => {
    const next = appendTranscript(text, transcript);
    if (voice?.autoSend && transcript.trim() && !running && !disabled) send(next);
    else setText(next);
  };
  return (
    <div className="composer">
      <textarea
        value={text}
        rows={3}
        disabled={disabled}
        placeholder={
          disabled ? (disabledHint ?? "This session has ended.") : "Ask scissor…  (Enter to send, Shift+Enter for a new line)"
        }
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="composer-actions">
        {voice?.speaking && (
          <button onClick={voice.onStopSpeaking} title="Stop reading the reply aloud">
            🔇
          </button>
        )}
        {voice && (
          <VoiceButton choice={voice.choice} locale={voice.locale} disabled={disabled} onText={dictated} onError={voice.onError} />
        )}
        {running ? (
          <button className="danger" onClick={onStop}>
            Stop
          </button>
        ) : (
          <button className="primary" onClick={() => send()} disabled={disabled || !text.trim()}>
            Send
          </button>
        )}
      </div>
    </div>
  );
}
