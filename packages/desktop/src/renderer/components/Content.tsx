import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { stripAnsi } from "../state.js";

/**
 * Model text as Markdown. react-markdown never renders raw HTML and strips
 * javascript: URLs; links open in the system browser, never in the app.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                if (href) void window.scissor.openExternal(href);
              }}
            >
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

export function DiffView({ diff }: { diff: string }) {
  return (
    <pre className="diff">
      {diff.split("\n").map((line, i) => {
        const cls = line.startsWith("+++") || line.startsWith("---")
          ? "diff-file"
          : line.startsWith("@@")
            ? "diff-hunk"
            : line.startsWith("+")
              ? "diff-add"
              : line.startsWith("-")
                ? "diff-del"
                : "";
        return (
          <div key={i} className={cls}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

const OUTPUT_PREVIEW_CHARS = 4000;

/** Tool output: ANSI stripped, long output collapsed behind "show all". */
export function Output({ text, error }: { text: string; error?: boolean }) {
  const [all, setAll] = useState(false);
  const clean = stripAnsi(text);
  const long = clean.length > OUTPUT_PREVIEW_CHARS;
  return (
    <div>
      <pre className={error ? "output output-error" : "output"}>
        {long && !all ? `${clean.slice(0, OUTPUT_PREVIEW_CHARS)}\n…` : clean}
      </pre>
      {long && (
        <button className="link" onClick={() => setAll(!all)}>
          {all ? "show less" : `show all (${clean.length.toLocaleString()} chars)`}
        </button>
      )}
    </div>
  );
}
