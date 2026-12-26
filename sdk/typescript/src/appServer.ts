import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { types } from "node:util";

import type { ServerNotification } from "../../../codex-rs/app-server-protocol/schema/typescript/ServerNotification";
import type { ServerRequest } from "../../../codex-rs/app-server-protocol/schema/typescript/ServerRequest";
import type { ConfigReadResponse } from "../../../codex-rs/app-server-protocol/schema/typescript/v2/ConfigReadResponse";
import type { SandboxPolicy } from "../../../codex-rs/app-server-protocol/schema/typescript/v2/SandboxPolicy";
import type { ThreadReadResponse } from "../../../codex-rs/app-server-protocol/schema/typescript/v2/ThreadReadResponse";
import {
  appServerApiKey,
  authenticateAppServer,
  readAccount,
  type AccountSnapshot,
} from "./appServerAuth";
import { AppServerEvents } from "./appServerEvents";
import { AppServerGoals } from "./appServerGoals";
import { appServerOptions, resumeOverrides } from "./appServerOptions";
import { monitorOutput } from "./appServerOutput";
import { resolveThreadId } from "./appServerResume";
import { abortError, type CodexCli } from "./cli";
import type { ThreadEvent } from "./events";
import { TurnTools } from "./functionTools";
import type { Input } from "./thread";
import type { ThreadOptions } from "./threadOptions";
import type { TurnOptions } from "./turnOptions";

type Message =
  | ServerRequest
  | ServerNotification
  | { id: string; error: { message: string } }
  | { id: string; result: unknown };

type ThreadResponse = {
  thread: { id: string; ephemeral?: boolean };
  isolatedDynamicTools?: boolean;
  approvalPolicy?: string;
  modelProvider?: string;
  model?: string;
  sandbox: SandboxPolicy;
  runtimeWorkspaceRoots?: string[];
  collaborationMode?: { mode: string } | null;
};

// serde_json drops a whole line without replying on invalid Unicode or excessive nesting.
function serializeRequest(message: unknown) {
  const depths = new WeakMap<object, number>();
  const unpaired = /[\uD800-\uDFFF]/u;
  return JSON.stringify(message, function (this: object, key: string, value: unknown) {
    // JSON.stringify unboxes primitive wrappers after calling the replacer.
    if (types.isStringObject(value)) value = String(value);
    if (unpaired.test(key) || (typeof value === "string" && unpaired.test(value))) {
      throw new TypeError("Invalid Unicode in App Server request: unpaired UTF-16 surrogate");
    }
    if (value !== null && typeof value === "object") {
      if (types.isNumberObject(value) || types.isBooleanObject(value)) return value;
      // The replacer's receiver is the parent container, including the RPC envelope.
      const depth = (depths.get(this) ?? 0) + 1;
      if (depth >= 128) {
        throw new TypeError("App Server request exceeds the JSON nesting limit of 127 containers");
      }
      depths.set(value, depth);
    }
    return value;
  });
}

// Raw stderr can contain credentials and config values. Return only known diagnostics.
function startupHint(stderr: string): string | undefined {
  const field = stderr.match(
    /in `(sandbox_mode|approval_policy|model_reasoning_effort|web_search)`/,
  );
  if (field) return `Check the App Server configuration field "${field[1]}".`;
  if (stderr.includes("unknown configuration field"))
    return "Check --config for unknown field names.";
  if (stderr.includes("Invalid override")) return "Check --config overrides for key=value syntax.";
  if (/model provider .*not found/i.test(stderr)) return "Check the configured model provider.";
  if (/invalid configuration|config\.toml/i.test(stderr))
    return "Check config.toml and CLI overrides.";
  if (/unrecognized subcommand|unexpected argument/i.test(stderr)) {
    return "Check that the Codex binary supports app-server --listen stdio://.";
  }
  return undefined;
}

function checkIsolatedNotification(message: ServerNotification) {
  const allowed = (item: { type: string }) =>
    ["userMessage", "agentMessage", "reasoning"].includes(item.type);
  switch (message.method) {
    case "item/started":
    case "item/completed":
      if (allowed(message.params.item)) return;
      break;
    case "turn/completed":
      if ((message.params.turn.items ?? []).every(allowed)) return;
      break;
    case "rawResponseItem/completed":
      if (["message", "agent_message", "reasoning"].includes(message.params.item.type)) return;
      break;
    default:
      return;
  }
  throw new Error("Unexpected item in an isolated thread");
}

export async function appServerAccount(
  cli: CodexCli,
  options: { workingDirectory?: string; signal?: AbortSignal },
): Promise<AccountSnapshot> {
  const cwd = options.workingDirectory ? await realpath(options.workingDirectory) : process.cwd();
  const session = runSession(cli, cwd, options.signal);
  const result = await session.next();
  if (!result.done || !result.value) throw new Error("Missing App Server account response");
  return result.value;
}

/** A turn owns one stdio connection. Dropping the iterator also closes the server. */
export async function* runAppServerTurn(
  cli: CodexCli,
  requestedThread: string | null,
  thread: ThreadOptions,
  input: Input,
  turn: TurnOptions,
  tools: TurnTools,
): AsyncGenerator<ThreadEvent> {
  const { signal } = turn;
  if (signal?.aborted) throw abortError(signal);
  const params = await appServerOptions(input, thread, turn);
  yield* runSession(cli, params.cwd, signal, { requestedThread, thread, turn, tools, params });
}

async function* runSession(
  cli: CodexCli,
  cwd: string,
  signal?: AbortSignal,
  operation?: {
    requestedThread: string | null;
    thread: ThreadOptions;
    turn: TurnOptions;
    tools: TurnTools;
    params: Awaited<ReturnType<typeof appServerOptions>>;
  },
): AsyncGenerator<ThreadEvent, AccountSnapshot | undefined> {
  const {
    requestedThread = null,
    thread = {},
    turn = {},
    tools = new TurnTools(),
    params,
  } = operation ?? {};
  const limits = cli.options.processLimits;
  let account: AccountSnapshot | undefined;
  let checkingAccount = false;
  let threadRequested = false;
  const apiKey = appServerApiKey(cli.options);
  if (signal?.aborted) throw abortError(signal);
  if (
    thread.requireChatgpt &&
    (apiKey ||
      cli.options.baseUrl ||
      cli.options.config?.openai_base_url ||
      cli.options.configOverrides?.some((value) => /^\s*openai_base_url\s*=/.test(value)))
  ) {
    throw new Error("ChatGPT authentication cannot be combined with an API key or base URL");
  }
  const child = cli.startAppServer(cwd, params?.config ?? {}, apiKey);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let terminated = false;
  function terminate() {
    if (terminated) return;
    terminated = true;
    if (limits?.killProcessGroup && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        // The group may already have exited.
      }
    }
    child.kill("SIGKILL");
  }
  let overflow: Error | undefined;
  const stdout = monitorOutput(child, limits, (error) => {
    overflow = error;
    terminate();
    fail(error);
  });
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  let initialized = false;
  let started = false;
  let finished = false;
  let terminalError: Error | undefined;
  // Buffer a small tail only during startup. Drain and discard later diagnostics.
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (!initialized) stderr = (stderr + chunk).slice(-4096);
  });

  // Keep RPC replies independent of iteration, but pause input if the consumer falls behind.
  const events = new Readable({
    objectMode: true,
    read() {
      if (!finished) lines.resume();
    },
  });
  function enqueue(event: ThreadEvent) {
    if (!events.push(event)) lines.pause();
  }
  const startupWarnings: ThreadEvent[] = [];
  const adapter = new AppServerEvents(turn.requireUsage);
  const callbacks = new Map<string, AbortController>();
  type ToolCall = Extract<ServerRequest, { method: "item/tool/call" }>;
  const beforeTurnReply: (ServerNotification | ToolCall)[] = [];
  let threadId: string | null = null;
  let turnId: string | undefined;
  let goals: AppServerGoals | undefined;
  let forceClose: NodeJS.Timeout | undefined;
  // Startup requests are sequential. The server can interleave its own requests at any time.
  let pending:
    | { id: string; resolve: (value: unknown) => void; reject: (err: Error) => void }
    | undefined;

  function encode(message: unknown) {
    try {
      return serializeRequest(message) + "\n";
    } catch (error) {
      // Keep outgoing serialization errors distinct from malformed incoming messages.
      fail(error);
    }
  }

  function send(message: unknown) {
    if (finished) return;
    const line = encode(message);
    if (line) child.stdin.write(line);
  }

  function request(id: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (finished) throw new Error("App Server closed during initialization");
      pending = { id, resolve, reject };
      send({ method: id, id, params });
    });
  }

  function cancel() {
    finish(signal?.aborted ? abortError(signal) : undefined, true);
  }

  function cancelCallbacks() {
    for (const callback of callbacks.values()) callback.abort();
    callbacks.clear();
  }

  function finish(error?: Error, interrupt = false) {
    if (finished) return;
    signal?.removeEventListener("abort", cancel);
    if (interrupt && started && !goals?.waiting && child.stdin.writable) {
      // This process owns only this turn. The ID can still be pending at cancellation.
      send({
        id: "turn/interrupt",
        method: "turn/interrupt",
        params: { threadId, turnId: turnId ?? "" },
      });
    }
    finished = true;
    cancelCallbacks();
    goals?.close();
    pending?.reject(error ?? new Error("App Server closed"));
    // Destroying a Readable drops unread items. Only the caller can discard
    // accepted events. Server errors follow the last event in the queue.
    if (interrupt && error) events.destroy(error);
    else {
      terminalError = error;
      events.push(null);
    }
    lines.close();
    child.stdin.end();
    stdout.resume();
    if (limits?.killProcessGroup && (interrupt || error)) terminate();
    else if (!terminated)
      forceClose = setTimeout(terminate, limits?.shutdownGraceMs ?? 2000).unref();
  }

  function fail(error: unknown) {
    finish(error instanceof Error ? error : new Error("App Server failed"));
  }

  async function start() {
    await request("initialize", {
      clientInfo: { name: "codex_sdk_ts", version: "0.0.0" },
      capabilities: { experimentalApi: true },
    });
    initialized = true;
    stderr = "";
    send({ method: "initialized" });
    const resumeId = await resolveThreadId(requestedThread, cwd, request);
    threadId = resumeId;
    let overrides = {};
    if (
      apiKey ||
      (resumeId &&
        (cli.options.config ||
          cli.options.configOverrides?.length ||
          thread.networkAccessEnabled !== undefined))
    ) {
      const settings = (await request("config/read", {
        includeLayers: resumeId !== null,
        excludeOrigins: true,
      })) as ConfigReadResponse;
      if (apiKey) await authenticateAppServer(apiKey, request, settings);
      if (resumeId) {
        const resumeDirectory = async () => {
          if (thread.workingDirectory) return cwd;
          const saved = (await request("thread/read", {
            threadId: resumeId,
            includeTurns: false,
          })) as ThreadReadResponse;
          return saved.thread.cwd;
        };
        overrides = await resumeOverrides(settings, resumeDirectory, thread.sandboxMode);
      }
    }
    if (!params || thread.requireChatgpt) {
      checkingAccount = true;
      account = await readAccount(request);
      if (!params) return finish();
      const required = thread.requireChatgpt;
      if (
        account.accountType !== "chatgpt" ||
        account.authMethod !== "chatgpt" ||
        (typeof required === "object" && (!required.userId || required.userId !== account.userId))
      ) {
        throw new Error("Required ChatGPT login is unavailable");
      }
    }
    const { startParams, resumeParams } = params;
    threadRequested = true;
    if (resumeId !== null) {
      send({
        id: "thread/resume",
        method: "thread/resume",
        params: { ...overrides, ...resumeParams, excludeTurns: true, threadId: resumeId },
      });
    } else {
      send({
        id: "thread/start",
        method: "thread/start",
        params: {
          ...startParams,
          experimentalRawEvents: true,
          dynamicTools: thread.isolated || tools.definitions.length ? tools.definitions : undefined,
        },
      });
    }
  }

  // Handle the reply synchronously. The next line in the same stdout chunk
  // can already contain a notification belonging to the new thread.
  function startTurn(result: ThreadResponse) {
    if (!params) throw new Error("Unexpected thread response");
    if ((thread.ephemeral || thread.isolated) && result.thread.ephemeral !== true) {
      throw new Error("App Server did not confirm an ephemeral thread");
    }
    if (
      thread.isolated &&
      (result.isolatedDynamicTools !== true ||
        result.approvalPolicy !== "never" ||
        result.sandbox?.type !== "readOnly" ||
        result.sandbox.networkAccess !== false)
    ) {
      throw new Error("App Server did not confirm thread isolation");
    }
    if (thread.requireChatgpt && result.modelProvider !== "openai") {
      throw new Error("App Server did not confirm the OpenAI provider");
    }
    if (
      (thread.requireChatgpt || thread.isolated) &&
      thread.model &&
      result.model !== thread.model
    ) {
      throw new Error("App Server selected a different model");
    }
    threadId = result.thread.id;
    if (!threadId) throw new Error("Missing App Server thread ID");
    // A rejected first prompt leaves no saved thread to resume on retry.
    const line = encode({
      id: "turn/start",
      method: "turn/start",
      params: { ...params.turnParams(result.runtimeWorkspaceRoots, result.sandbox), threadId },
    });
    if (!line || finished) return;
    goals = new AppServerGoals(
      finish,
      !thread.isolated && !turn.outputSchema && result.collaborationMode?.mode !== "plan",
    );
    started = true;
    enqueue({ type: "thread.started", thread_id: threadId });
    for (const warning of startupWarnings) enqueue(warning);
    startupWarnings.length = 0;
    child.stdin.write(line);
  }

  function dispatchTool({ id, params }: ToolCall) {
    if (!started || goals?.waiting || params.threadId !== threadId || params.turnId !== turnId) {
      send({ id, error: { code: -32602, message: "Tool request outside the active turn" } });
      return;
    }
    // Code Mode can be waiting for multiple calls. Reply to each by RPC ID,
    // even when the callbacks finish in a different order.
    if (callbacks.has(params.callId)) {
      send({ id, error: { code: -32602, message: "Duplicate tool call ID" } });
      return;
    }
    const callback = new AbortController();
    callbacks.set(params.callId, callback);
    // Finish replaying early notifications before entering host code. A later
    // notification in that same batch may already have cancelled this call.
    void Promise.resolve()
      .then(() => tools.call(params, callback.signal))
      .then((result) => {
        if (!callback.signal.aborted) send({ id, result });
      })
      .catch(fail);
  }

  function handle(message: Message) {
    if ("error" in message) throw new Error(`${message.id}: ${message.error.message}`);
    if ("result" in message) {
      if (pending && message.id === pending.id) {
        pending.resolve(message.result);
        pending = undefined;
      } else if (
        threadRequested &&
        !started &&
        message.id === (threadId !== null ? "thread/resume" : "thread/start")
      ) {
        if (message.id === "thread/start") tools.registered = tools.definitions;
        startTurn(message.result as ThreadResponse);
      } else if (started && message.id === "turn/start" && !turnId) {
        turnId = (message.result as { turn: { id: string } }).turn.id;
        if (!turnId) throw new Error("Missing App Server turn ID");
        for (const early of beforeTurnReply) {
          if (finished) break;
          handle(early);
        }
        beforeTurnReply.length = 0;
      }
      return;
    }
    if ("id" in message) {
      if (thread.isolated || !params) throw new Error("Unexpected App Server request");
      if (message.method === "item/tool/call") {
        // A tool request cannot establish the identity of the current turn.
        if (started && !turnId && message.params.threadId === threadId)
          beforeTurnReply.push(message);
        else dispatchTool(message);
      } else if (message.method === "mcpServer/elicitation/request") {
        // Preserve exec's distinction between unavailable approval and a user's cancellation.
        const { mode, _meta } = message.params;
        const toolApproval =
          mode === "form" &&
          _meta !== null &&
          typeof _meta === "object" &&
          !Array.isArray(_meta) &&
          _meta.codex_approval_kind === "mcp_tool_call";
        send({
          id: message.id,
          result: {
            action: "cancel",
            content: null,
            _meta: toolApproval ? { codex_approval_cancellation_reason: "non_interactive" } : null,
          },
        });
      } else {
        // This non-interactive SDK cannot grant approvals or answer user input.
        send({ id: message.id, error: { code: -32601, message: "Unsupported request" } });
      }
      return;
    }
    const { params: notification } = message;
    if (checkingAccount && message.method === "account/updated") {
      throw new Error("Account changed during the turn");
    }
    if ((thread.isolated || thread.requireChatgpt) && message.method === "model/rerouted") {
      throw new Error("App Server rerouted the model");
    }
    if (
      notification &&
      "threadId" in notification &&
      notification.threadId &&
      notification.threadId !== threadId
    )
      return;
    if (!started) {
      // Match exec's refusal to run without the user's command rules. App Server
      // reports this as a startup warning and provides no structured error code.
      if (
        message.method === "configWarning" &&
        message.params.summary === "Error parsing rules; custom rules not applied."
      ) {
        throw new Error("Error loading rules. Fix the custom command rules before running a turn.");
      }
      if (
        message.method === "configWarning" ||
        message.method === "warning" ||
        message.method === "deprecationNotice"
      ) {
        startupWarnings.push(...adapter.handle(message));
      }
      return;
    }
    // A resumed thread may run a queued prompt first. Only the reply identifies
    // our turn, which can itself finish before the reply arrives.
    if (!turnId) {
      beforeTurnReply.push(message);
      return;
    }
    if (!goals?.accept(message, turnId)) return;
    if (message.method === "turn/started") turnId = message.params.turn.id;
    if (
      turn.requireUsage &&
      message.method === "thread/tokenUsage/updated" &&
      message.params.turnId !== turnId
    )
      return;
    if (thread.isolated) checkIsolatedNotification(message);
    if (message.method === "item/completed" && message.params.item.type === "dynamicToolCall") {
      // Code Mode can terminate a single cell while other calls are still running.
      const callId = message.params.item.id;
      callbacks.get(callId)?.abort();
      callbacks.delete(callId);
    }
    for (const event of adapter.handle(message)) {
      enqueue(event);
      // Like exec's nonzero exit, reject only after the reader receives turn.failed.
      if (event.type === "turn.failed") return finish(new Error(event.error.message));
    }
    if (message.method === "turn/completed") {
      cancelCallbacks();
      if (message.params.turn.status === "interrupted") throw new Error("Turn interrupted");
      // Keep reading the next turn ID while the goal continuation timer is running.
      if (goals?.waiting) lines.resume();
      else finish();
    }
  }

  signal?.addEventListener("abort", cancel, { once: true });
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  lines.once("error", fail);
  lines.once("close", () => fail(new Error("App Server closed stdout before turn completion")));
  child.once("close", (code, signal) => {
    fail(new Error(`App Server exited before turn completion (${signal ?? code})`));
    clearTimeout(forceClose);
  });
  lines.on("line", (line) => {
    if (finished || signal?.aborted) return;
    try {
      handle(JSON.parse(line));
    } catch (error) {
      // Parser diagnostics may include private fragments of server output.
      fail(
        error instanceof SyntaxError || error instanceof TypeError
          ? new Error("Invalid App Server message")
          : error,
      );
    }
  });
  try {
    void start().catch(fail);
    for await (const event of events) yield event;
    if (terminalError) throw terminalError;
    await closed;
    if (overflow) throw overflow;
    return account;
  } catch (error) {
    if (!initialized && !signal?.aborted && error instanceof Error) {
      // stderr can finish after stdout. Wait for both before classifying the failure.
      await closed;
      const hint = startupHint(stderr);
      if (hint) throw new Error(`${error.message}. ${hint}`, { cause: error });
    }
    throw error;
  } finally {
    cancel();
    await closed;
    clearTimeout(forceClose);
  }
}
