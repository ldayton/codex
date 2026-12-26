export type ApprovalMode = "never" | "on-request" | "on-failure" | "untrusted";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type ModelReasoningEffort =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export type WebSearchMode = "disabled" | "cached" | "indexed" | "live";

export type ThreadOptions = {
  model?: string;
  /** Use a fresh, single-use thread without persisted session history. */
  ephemeral?: boolean;
  /** Experimental tool-free session with explicit instructions. Implies ephemeral. */
  isolated?: { baseInstructions: string; developerInstructions: string };
  /** Require ChatGPT authentication on this connection before submitting input. */
  requireChatgpt?: boolean | { userId: string };
  /** Source classification applied when this thread is first created. */
  threadSource?: string;
  sandboxMode?: SandboxMode;
  workingDirectory?: string;
  skipGitRepoCheck?: boolean;
  modelReasoningEffort?: ModelReasoningEffort;
  networkAccessEnabled?: boolean;
  webSearchMode?: WebSearchMode;
  webSearchEnabled?: boolean;
  approvalPolicy?: ApprovalMode;
  additionalDirectories?: string[];
};
