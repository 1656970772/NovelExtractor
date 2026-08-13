export interface EmbeddingModelIdentity {
  providerKind: string;
  providerId: string;
  model: string;
  dimensions: number;
  normalized: boolean;
}

export interface EmbeddingRequestOptions {
  signal?: AbortSignal;
}

export interface EmbeddingResult {
  identity: EmbeddingModelIdentity;
  vectors: number[][];
  requestCount: number;
}

export interface EmbeddingClient {
  readonly identity: EmbeddingModelIdentity;
  embed(texts: readonly string[], options?: EmbeddingRequestOptions): Promise<EmbeddingResult>;
}

export type EmbeddingClientErrorKind =
  | "invalid_request"
  | "credential"
  | "authentication"
  | "rate_limit"
  | "server"
  | "http"
  | "network"
  | "timeout"
  | "aborted"
  | "response_body"
  | "response_validation";

export interface EmbeddingClientErrorOptions {
  status?: number;
  retryable?: boolean;
}

export class EmbeddingClientError extends Error {
  public readonly status?: number;
  public readonly retryable: boolean;

  constructor(
    message: string,
    public readonly kind: EmbeddingClientErrorKind,
    options: EmbeddingClientErrorOptions = {}
  ) {
    super(message);
    this.name = "EmbeddingClientError";
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}
