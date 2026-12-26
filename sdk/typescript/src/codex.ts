import { appServerAccount } from "./appServer";
import type { AccountSnapshot } from "./appServerAuth";
import { CodexOptions } from "./codexOptions";
import { CodexCli } from "./cli";
import { Thread } from "./thread";
import { ThreadOptions } from "./threadOptions";

/**
 * Codex is the main class for interacting with the Codex agent.
 *
 * Use the `startThread()` method to start a new thread or `resumeThread()` to resume a previously started thread.
 */
export class Codex {
  private readonly cli: CodexCli;

  constructor(options: CodexOptions = {}) {
    this.cli = new CodexCli(options);
  }

  /** Inspect the current login without starting a thread or requesting tokens. */
  account(
    options: { workingDirectory?: string; signal?: AbortSignal } = {},
  ): Promise<AccountSnapshot> {
    return appServerAccount(this.cli, options);
  }

  /**
   * Starts a new conversation with an agent.
   * @returns A new thread instance.
   */
  startThread(options: ThreadOptions = {}): Thread {
    return new Thread(this.cli, options);
  }

  /**
   * Resumes a conversation with an agent based on the thread id.
   * Threads are persisted in ~/.codex/sessions.
   *
   * @param id The id of the thread to resume.
   * @returns A new thread instance.
   */
  resumeThread(id: string, options: ThreadOptions = {}): Thread {
    return new Thread(this.cli, options, id);
  }
}
