import { createHash } from "node:crypto";
import fsSync from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTH_STORE_LOCK_OPTIONS,
  CODEX_OAUTH_CLIENT_ID,
  DEFAULT_CODEX_AUTH_PATH,
  DEFAULT_REFRESH_SKEW_SECONDS,
  DEFAULT_REFRESH_URL,
  FILE_LOCK_TIMEOUT_ERROR_CODE
} from "../constants.js";
import type { AuthFormat, AuthInfo, AuthOptions, PreparedAuth, RefreshResult } from "../types.js";
import { codexUserAgent } from "../utils/codex-metadata.js";
import { ApiError, errorMessage } from "../utils/errors.js";

interface LockOptions {
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize: boolean;
  };
  stale: number;
}

interface HeldLock {
  count: number;
  handle: fs.FileHandle;
  lockPath: string;
}

const HELD_LOCKS = new Map<string, HeldLock>();
const REFRESH_CALL_TIMEOUT_MS = 120_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function resolveUserPath(input: string): string {
  if (input === "~") {
    return os.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function resolvePathFromCwd(input: string): string {
  return path.resolve(resolveUserPath(input));
}

function existingFileSync(pathname: string | null | undefined): pathname is string {
  try {
    return Boolean(pathname && fsSync.statSync(pathname).isFile());
  } catch {
    return false;
  }
}

function uniq<T>(values: Array<T | null | undefined>): T[] {
  return [...new Set(values.filter((value): value is T => value !== null && value !== undefined))];
}

function authPathCandidates(): string[] {
  const envCandidates = [
    process.env.CODEX_VISION_AUTH_JSON,
    process.env.CODEX_IMAGEN_AUTH_JSON,
    process.env.CODEX_AUTH_JSON
  ].map((value) => (value?.trim() ? resolvePathFromCwd(value.trim()) : null));

  const codexHome = process.env.CODEX_HOME?.trim()
    ? path.join(resolvePathFromCwd(process.env.CODEX_HOME.trim()), "auth.json")
    : null;

  return uniq([
    ...envCandidates,
    codexHome,
    DEFAULT_CODEX_AUTH_PATH
  ]);
}

function profileAccess(profile: Record<string, unknown>): string | null {
  return stringValue(profile.access) ?? stringValue(profile.access_token) ?? stringValue(profile.token);
}

function profileRefresh(profile: Record<string, unknown>): string | null {
  return stringValue(profile.refresh) ?? stringValue(profile.refresh_token);
}

function profileAccountId(profile: Record<string, unknown>): string | null {
  return stringValue(profile.accountId) ?? stringValue(profile.account_id) ?? stringValue(profile.account);
}

function profileEmail(profile: Record<string, unknown>): string | null {
  return stringValue(profile.email);
}

function normalizeExpiresMs(value: unknown): number | null {
  const numeric = numberValue(value);
  if (numeric === null) {
    return null;
  }
  return numeric > 10_000_000_000 ? numeric : numeric * 1000;
}

function base64UrlDecode(input: string): string {
  const padded = input.padEnd(input.length + ((4 - (input.length % 4)) % 4), "=");
  const normalized = padded.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  try {
    const parsed = JSON.parse(base64UrlDecode(parts[1]));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildAuthResult(params: {
  authJson: Record<string, unknown>;
  authPath: string;
  authFormat: AuthFormat;
  authMode?: string | null;
  lastRefresh?: string | null;
  profileId?: string | null;
  profile: Record<string, unknown>;
}): AuthInfo {
  const accessToken = profileAccess(params.profile);
  const refreshToken = profileRefresh(params.profile);
  const accountId = profileAccountId(params.profile);
  const email = profileEmail(params.profile);
  const provider =
    stringValue(params.profile.provider) ??
    (params.profileId?.includes(":") ? params.profileId.split(":")[0] ?? "openai-codex" : "openai-codex");

  if (!accessToken) {
    throw new Error(`No access token found in ${params.authPath}`);
  }
  if (!accountId) {
    throw new Error(`No accountId found in ${params.authPath}`);
  }

  const tokenPayload = decodeJwtPayload(accessToken);
  const expiresMs =
    normalizeExpiresMs(params.profile.expires) ??
    (typeof tokenPayload?.exp === "number" ? tokenPayload.exp * 1000 : null);

  return {
    accessToken,
    accountId,
    authJson: params.authJson,
    authPath: params.authPath,
    authFormat: params.authFormat,
    authMode: params.authMode ?? null,
    email,
    expiresMs,
    lastRefresh: params.lastRefresh ?? null,
    profileId: params.profileId ?? null,
    provider,
    refreshToken,
    tokenPayload
  };
}

function parseAuthJson(auth: Record<string, unknown>, authPath: string): AuthInfo {
  const tokens = asRecord(auth.tokens);
  if (Object.keys(tokens).length > 0) {
    return buildAuthResult({
      authJson: auth,
      authPath,
      authFormat: "codex-auth-json",
      authMode: stringValue(auth.auth_mode),
      lastRefresh: stringValue(auth.last_refresh),
      profile: {
        access: tokens.access_token,
        refresh: tokens.refresh_token,
        accountId: tokens.account_id
      }
    });
  }

  throw new Error(`No Codex OAuth tokens found in ${authPath}`);
}

async function readAuthWithOptions(authPath: string): Promise<AuthInfo> {
  const raw = await fs.readFile(authPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid auth JSON in ${authPath}`);
  }
  return parseAuthJson(parsed, authPath);
}

function tokenSecondsLeft(auth: AuthInfo): number | null {
  if (typeof auth.tokenPayload?.exp === "number") {
    return auth.tokenPayload.exp - Math.floor(Date.now() / 1000);
  }
  if (auth.expiresMs) {
    return Math.floor((auth.expiresMs - Date.now()) / 1000);
  }
  return null;
}

function staleRefreshReason(auth: AuthInfo, options: AuthOptions): string | null {
  const secondsLeft = tokenSecondsLeft(auth);
  const refreshSkewSeconds = options.refreshSkewSeconds ?? DEFAULT_REFRESH_SKEW_SECONDS;
  if (secondsLeft !== null) {
    if (secondsLeft <= refreshSkewSeconds) {
      return secondsLeft <= 0 ? "access token expired" : `access token expires soon (${secondsLeft}s)`;
    }
    return null;
  }

  if (!auth.lastRefresh) {
    return null;
  }

  const lastRefreshMs = Date.parse(auth.lastRefresh);
  if (!Number.isFinite(lastRefreshMs)) {
    return null;
  }

  return lastRefreshMs < Date.now() - 8 * 24 * 60 * 60 * 1000 ? "last_refresh is older than 8 days" : null;
}

async function writeAuthJsonAtomic(authPath: string, authJson: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(authPath), { recursive: true });
  const tempPath = path.join(path.dirname(authPath), `.${path.basename(authPath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tempPath, `${JSON.stringify(authJson, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tempPath, authPath);
  if (process.platform !== "win32") {
    await fs.chmod(authPath, 0o600);
  }
}

function refreshedExpiresMs(refreshResponse: Record<string, unknown>): number | null {
  const expiresAt = normalizeExpiresMs(refreshResponse.expires_at);
  if (expiresAt) {
    return expiresAt;
  }
  const expiresIn = numberValue(refreshResponse.expires_in);
  if (expiresIn) {
    return Date.now() + expiresIn * 1000;
  }
  const accessToken = stringValue(refreshResponse.access_token);
  const payload = accessToken ? decodeJwtPayload(accessToken) : null;
  return typeof payload?.exp === "number" ? payload.exp * 1000 : null;
}

function mergeRefreshResponseForAuth(currentAuth: AuthInfo, refreshResponse: Record<string, unknown>): Record<string, unknown> {
  const nextAuthJson = structuredClone(currentAuth.authJson);
  const tokens = asRecord(nextAuthJson.tokens);
  nextAuthJson.tokens = tokens;
  if (refreshResponse.id_token) tokens.id_token = refreshResponse.id_token;
  if (refreshResponse.access_token) tokens.access_token = refreshResponse.access_token;
  if (refreshResponse.refresh_token) tokens.refresh_token = refreshResponse.refresh_token;
  nextAuthJson.last_refresh = new Date().toISOString();
  return nextAuthJson;
}

function computeDelayMs(options: LockOptions["retries"], attempt: number): number {
  const base = Math.min(options.maxTimeout, Math.max(options.minTimeout, options.minTimeout * options.factor ** attempt));
  const jitter = options.randomize ? 1 + Math.random() : 1;
  return Math.min(options.maxTimeout, Math.round(base * jitter));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const payload = JSON.parse(raw);
    if (typeof payload.pid === "number" && !isPidAlive(payload.pid)) {
      return true;
    }
    const createdAt = stringValue(payload.createdAt);
    if (createdAt && Date.now() - Date.parse(createdAt) > staleMs) {
      return true;
    }
  } catch {
    return true;
  }

  try {
    const stat = await fs.stat(lockPath);
    return Date.now() - stat.mtimeMs > staleMs;
  } catch {
    return true;
  }
}

async function releaseHeldLock(normalizedFile: string): Promise<void> {
  const current = HELD_LOCKS.get(normalizedFile);
  if (!current) {
    return;
  }
  current.count -= 1;
  if (current.count > 0) {
    return;
  }
  HELD_LOCKS.delete(normalizedFile);
  await current.handle.close().catch(() => undefined);
  await fs.rm(current.lockPath, { force: true }).catch(() => undefined);
}

async function resolveNormalizedFilePath(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  try {
    return path.join(await fs.realpath(dir), path.basename(resolved));
  } catch {
    return resolved;
  }
}

function createFileLockTimeoutError(normalizedFile: string, lockPath: string): Error {
  return Object.assign(new Error(`file lock timeout for ${normalizedFile}`), {
    code: FILE_LOCK_TIMEOUT_ERROR_CODE,
    lockPath
  });
}

async function acquireFileLock(filePath: string, options: LockOptions): Promise<{ release: () => Promise<void> }> {
  const normalizedFile = await resolveNormalizedFilePath(filePath);
  const lockPath = `${normalizedFile}.lock`;
  const held = HELD_LOCKS.get(normalizedFile);
  if (held) {
    held.count += 1;
    return { release: () => releaseHeldLock(normalizedFile) };
  }

  for (let attempt = 0; attempt <= options.retries.retries; attempt += 1) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }, null, 2));
      HELD_LOCKS.set(normalizedFile, { count: 1, handle, lockPath });
      return { release: () => releaseHeldLock(normalizedFile) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (await isStaleLock(lockPath, options.stale)) {
        await fs.rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }
      if (attempt >= options.retries.retries) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, computeDelayMs(options.retries, attempt)));
    }
  }

  throw createFileLockTimeoutError(normalizedFile, lockPath);
}

async function withFileLock<T>(filePath: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  const lock = await acquireFileLock(filePath, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

async function postRefreshRequest(options: AuthOptions, refreshToken: string): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REFRESH_CALL_TIMEOUT_MS);
  try {
    return await fetch(options.refreshUrl ?? DEFAULT_REFRESH_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        originator: "codex_cli_rs",
        "user-agent": codexUserAgent()
      },
      body: JSON.stringify({
        client_id: CODEX_OAUTH_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken
      }),
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

function tryParseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function refreshErrorCode(body: string): string | null {
  const parsed = tryParseJson(body);
  if (!parsed) {
    return null;
  }
  if (typeof parsed.error === "string") {
    return parsed.error;
  }
  const error = asRecord(parsed.error);
  return stringValue(error.code) ?? stringValue(parsed.code);
}

function refreshFailureMessage(status: number, body: string): string {
  const code = refreshErrorCode(body);
  const signInAgain = "Sign in again with Codex OAuth.";

  if (status === 401) {
    if (code === "refresh_token_expired") return `Refresh token expired. ${signInAgain}`;
    if (code === "refresh_token_reused") return `Refresh token was already used. ${signInAgain}`;
    if (code === "refresh_token_invalidated") return `Refresh token was revoked. ${signInAgain}`;
    return `Refresh token was rejected. ${signInAgain}`;
  }

  const parsed = tryParseJson(body);
  const error = asRecord(parsed?.error);
  const message =
    stringValue(error.message) ??
    stringValue(parsed?.error_description) ??
    stringValue(parsed?.message) ??
    body.trim() ??
    "(empty response)";
  return `Refresh request failed: HTTP ${status}: ${message}`;
}

function isRefreshTokenReusedResponse(status: number, body: string): boolean {
  if (status !== 401) {
    return false;
  }
  if (refreshErrorCode(body) === "refresh_token_reused") {
    return true;
  }
  const text = body.toLowerCase();
  return (
    text.includes("refresh_token_reused") ||
    text.includes("refresh token has already been used") ||
    text.includes("already been used to generate a new access token")
  );
}

function canUseExistingAccessAfterRefreshReuse(auth: AuthInfo, reason: string): boolean {
  if (["forced refresh", "refresh-only", "401 from Codex backend"].includes(reason)) {
    return false;
  }
  const secondsLeft = tokenSecondsLeft(auth);
  return secondsLeft !== null && secondsLeft > 0;
}

function authCredentialsChanged(left: AuthInfo, right: AuthInfo): boolean {
  return (
    left.accessToken !== right.accessToken ||
    left.refreshToken !== right.refreshToken ||
    left.expiresMs !== right.expiresMs ||
    left.lastRefresh !== right.lastRefresh
  );
}

function skipRefreshAfterReload(originalAuth: AuthInfo, currentAuth: AuthInfo, options: AuthOptions, reason: string): string | null {
  const changed = authCredentialsChanged(originalAuth, currentAuth);
  const fresh = !staleRefreshReason(currentAuth, options);

  if (changed && fresh) {
    return "auth changed";
  }

  if (!["forced refresh", "refresh-only", "401 from Codex backend"].includes(reason) && fresh) {
    return "already fresh";
  }

  return null;
}

export async function refreshAuth(options: AuthOptions, auth: AuthInfo, reason: string): Promise<RefreshResult> {
  if (options.refresh === false) {
    throw new Error(`Codex OAuth refresh is disabled, but refresh is required: ${reason}`);
  }
  if (!auth.refreshToken) {
    throw new Error(`No refresh token found in ${auth.authPath}`);
  }

  try {
    return await withFileLock(auth.authPath, AUTH_STORE_LOCK_OPTIONS, async () => {
      const currentAuth = await readAuthWithOptions(auth.authPath);
      const skipped = skipRefreshAfterReload(auth, currentAuth, options, reason);
      if (skipped) {
        return { auth: currentAuth, refreshed: false, skipped };
      }

      const response = await postRefreshRequest(options, currentAuth.refreshToken!);
      if (!response.ok) {
        const body = await response.text();
        const reloadedAuth = await readAuthWithOptions(auth.authPath).catch(() => null);
        if (reloadedAuth && authCredentialsChanged(currentAuth, reloadedAuth) && !staleRefreshReason(reloadedAuth, options)) {
          return { auth: reloadedAuth, refreshed: false, skipped: "auth changed" };
        }
        if (isRefreshTokenReusedResponse(response.status, body)) {
          const fallbackAuth = reloadedAuth ?? currentAuth;
          if (canUseExistingAccessAfterRefreshReuse(fallbackAuth, reason)) {
            return {
              auth: fallbackAuth,
              refreshed: false,
              skipped: "refresh_token_reused; access token still valid"
            };
          }
        }
        throw new Error(refreshFailureMessage(response.status, body));
      }

      const parsed = await response.json();
      if (!isRecord(parsed)) {
        throw new Error("Refresh response was not a JSON object.");
      }

      const nextAuthJson = mergeRefreshResponseForAuth(currentAuth, parsed);
      await writeAuthJsonAtomic(auth.authPath, nextAuthJson);
      const nextAuth = await readAuthWithOptions(auth.authPath);
      return { auth: nextAuth, refreshed: true, skipped: null };
    });
  } catch (error) {
    const errno = error as NodeJS.ErrnoException & { lockPath?: string };
    if (errno.code === FILE_LOCK_TIMEOUT_ERROR_CODE) {
      throw new Error(`Timed out waiting for Codex OAuth auth-store lock: ${errno.lockPath}`);
    }
    throw error;
  }
}

function attachAuthToError(error: unknown, auth: AuthInfo): unknown {
  if (error && typeof error === "object") {
    try {
      Object.defineProperty(error, "auth", { value: auth, configurable: true });
    } catch {
      (error as { auth?: AuthInfo }).auth = auth;
    }
  }
  return error;
}

function shouldTryNextAuthPath(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("refresh token was already used") ||
    message.includes("refresh token expired") ||
    message.includes("refresh token was revoked") ||
    message.includes("refresh token was rejected") ||
    message.includes("refresh request failed") ||
    message.includes("no accountid found")
  );
}

async function prepareAuthAtPath(options: AuthOptions, authPath: string): Promise<PreparedAuth> {
  let auth = await readAuthWithOptions(authPath);

  if (auth.authMode && auth.authMode !== "chatgpt") {
    console.warn(`auth_mode is ${auth.authMode}, expected chatgpt.`);
  }

  let refresh: RefreshResult | null = null;
  const reason = options.forceRefresh ? "forced refresh" : staleRefreshReason(auth, options);
  if (reason) {
    try {
      refresh = await refreshAuth({ ...options, authPath }, auth, reason);
      auth = refresh.auth;
    } catch (error) {
      throw attachAuthToError(error, auth);
    }
  }

  return { auth, refresh };
}

export async function prepareAuth(options: AuthOptions = {}): Promise<PreparedAuth> {
  const explicitPath = options.authPath?.trim() ? resolvePathFromCwd(options.authPath.trim()) : null;
  const authPathExplicit = Boolean(explicitPath);
  const normalizedOptions = {
    ...options,
    authPath: explicitPath,
    authPathExplicit,
    refresh: options.refresh ?? process.env.CODEX_VISION_NO_REFRESH !== "1",
    refreshSkewSeconds: options.refreshSkewSeconds ?? DEFAULT_REFRESH_SKEW_SECONDS,
    refreshUrl: options.refreshUrl ?? process.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE ?? DEFAULT_REFRESH_URL
  } satisfies AuthOptions;

  if (authPathExplicit && !existingFileSync(explicitPath)) {
    throw new Error(`Auth JSON not found: ${explicitPath}`);
  }

  const candidates = uniq([explicitPath, ...authPathCandidates()]).filter(existingFileSync);
  if (candidates.length === 0) {
    throw new Error(`No auth JSON found. Tried:\n${authPathCandidates().map((candidate) => `  - ${candidate}`).join("\n")}`);
  }

  let firstError: unknown = null;
  let firstAuth: AuthInfo | null = null;

  for (const authPath of candidates) {
    try {
      return await prepareAuthAtPath({ ...normalizedOptions, authPath }, authPath);
    } catch (error) {
      firstError ??= error;
      firstAuth ??= (error as { auth?: AuthInfo }).auth ?? null;
      if (authPathExplicit || !shouldTryNextAuthPath(error)) {
        throw error;
      }
      if (firstAuth) {
        console.warn(`Auth path failed; trying next candidate: ${authPath}: ${errorMessage(error)}`);
      }
    }
  }

  throw firstError ?? new Error("No usable auth JSON found.");
}

export function authSummary(auth: AuthInfo): Record<string, unknown> {
  return {
    auth_path: auth.authPath,
    auth_format: auth.authFormat,
    profile_id: auth.profileId,
    provider: auth.provider,
    account_id: auth.accountId,
    email: auth.email,
    expires_at: auth.expiresMs ? new Date(auth.expiresMs).toISOString() : null,
    seconds_left: tokenSecondsLeft(auth),
    refresh_token_present: Boolean(auth.refreshToken)
  };
}

export function authRefreshReason(auth: AuthInfo, options: AuthOptions = {}): string | null {
  return staleRefreshReason(auth, {
    refreshSkewSeconds: options.refreshSkewSeconds ?? DEFAULT_REFRESH_SKEW_SECONDS
  });
}

export function buildAuthHeaders(auth: AuthInfo): Record<string, string> {
  return {
    authorization: `Bearer ${auth.accessToken}`,
    "chatgpt-account-id": auth.accountId
  };
}

export function authIdentityHash(auth: AuthInfo): string {
  const hash = createHash("sha256");
  hash.update(auth.provider);
  hash.update("\0");
  hash.update(auth.profileId ?? "");
  hash.update("\0");
  hash.update(auth.accountId);
  return hash.digest("hex");
}

process.once("exit", () => {
  for (const [normalizedFile, held] of HELD_LOCKS) {
    void held.handle.close().catch(() => undefined);
    try {
      fsSync.rmSync(held.lockPath, { force: true });
    } catch {
      // Best-effort process-exit cleanup.
    }
    HELD_LOCKS.delete(normalizedFile);
  }
});
