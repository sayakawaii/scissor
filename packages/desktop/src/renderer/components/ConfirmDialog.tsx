import { useEffect } from "react";

export interface ConfirmChoice {
  label: string;
  tone?: "primary" | "danger";
  onChoose(): void;
}

interface Props {
  title: string;
  body: string;
  choices: ConfirmChoice[];
  onCancel(): void;
}

/** A small modal with explicit choices plus Cancel (Esc). */
export function ConfirmDialog({ title, body, choices, onCancel }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal modal-small" onClick={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        <p>{body}</p>
        <div className="prompt-actions">
          {choices.map((c, i) => (
            <button key={c.label} className={c.tone ?? ""} autoFocus={i === 0} onClick={c.onChoose}>
              {c.label}
            </button>
          ))}
          <button onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
