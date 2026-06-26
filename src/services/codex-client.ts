import { randomUUID } from "node:crypto";
import {
  DEFAULT_BASE_URL,
  DEFAULT_RESPONSES_MODEL,
  DEFAULT_TIMEOUT_MS
} from "../constants.js";
import type { AuthInfo, AuthOptions, InputImage, VisionCompletionResult } from "../types.js";
import { authRefreshReason, buildAuthHeaders, prepareAuth, refreshAuth } from "./auth.js";
import { codexUserAgent } from "../utils/codex-metadata.js";
import { ApiError, errorMessage } from "../utils/errors.js";

interface CodexClientOptions {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  auth?: AuthOptions;
}

interface RequestContext {
  requestId: string;
  sessionId: string;
  endpoint: string;
  body: Record<string, unknown>;
}

function envNumber(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function defaultBaseUrl(): string {
  return process.env.CODEX_VISION_BASE_URL?.trim() || DEFAULT_BASE_URL;
}

function defaultModel(): string {
  return process.env.CODEX_VISION_MODEL?.trim() || DEFAULT_RESPONSES_MODEL;
}

function defaultTimeoutMs(): number {
  return envNumber("CODEX_VISION_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
}

function localImageOpenTagText(index: number): string {
  return `<image name=[Image #${index + 1}]>`;
}

function buildInputContent(images: InputImage[], prompt: string): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];
  images.forEach((image, index) => {
    content.push({ type: "input_text", text: localImageOpenTagText(index) });
    content.push({
      type: "input_image",
      image_url: image.imageUrl,
      detail: image.detail
    });
    content.push({ type: "input_text", text: "</image>" });
  });
  content.push({ type: "input_text", text: prompt });
  return content;
}

function compactJson(value: unknown, maxLength = 2400): string {
  let rendered: string;
  try {
    rendered = JSON.stringify(value);
  } catch {
    rendered = String(value);
  }
  return rendered.length > maxLength ? `${rendered.slice(0, maxLength)}...` : rendered;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectOutputText(value: unknown, texts: string[] = []): string[] {
  if (!value) {
    return texts;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectOutputText(item, texts);
    }
    return texts;
  }

  if (!isRecord(value)) {
    return texts;
  }

  if (value.type === "output_text" && typeof value.text === "string") {
    texts.push(value.text);
    return texts;
  }

  if (value.type === "message" && Array.isArray(value.content)) {
    collectOutputText(value.content, texts);
    return texts;
  }

  for (const child of Object.values(value)) {
    collectOutputText(child, texts);
  }

  return texts;
}

function extractResponseText(payload: unknown): string {
  if (isRecord(payload) && typeof payload.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text;
  }

  const texts = collectOutputText(isRecord(payload) ? payload.output : payload);
  const joined = texts.join("\n").trim();
  if (joined) {
    return joined;
  }

  const error = isRecord(payload) ? payload.error ?? payload.response : null;
  throw new ApiError(`Codex response did not contain output text. Payload: ${compactJson(error ?? payload)}`);
}

function responseId(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  if (typeof payload.id === "string") {
    return payload.id;
  }
  const response = payload.response;
  return isRecord(response) && typeof response.id === "string" ? response.id : null;
}

interface SseEvent {
  type: string;
  data: string;
}

interface StreamingTextResult {
  text: string;
  responseId: string | null;
}

function parseSseEvent(block: string): SseEvent {
  const event: SseEvent = { type: "message", data: "" };
  const data: string[] = [];

  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) {
      continue;
    }

    const separator = rawLine.indexOf(":");
    const field = separator === -1 ? rawLine : rawLine.slice(0, separator);
    let value = separator === -1 ? "" : rawLine.slice(separator + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "event") {
      event.type = value;
    } else if (field === "data") {
      data.push(value);
    }
  }

  event.data = data.join("\n");
  return event;
}

function eventTypeFromPayload(payload: unknown, fallback: string): string {
  if (!isRecord(payload)) {
    return fallback;
  }
  return (
    (typeof payload.type === "string" && payload.type) ||
    (typeof payload.event === "string" && payload.event) ||
    (isRecord(payload.item) && typeof payload.item.type === "string" && payload.item.type) ||
    fallback
  );
}

function backendErrorMessage(payload: unknown, payloadType: string): string | null {
  if (!isRecord(payload)) {
    return null;
  }

  const error =
    payloadType === "error"
      ? payload.error ?? payload
      : payload.error ?? (isRecord(payload.response) ? payload.response.error : null);
  if (!error) {
    return null;
  }

  if (typeof error === "string") {
    return error;
  }
  if (isRecord(error)) {
    return (
      (typeof error.message === "string" && error.message) ||
      (typeof error.code === "string" && error.code) ||
      compactJson(error)
    );
  }
  return String(error);
}

async function parseStreamingTextResponse(response: Response): Promise<StreamingTextResult> {
  if (!response.body) {
    throw new ApiError("Codex streaming response had no body.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;
  let currentResponseId: string | null = null;
  let deltaText = "";
  let outputTextDone = "";
  const finalItemTexts: string[] = [];
  const backendErrors: string[] = [];

  const handleBlock = (block: string): void => {
    const sse = parseSseEvent(block);
    if (!sse.data || sse.data === "[DONE]") {
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(sse.data);
    } catch {
      return;
    }

    currentResponseId ??= responseId(payload);
    const payloadType = eventTypeFromPayload(payload, sse.type);
    const backendError = backendErrorMessage(payload, payloadType);
    if (backendError) {
      backendErrors.push(backendError);
    }

    if (payloadType === "response.completed") {
      completed = true;
      currentResponseId ??= responseId(payload);
      return;
    }

    if (payloadType === "response.output_text.delta" && isRecord(payload) && typeof payload.delta === "string") {
      deltaText += payload.delta;
      return;
    }

    if (payloadType === "response.output_text.done" && isRecord(payload) && typeof payload.text === "string") {
      outputTextDone = payload.text;
      return;
    }

    if (payloadType === "response.output_item.done" && isRecord(payload)) {
      const text = collectOutputText(payload.item ?? payload).join("\n").trim();
      if (text) {
        finalItemTexts.push(text);
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });

    while (true) {
      const match = buffer.match(/\r?\n\r?\n/);
      if (!match) {
        break;
      }
      const matchIndex = match.index ?? -1;
      if (matchIndex < 0) {
        break;
      }
      const block = buffer.slice(0, matchIndex);
      buffer = buffer.slice(matchIndex + match[0].length);
      handleBlock(block);
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    handleBlock(buffer.trim());
  }

  if (!completed) {
    const text = finalItemTexts.join("\n").trim() || outputTextDone.trim() || deltaText.trim();
    const suffix = backendErrors.length ? ` Backend errors: ${backendErrors.join("; ")}` : "";
    throw new ApiError(
      `Codex stream closed before response.completed.${text ? ` Partial text: ${text}` : ""}${suffix}`
    );
  }

  const finalText = finalItemTexts.join("\n").trim() || outputTextDone.trim() || deltaText.trim();
  if (!finalText) {
    const suffix = backendErrors.length ? ` Backend errors: ${backendErrors.join("; ")}` : "";
    throw new ApiError(`Codex response completed without output text.${suffix}`);
  }

  return {
    text: finalText,
    responseId: currentResponseId
  };
}

function summarizeHttpBody(text: string): string {
  const parsed = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  })();

  if (isRecord(parsed)) {
    const error = isRecord(parsed.error) ? parsed.error : parsed;
    const message =
      (typeof error.message === "string" && error.message) ||
      (typeof error.error_description === "string" && error.error_description) ||
      (typeof error.code === "string" && error.code) ||
      compactJson(parsed);
    return message;
  }

  return text.length > 4000 ? `${text.slice(0, 4000)}...` : text;
}

export class CodexClient {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly authOptions: AuthOptions;
  private cachedAuth: AuthInfo | null = null;

  constructor(options: CodexClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? defaultBaseUrl()).replace(/\/+$/, "");
    this.model = options.model ?? defaultModel();
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs();
    this.authOptions = options.auth ?? {};
  }

  private buildContext(systemPrompt: string, userPrompt: string, images: InputImage[]): RequestContext {
    const requestId = randomUUID();
    const sessionId = randomUUID();
    const endpoint = `${this.baseUrl}/responses`;
    const body: Record<string, unknown> = {
      model: this.model,
      instructions: systemPrompt,
      input: [
        {
          type: "message",
          role: "user",
          content: buildInputContent(images, userPrompt)
        }
      ],
      stream: true,
      store: false,
      prompt_cache_key: requestId,
      reasoning: null,
      parallel_tool_calls: false
    };

    return { requestId, sessionId, endpoint, body };
  }

  private async postResponses(
    context: RequestContext,
    accessHeaders: Record<string, string>,
    signal: AbortSignal
  ): Promise<Response> {
    return fetch(context.endpoint, {
      method: "POST",
      headers: {
        accept: "text/event-stream, application/json",
        "content-type": "application/json",
        originator: "codex_cli_rs",
        "session-id": context.sessionId,
        "thread-id": context.requestId,
        "user-agent": codexUserAgent(),
        "x-client-request-id": context.requestId,
        ...accessHeaders
      },
      body: JSON.stringify(context.body),
      signal
    });
  }

  private async getAuth(): Promise<AuthInfo> {
    if (this.cachedAuth && !authRefreshReason(this.cachedAuth, this.authOptions)) {
      return this.cachedAuth;
    }
    const prepared = await prepareAuth(this.authOptions);
    this.cachedAuth = prepared.auth;
    return prepared.auth;
  }

  async completeVision(systemPrompt: string, userPrompt: string, images: InputImage[]): Promise<VisionCompletionResult> {
    const context = this.buildContext(systemPrompt, userPrompt, images);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      let auth = await this.getAuth();
      let response = await this.postResponses(context, buildAuthHeaders(auth), controller.signal);

      if (response.status === 401 && this.authOptions.refresh !== false) {
        const refreshed = await refreshAuth(this.authOptions, auth, "401 from Codex backend");
        auth = refreshed.auth;
        this.cachedAuth = auth;
        response = await this.postResponses(context, buildAuthHeaders(auth), controller.signal);
      }

      if (!response.ok) {
        const text = await response.text();
        throw new ApiError(
          `Codex Responses request failed: HTTP ${response.status} ${response.statusText}: ${summarizeHttpBody(text)}`,
          response.status
        );
      }

      const parsed = await parseStreamingTextResponse(response);
      return {
        text: parsed.text,
        requestId: context.requestId,
        sessionId: context.sessionId,
        endpoint: context.endpoint,
        model: this.model,
        imageCount: images.length,
        responseId: parsed.responseId
      };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ApiError(`Codex Responses request timed out after ${this.timeoutMs}ms.`);
      }
      if (error instanceof ApiError) {
        throw error;
      }
      throw new ApiError(`Codex Responses request failed: ${errorMessage(error)}`, undefined, error);
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const codexClient = new CodexClient();
