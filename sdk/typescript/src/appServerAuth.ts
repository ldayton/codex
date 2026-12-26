import type { AuthMode } from "../../../codex-rs/app-server-protocol/schema/typescript/AuthMode";
import type { GetAuthStatusResponse } from "../../../codex-rs/app-server-protocol/schema/typescript/GetAuthStatusResponse";
import type { PlanType } from "../../../codex-rs/app-server-protocol/schema/typescript/PlanType";
import type { Account } from "../../../codex-rs/app-server-protocol/schema/typescript/v2/Account";
import type { GetAccountResponse } from "../../../codex-rs/app-server-protocol/schema/typescript/v2/GetAccountResponse";
import type { LoginAccountResponse } from "../../../codex-rs/app-server-protocol/schema/typescript/v2/LoginAccountResponse";
import type { CodexOptions } from "./codexOptions";
import { envKey } from "./env";

export function appServerApiKey({ apiKey, env }: CodexOptions): string | undefined {
  const source = env ?? process.env;
  return (apiKey || source[envKey(source, "CODEX_API_KEY")])?.trim() || undefined;
}

export function appServerAuthArgs(apiKey: string | undefined): string[] {
  return apiKey ? ["--config", 'cli_auth_credentials_store="ephemeral"'] : [];
}

export async function authenticateAppServer(
  apiKey: string,
  request: (method: string, params: unknown) => Promise<unknown>,
  { config }: { config: Record<string, unknown> },
): Promise<void> {
  // Managed requirements can override the command line. Never submit the key
  // to account/login/start unless the effective store is process-local.
  if (config.cli_auth_credentials_store !== "ephemeral") {
    throw new Error("App Server must use in-memory credential storage for an SDK API key.");
  }

  const login = (await request("account/login/start", {
    type: "apiKey",
    apiKey,
  })) as LoginAccountResponse;
  if (login.type !== "apiKey") {
    throw new Error("App Server did not confirm API key authentication.");
  }
}

/** Credential-free view of the current provider account and login method. */
export type AccountSnapshot = {
  authMethod: AuthMode | null;
  accountType: Account["type"] | null;
  userId: string | null;
  workspaceId: string | null;
  planType: PlanType | null;
};

export async function readAccount(
  request: (method: string, params: unknown) => Promise<unknown>,
): Promise<AccountSnapshot> {
  // account/read groups several distinct login methods under the same account type.
  const state = (await request("account/read", { refreshToken: false })) as GetAccountResponse & {
    workspaceRouting?: { chatgptAccountId?: string };
  };
  const status = (await request("getAuthStatus", {
    includeToken: false,
    refreshToken: false,
  })) as GetAuthStatusResponse;
  return {
    authMethod: status.authMethod ?? null,
    accountType: state.account?.type ?? null,
    userId: state.userId ?? null,
    workspaceId: state.workspaceRouting?.chatgptAccountId ?? null,
    planType: state.account?.type === "chatgpt" ? state.account.planType : null,
  };
}
