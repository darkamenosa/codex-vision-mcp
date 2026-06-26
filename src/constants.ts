import os from "node:os";
import path from "node:path";

export const PACKAGE_NAME = "codex-vision-mcp";
export const PACKAGE_VERSION = "0.1.0";

export const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const DEFAULT_RESPONSES_MODEL = "gpt-5.5";
export const DEFAULT_REFRESH_URL = "https://auth.openai.com/oauth/token";
export const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const DEFAULT_CODEX_USER_AGENT_VERSION = "0.137.0";

export const DEFAULT_CODEX_AUTH_PATH = path.join(os.homedir(), ".codex", "auth.json");
export const DEFAULT_REFRESH_SKEW_SECONDS = 5 * 60;
export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_IMAGE_DETAIL = "high";
export const DEFAULT_MAX_IMAGE_MB = 10;
export const DEFAULT_MAX_VIDEO_MB = 50;
export const DEFAULT_VIDEO_FRAMES = 4;

export const FILE_LOCK_TIMEOUT_ERROR_CODE = "file_lock_timeout";

export const AUTH_STORE_LOCK_OPTIONS = {
  retries: {
    retries: 10,
    factor: 2,
    minTimeout: 100,
    maxTimeout: 10_000,
    randomize: true
  },
  stale: 30_000
} as const;
