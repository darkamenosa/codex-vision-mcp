export type ImageDetail = "auto" | "low" | "high" | "original";

export type AuthFormat = "codex-auth-json";

export interface AuthInfo {
  accessToken: string;
  accountId: string;
  authJson: Record<string, unknown>;
  authPath: string;
  authFormat: AuthFormat;
  authMode: string | null;
  email: string | null;
  expiresMs: number | null;
  lastRefresh: string | null;
  profileId: string | null;
  provider: string;
  refreshToken: string | null;
  tokenPayload: Record<string, unknown> | null;
}

export interface AuthOptions {
  authPath?: string | null;
  authPathExplicit?: boolean;
  forceRefresh?: boolean;
  refresh?: boolean;
  refreshSkewSeconds?: number;
  refreshUrl?: string;
  quiet?: boolean;
  verbose?: boolean;
}

export interface RefreshResult {
  auth: AuthInfo;
  refreshed: boolean;
  skipped: string | null;
}

export interface PreparedAuth {
  auth: AuthInfo;
  refresh: RefreshResult | null;
}

export interface InputImage {
  imageUrl: string;
  detail: ImageDetail;
  source: string;
  bytes: number | null;
  mime: string | null;
}

export interface VisionCompletionResult {
  text: string;
  requestId: string;
  sessionId: string;
  endpoint: string;
  model: string;
  imageCount: number;
  responseId: string | null;
}

export interface ToolMetadata {
  request_id: string;
  session_id: string;
  endpoint: string;
  model: string;
  image_count: number;
  response_id: string | null;
}
