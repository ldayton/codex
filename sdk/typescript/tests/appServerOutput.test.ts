import { writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, it } from "@jest/globals";

import { Codex } from "../src/codex";

it.each([0, -1, NaN, Infinity, 1.5])("rejects an invalid byte limit of %s", (maxOutputBytes) => {
  expect(() => new Codex({ processLimits: { maxOutputBytes } })).toThrow(RangeError);
});

async function fixture(script: string) {
  const cwd = process.env.CODEX_HOME!;
  // Node runs the file named by the first argument of the SDK's spawn call.
  await writeFile(path.join(cwd, "app-server"), script);
  return new Codex({
    codexPathOverride: process.execPath,
    env: {},
    processLimits: { maxOutputBytes: 65536, killProcessGroup: process.platform !== "win32" },
  }).startThread({ workingDirectory: cwd, skipGitRepoCheck: true });
}

it("kills a noisy server before initialization completes", async () => {
  const thread = await fixture(`
    process.stderr.write(Buffer.alloc(65537));
    setInterval(() => {}, 1000);
  `);
  await expect(thread.run("Hello", { signal: AbortSignal.timeout(3000) })).rejects.toThrow(
    "maxOutputBytes",
  );
});

const posix = process.platform === "win32" ? it.skip : it;
posix("cancels a process group even when a descendant holds the pipes open", async () => {
  const thread = await fixture(`
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "inherit" });
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id } = JSON.parse(line);
      if (id === "initialize") console.log(JSON.stringify({ id, result: {} }));
      if (id === "thread/start") console.log(JSON.stringify({ id, result: { thread: { id: "thread" } } }));
    });
  `);
  const controller = new AbortController();
  const { events } = await thread.runStreamed("Hello", { signal: controller.signal });
  expect((await events.next()).value).toMatchObject({ type: "thread.started" });
  controller.abort();
  await expect(events.next()).rejects.toMatchObject({ name: "AbortError" });
});
