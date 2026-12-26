import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Transform } from "node:stream";

import type { CodexOptions } from "./codexOptions";

/** Count wire bytes before readline buffers a partial frame or decodes UTF-8. */
export function monitorOutput(
  child: ChildProcessWithoutNullStreams,
  limits: CodexOptions["processLimits"],
  exceeded: (error: Error) => void,
) {
  const { maxOutputBytes, maxFrameBytes } = limits ?? {};
  if (!maxOutputBytes && !maxFrameBytes) return child.stdout;

  let remaining = maxOutputBytes ?? Infinity;
  let frameBytes = 0;
  let failed = false;
  function reject(reason: string) {
    failed = true;
    exceeded(new Error(reason));
  }
  function count(chunk: Buffer) {
    if (failed) return false;
    remaining -= chunk.length;
    if (remaining < 0) reject("App Server output exceeded maxOutputBytes");
    return !failed;
  }
  child.stderr.on("data", count);
  return child.stdout.pipe(
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        if (!count(chunk)) return done();
        if (maxFrameBytes) {
          let start = 0;
          while (start < chunk.length) {
            const end = chunk.indexOf(10, start);
            frameBytes += (end < 0 ? chunk.length : end) - start;
            if (frameBytes > maxFrameBytes) {
              reject("App Server message exceeded maxFrameBytes");
              return done();
            }
            if (end < 0) break;
            frameBytes = 0;
            start = end + 1;
          }
        }
        done(null, chunk);
      },
    }),
  );
}
