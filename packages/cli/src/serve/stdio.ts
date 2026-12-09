import { createLineSplitter } from "@scissor/core";
import { createEngineServer } from "./server.js";

/**
 * Run the engine protocol over stdin/stdout until the host sends `shutdown`
 * or closes stdin. Resolves with the process exit code once the final frame
 * has been flushed.
 */
export function runServeStdio(): Promise<number> {
  const writeFrame = process.stdout.write.bind(process.stdout);
  // stdout carries protocol frames only; anything else that would print there
  // (a stray console.log, a chatty library) is diverted to stderr.
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      writeFrame("", () => resolve(0));
    };

    const server = createEngineServer({
      send: (line) => {
        writeFrame(line + "\n");
      },
      onShutdown: finish,
    });
    const feed = createLineSplitter((line) => server.receive(line));
    process.stdin.on("data", (chunk: Buffer) => feed(chunk));
    process.stdin.on("end", () => {
      feed();
      void server.close().then(finish);
    });
  });
}
