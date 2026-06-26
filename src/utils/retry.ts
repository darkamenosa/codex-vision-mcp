export function withRetry<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  maxRetries = 2,
  delayMs = 1000,
  shouldRetry: (error: unknown) => boolean = () => true
): (...args: TArgs) => Promise<TResult> {
  return async (...args: TArgs): Promise<TResult> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await fn(...args);
      } catch (error) {
        lastError = error;
        if (attempt >= maxRetries || !shouldRetry(error)) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** attempt));
      }
    }
    throw lastError;
  };
}
