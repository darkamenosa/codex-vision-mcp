export class CodexVisionError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly cause?: unknown
  ) {
    super(message);
    this.name = "CodexVisionError";
  }
}

export class UsageError extends CodexVisionError {
  constructor(message: string, cause?: unknown) {
    super(message, "USAGE_ERROR", cause);
    this.name = "UsageError";
  }
}

export class ApiError extends CodexVisionError {
  constructor(
    message: string,
    readonly statusCode?: number,
    cause?: unknown
  ) {
    super(message, "API_ERROR", cause);
    this.name = "ApiError";
  }
}

export class ValidationError extends CodexVisionError {
  constructor(message: string, cause?: unknown) {
    super(message, "VALIDATION_ERROR", cause);
    this.name = "ValidationError";
  }
}

export class FileNotFoundError extends CodexVisionError {
  constructor(filePath: string) {
    super(`File not found: ${filePath}`, "FILE_NOT_FOUND");
    this.name = "FileNotFoundError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
