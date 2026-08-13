import {
  EmbeddingClientError,
  type EmbeddingClient,
  type EmbeddingClientErrorKind,
  type EmbeddingModelIdentity,
  type EmbeddingRequestOptions,
  type EmbeddingResult
} from "./embeddingTypes";
import { redactSecrets } from "./redaction";

export interface OpenAiCompatibleEmbeddingClientConfig {
  providerId: string;
  baseUrl: string;
  model: string;
  dimensions: number;
  normalized: boolean;
  /** Some OpenAI-compatible providers reject the optional dimensions field. */
  sendDimensions: boolean;
  batchSize: number;
  timeoutMs: number;
}

export interface EmbeddingCredentialProvider {
  resolveApiKey(): Promise<string | null>;
}

export interface OpenAiCompatibleEmbeddingClientOptions {
  fetch?: typeof fetch;
}

interface RequestControl {
  signal: AbortSignal;
  didTimeout(): boolean;
  cleanup(): void;
}

interface OpenAiEmbeddingItem {
  index: number;
  embedding: number[];
}

function assertNonEmpty(value: string, label: string): void {
  if (!value.trim()) {
    throw new EmbeddingClientError(`${label} must be non-empty.`, "invalid_request");
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new EmbeddingClientError(`${label} must be a positive integer.`, "invalid_request");
  }
}

function assertBoolean(value: boolean, label: string): void {
  if (typeof value !== "boolean") {
    throw new EmbeddingClientError(`${label} must be a boolean.`, "invalid_request");
  }
}

function safeErrorText(error: unknown, apiKey?: string): string {
  const options = apiKey ? { knownSecrets: [apiKey] } : undefined;

  if (error instanceof Error) {
    return redactSecrets(error.message, options);
  }
  if (typeof error === "string") {
    return redactSecrets(error, options);
  }

  return JSON.stringify(redactSecrets(error, options));
}

function createRequestControl(callerSignal: AbortSignal | undefined, timeoutMs: number): RequestControl {
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = (): void => controller.abort();
  callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  if (callerSignal?.aborted) {
    controller.abort();
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", abortFromCaller);
    }
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validateResponseVectors(
  responseBody: unknown,
  expectedCount: number,
  expectedDimensions: number
): number[][] {
  const response = asRecord(responseBody);
  if (!response || !Array.isArray(response.data)) {
    throw new EmbeddingClientError(
      "Embedding response data must be an array.",
      "response_validation"
    );
  }
  if (response.data.length !== expectedCount) {
    throw new EmbeddingClientError(
      `Embedding response count ${response.data.length} does not match request count ${expectedCount}.`,
      "response_validation"
    );
  }

  const ordered = new Array<number[]>(expectedCount);
  for (const rawItem of response.data) {
    const item = asRecord(rawItem);
    if (!item || !Number.isInteger(item.index)) {
      throw new EmbeddingClientError(
        "Embedding response item index must be an integer.",
        "response_validation"
      );
    }
    const index = item.index as number;
    if (index < 0 || index >= expectedCount || ordered[index] !== undefined) {
      throw new EmbeddingClientError(
        "Embedding response item indexes must be unique and within the request batch.",
        "response_validation"
      );
    }
    if (!Array.isArray(item.embedding) || item.embedding.length !== expectedDimensions) {
      throw new EmbeddingClientError(
        `Embedding vector dimension must be ${expectedDimensions}.`,
        "response_validation"
      );
    }
    if (!item.embedding.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new EmbeddingClientError(
        "Embedding vector values must be finite numbers.",
        "response_validation"
      );
    }
    ordered[index] = [...item.embedding] as number[];
  }

  return ordered;
}

function classifyHttpError(status: number): {
  kind: EmbeddingClientErrorKind;
  retryable: boolean;
} {
  if (status === 401 || status === 403) {
    return { kind: "authentication", retryable: false };
  }
  if (status === 429) {
    return { kind: "rate_limit", retryable: true };
  }
  if (status >= 500) {
    return { kind: "server", retryable: true };
  }

  return { kind: "http", retryable: false };
}

function createCancelledError(control: RequestControl, callerSignal?: AbortSignal): EmbeddingClientError {
  if (control.didTimeout()) {
    return new EmbeddingClientError("Embedding request timed out.", "timeout", {
      retryable: true
    });
  }
  if (callerSignal?.aborted || control.signal.aborted) {
    return new EmbeddingClientError("Embedding request was aborted.", "aborted");
  }

  return new EmbeddingClientError("Embedding request failed.", "network", { retryable: true });
}

async function awaitWithCancellation<T>(
  operation: Promise<T>,
  control: RequestControl,
  callerSignal?: AbortSignal
): Promise<T> {
  if (control.signal.aborted || callerSignal?.aborted) {
    throw createCancelledError(control, callerSignal);
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createCancelledError(control, callerSignal));
    control.signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => {
      control.signal.removeEventListener("abort", onAbort);
    });
  });
}

async function readResponseText(
  response: Response,
  apiKey: string,
  control: RequestControl,
  callerSignal?: AbortSignal
): Promise<string> {
  try {
    return await awaitWithCancellation(response.text(), control, callerSignal);
  } catch (error) {
    if (control.signal.aborted || callerSignal?.aborted) {
      throw createCancelledError(control, callerSignal);
    }
    throw new EmbeddingClientError(
      `Failed to read embedding response body: ${safeErrorText(error, apiKey)}`,
      "response_body",
      { status: response.status, retryable: response.status >= 500 }
    );
  }
}

function parseSuccessfulResponse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new EmbeddingClientError(
      "Embedding response body must be valid JSON.",
      "response_body"
    );
  }
}

export class OpenAiCompatibleEmbeddingClient implements EmbeddingClient {
  public readonly identity: EmbeddingModelIdentity;
  private readonly config: OpenAiCompatibleEmbeddingClientConfig;

  constructor(
    config: OpenAiCompatibleEmbeddingClientConfig,
    private readonly credentials: EmbeddingCredentialProvider,
    private readonly options: OpenAiCompatibleEmbeddingClientOptions = {}
  ) {
    assertNonEmpty(config.providerId, "Embedding provider id");
    assertNonEmpty(config.baseUrl, "Embedding base URL");
    assertNonEmpty(config.model, "Embedding model");
    assertPositiveInteger(config.dimensions, "Embedding dimensions");
    assertBoolean(config.normalized, "Embedding normalization flag");
    assertBoolean(config.sendDimensions, "Embedding dimensions request flag");
    assertPositiveInteger(config.batchSize, "Embedding batch size");
    assertPositiveInteger(config.timeoutMs, "Embedding timeout milliseconds");

    this.config = { ...config };
    this.identity = Object.freeze({
      providerKind: "openai-compatible",
      providerId: config.providerId,
      model: config.model,
      dimensions: config.dimensions,
      normalized: config.normalized
    });
  }

  async embed(
    texts: readonly string[],
    options: EmbeddingRequestOptions = {}
  ): Promise<EmbeddingResult> {
    if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string")) {
      throw new EmbeddingClientError(
        "Embedding input must be an array of strings.",
        "invalid_request"
      );
    }
    this.throwIfAborted(options.signal);
    if (texts.length === 0) {
      return { identity: this.identity, vectors: [], requestCount: 0 };
    }

    const apiKey = await this.resolveApiKey();
    this.throwIfAborted(options.signal);
    const vectors: number[][] = [];
    let requestCount = 0;

    for (let start = 0; start < texts.length; start += this.config.batchSize) {
      this.throwIfAborted(options.signal);
      const batch = texts.slice(start, start + this.config.batchSize);
      vectors.push(...(await this.embedBatch(batch, apiKey, options.signal)));
      requestCount += 1;
    }

    return { identity: this.identity, vectors, requestCount };
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new EmbeddingClientError("Embedding request was aborted.", "aborted");
    }
  }

  private async resolveApiKey(): Promise<string> {
    let apiKey: string | null;
    try {
      apiKey = await this.credentials.resolveApiKey();
    } catch {
      throw new EmbeddingClientError(
        "Failed to resolve embedding API credentials.",
        "credential"
      );
    }
    if (!apiKey) {
      throw new EmbeddingClientError("Embedding API credentials are unavailable.", "credential");
    }

    return apiKey;
  }

  private async embedBatch(
    input: readonly string[],
    apiKey: string,
    callerSignal?: AbortSignal
  ): Promise<number[][]> {
    const fetcher = this.options.fetch ?? globalThis.fetch;
    if (!fetcher) {
      throw new EmbeddingClientError("fetch is not available.", "invalid_request");
    }
    const control = createRequestControl(callerSignal, this.config.timeoutMs);
    const url = `${this.config.baseUrl.trim().replace(/\/+$/, "")}/embeddings`;

    try {
      let response: Response;
      try {
        response = await awaitWithCancellation(
          fetcher(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              model: this.config.model,
              input,
              ...(this.config.sendDimensions ? { dimensions: this.config.dimensions } : {})
            }),
            signal: control.signal
          }),
          control,
          callerSignal
        );
      } catch (error) {
        if (control.signal.aborted || callerSignal?.aborted) {
          throw createCancelledError(control, callerSignal);
        }
        throw new EmbeddingClientError(
          `Embedding network request failed: ${safeErrorText(error, apiKey)}`,
          "network",
          { retryable: true }
        );
      }

      if (control.signal.aborted || callerSignal?.aborted) {
        throw createCancelledError(control, callerSignal);
      }
      const responseText = await readResponseText(response, apiKey, control, callerSignal);
      if (!response.ok) {
        let responseBody: unknown = responseText;
        try {
          responseBody = JSON.parse(responseText) as unknown;
        } catch {
          // Plain-text error bodies are valid for non-success responses.
        }
        const safeBody = redactSecrets(responseBody, { knownSecrets: [apiKey] });
        const safeStatusText = redactSecrets(response.statusText, { knownSecrets: [apiKey] });
        const bodyText = typeof safeBody === "string" ? safeBody : JSON.stringify(safeBody);
        const classification = classifyHttpError(response.status);
        throw new EmbeddingClientError(
          `Embedding request failed with HTTP ${response.status} ${safeStatusText}: ${bodyText}`,
          classification.kind,
          { status: response.status, retryable: classification.retryable }
        );
      }

      const responseBody = parseSuccessfulResponse(responseText);
      return validateResponseVectors(responseBody, input.length, this.config.dimensions);
    } finally {
      control.cleanup();
    }
  }
}
