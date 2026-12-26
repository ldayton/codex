export type CodexConfigValue = string | number | boolean | CodexConfigValue[] | CodexConfigObject;

export type CodexConfigObject = { [key: string]: CodexConfigValue };

export type CodexOptions = {
  codexPathOverride?: string;
  /** Limits apply to each spawned App Server, including initialization. */
  processLimits?: {
    /** Maximum combined stdout and stderr bytes. */
    maxOutputBytes?: number;
    /** Maximum bytes before a newline on stdout. */
    maxFrameBytes?: number;
    /** Start a separate POSIX process group and terminate it on cancellation. */
    killProcessGroup?: boolean;
    /** Grace period after closing stdin, in milliseconds. Defaults to 2000. */
    shutdownGraceMs?: number;
  };
  baseUrl?: string;
  apiKey?: string;
  /**
   * Additional `--config key=value` overrides to pass to the Codex CLI.
   *
   * Provide a JSON object and the SDK will flatten it into dotted paths and
   * serialize values as TOML literals so they are compatible with the CLI's
   * `--config` parsing.
   */
  config?: CodexConfigObject;
  /**
   * Raw `--config key=value` overrides to pass unchanged to the Codex CLI after
   * structured configuration and before SDK-managed or thread-specific overrides.
   */
  configOverrides?: string[];
  /**
   * Environment variables passed to the Codex CLI process. When provided, the SDK
   * will not inherit variables from `process.env`.
   */
  env?: Record<string, string>;
};
