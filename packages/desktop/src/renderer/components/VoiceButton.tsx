import { useEffect, useRef, useState } from "react";
import { cleanIpcError } from "../state.js";
import { pickRecorderMime, type SttChoice } from "../voice.js";

const api = window.scissor;
/** Whisper takes up to 25 MB; two minutes of Opus is far below that. */
const MAX_RECORD_MS = 120_000;

interface Props {
  choice: SttChoice;
  locale: string;
  disabled: boolean;
  onText(text: string): void;
  onError(message: string): void;
}

type Phase = "idle" | "listening" | "recording" | "transcribing";

/**
 * The composer's mic. With the OS recognizer, main listens for one utterance
 * (live partials shown as a hint); with Whisper, this records until clicked
 * again (or two minutes), then main transcribes the audio.
 */
export function VoiceButton({ choice, locale, disabled, onText, onError }: Props) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [partial, setPartial] = useState("");
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => api.onVoicePartial(setPartial), []);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (recorder.current?.state === "recording") recorder.current.stop();
      void api.voiceCancel();
    },
    [],
  );

  const listen = async () => {
    setPhase("listening");
    setPartial("");
    try {
      onText(await api.voiceListen(locale ? { locale } : {}));
    } catch (err) {
      onError(cleanIpcError(err));
    } finally {
      setPhase("idle");
      setPartial("");
    }
  };

  const record = async () => {
    try {
      if (!(await api.voiceMicAccess())) throw new Error("Microphone access was denied (System Settings → Privacy → Microphone).");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickRecorderMime((m) => MediaRecorder.isTypeSupported(m));
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      rec.onstop = async () => {
        clearTimeout(timer.current);
        stream.getTracks().forEach((t) => t.stop());
        recorder.current = null;
        setPhase("transcribing");
        try {
          const blob = new Blob(chunks, { type: rec.mimeType || mime });
          onText(await api.voiceTranscribe(await blob.arrayBuffer(), blob.type, locale || undefined));
        } catch (err) {
          onError(cleanIpcError(err));
        } finally {
          setPhase("idle");
        }
      };
      recorder.current = rec;
      rec.start();
      setPhase("recording");
      timer.current = setTimeout(() => rec.state === "recording" && rec.stop(), MAX_RECORD_MS);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
      setPhase("idle");
    }
  };

  const click = () => {
    if (phase === "listening") return void api.voiceCancel();
    if (phase === "recording") return recorder.current?.stop();
    if (phase !== "idle" || choice.mode === "none") return;
    void (choice.mode === "system" ? listen() : record());
  };

  const busy = phase !== "idle";
  const title =
    choice.mode === "none"
      ? choice.reason
      : phase === "listening"
        ? "Listening… click to cancel"
        : phase === "recording"
          ? "Recording… click to stop and transcribe"
          : phase === "transcribing"
            ? "Transcribing…"
            : `Dictate (${choice.mode === "system" ? "OS speech recognizer" : "Whisper"})`;

  return (
    <div className="voice">
      {partial && <span className="voice-partial">{partial}</span>}
      <button
        className={`mic ${busy ? "mic-active" : ""}`}
        title={title}
        aria-label={title}
        disabled={(disabled && !busy) || choice.mode === "none" || phase === "transcribing"}
        onClick={click}
      >
        {phase === "transcribing" ? "…" : busy ? "■" : "🎤"}
      </button>
    </div>
  );
}
