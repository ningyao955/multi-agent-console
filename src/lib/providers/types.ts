import type { ErrorCode, ModelBinding, ModelChannel } from "@/lib/domain/project";

export interface CatalogItem {
  provider: string;
  providerLabel: string;
  channel: ModelChannel;
  modelId: string;
  modelLabel: string;
  credentialRef: string;
  ready: boolean;
  hint: string;
}

export interface CredentialView {
  credentialRef: string;
  provider: string;
  providerLabel: string;
  channel: ModelChannel;
  /** Last 4 characters only. Null when nothing is saved. */
  last4: string | null;
  installed: boolean;
  hint: string;
}

export interface CheckInput {
  provider: string;
  modelId: string;
  channel: ModelChannel;
  credentialRef?: string;
}

/**
 * Detection and invocation sit behind this interface.
 * The in-test build ships a mock. A real adapter would shell out to local CLIs
 * and call vendor APIs without putting secrets on the project.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface InvokeRequest {
  credentialRef: string;
  modelId: string;
  system: string;
  messages: { role: "user" | "assistant"; content: string }[];
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface InvokeError {
  code: ErrorCode;
  /** Upstream status, or the status this server returned. Null for a timeout or no response. */
  httpStatus?: number | null;
  retryAfterMs?: number;
  message: string;
}

export interface InvokeResult {
  ok: boolean;
  text?: string;
  usage: TokenUsage | null;
  error?: InvokeError;
  /** Total time, including retry waits. */
  latencyMs: number;
  /** Duration of the last attempt only. */
  lastLatencyMs?: number;
  attempts: number;
  /** Which key the server used. */
  keySource?: "user" | "shared" | "none";
}

export interface ProviderAdapter {
  listCatalog(): CatalogItem[];
  check(input: CheckInput, now: string, signal?: AbortSignal): Promise<ModelBinding>;
  invoke(request: InvokeRequest): Promise<InvokeResult>;
  saveApiKey(provider: string, secret: string): CredentialView;
  credentialViews(): CredentialView[];
  uninstallCli(provider: string): void;
  installCli(provider: string): void;
  /** Marks one credential ref down. Other bots keep their own refs. */
  markRefDown(credentialRef: string): void;
  restoreRef(credentialRef: string): void;
  revokeKey(credentialRef: string): void;
  projectDataLeaksSecret(data: unknown): boolean;
}
