import { describe, expect, it, vi } from "vitest";
import {
  EmbeddingClientError,
  type EmbeddingClient,
  type EmbeddingModelIdentity
} from "./embeddingTypes";
import {
  OpenAiCompatibleEmbeddingClient,
  type OpenAiCompatibleEmbeddingClientConfig
} from "./openAiCompatibleEmbeddingClient";

const API_KEY = "plain-embedding-secret-12345";

function createConfig(
  overrides: Partial<OpenAiCompatibleEmbeddingClientConfig> = {}
): OpenAiCompatibleEmbeddingClientConfig {
  return {
    providerId: "embedding-provider",
    baseUrl: "https://embedding.example.test/v1/",
    model: "embedding-model",
    dimensions: 2,
    normalized: true,
    sendDimensions: true,
    batchSize: 2,
    timeoutMs: 1_000,
    ...overrides
  };
}

function createClient(
  fetcher: typeof fetch,
  configOverrides: Partial<OpenAiCompatibleEmbeddingClientConfig> = {}
): OpenAiCompatibleEmbeddingClient {
  return new OpenAiCompatibleEmbeddingClient(
    createConfig(configOverrides),
    { resolveApiKey: async () => API_KEY },
    { fetch: fetcher }
  );
}

async function captureError(action: () => Promise<unknown>): Promise<EmbeddingClientError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(EmbeddingClientError);
    return error as EmbeddingClientError;
  }

  throw new Error("Expected embedding action to fail.");
}

describe("OpenAiCompatibleEmbeddingClient", () => {
  it("implements the provider-neutral contract and exposes a secret-free model identity", () => {
    const client: EmbeddingClient = createClient(vi.fn() as unknown as typeof fetch);
    const identity: EmbeddingModelIdentity = client.identity;

    expect(identity).toEqual({
      providerKind: "openai-compatible",
      providerId: "embedding-provider",
      model: "embedding-model",
      dimensions: 2,
      normalized: true
    });
    expect(JSON.stringify(identity)).not.toContain(API_KEY);
  });

  it("posts ordered batches to /embeddings and restores response order by index", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const requestHeaders: Array<Record<string, string>> = [];
    let vectorOffset = 0;
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://embedding.example.test/v1/embeddings");
      requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      requestHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
      expect(init?.signal).toBeInstanceOf(AbortSignal);

      const input = requestBodies.at(-1)?.input as string[];
      const data = input
        .map((_text, index) => ({
          index,
          embedding: [vectorOffset + index, vectorOffset + index + 0.5]
        }))
        .reverse();
      vectorOffset += input.length;
      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await createClient(fetcher).embed(["a", "b", "c", "d", "e"]);

    expect(requestBodies).toEqual([
      { model: "embedding-model", input: ["a", "b"], dimensions: 2 },
      { model: "embedding-model", input: ["c", "d"], dimensions: 2 },
      { model: "embedding-model", input: ["e"], dimensions: 2 }
    ]);
    expect(requestHeaders).toEqual([
      expect.objectContaining({ authorization: `Bearer ${API_KEY}` }),
      expect.objectContaining({ authorization: `Bearer ${API_KEY}` }),
      expect.objectContaining({ authorization: `Bearer ${API_KEY}` })
    ]);
    expect(result).toEqual({
      identity: createClient(vi.fn() as unknown as typeof fetch).identity,
      vectors: [
        [0, 0.5],
        [1, 1.5],
        [2, 2.5],
        [3, 3.5],
        [4, 4.5]
      ],
      requestCount: 3
    });
  });

  it("can omit the optional dimensions request field for compatible providers", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "embedding-model",
        input: ["a"]
      });
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), {
        status: 200
      });
    }) as unknown as typeof fetch;

    await expect(createClient(fetcher, { sendDimensions: false }).embed(["a"])).resolves.toMatchObject({
      vectors: [[1, 0]]
    });
  });

  it("returns an empty result without resolving credentials or calling fetch", async () => {
    const fetcher = vi.fn();
    const resolveApiKey = vi.fn(async () => API_KEY);
    const client = new OpenAiCompatibleEmbeddingClient(
      createConfig(),
      { resolveApiKey },
      { fetch: fetcher as unknown as typeof fetch }
    );

    await expect(client.embed([])).resolves.toEqual({
      identity: client.identity,
      vectors: [],
      requestCount: 0
    });
    expect(resolveApiKey).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects an already-aborted request before credentials or network access", async () => {
    const fetcher = vi.fn();
    const resolveApiKey = vi.fn(async () => API_KEY);
    const controller = new AbortController();
    controller.abort();
    const client = new OpenAiCompatibleEmbeddingClient(
      createConfig(),
      { resolveApiKey },
      { fetch: fetcher as unknown as typeof fetch }
    );

    const error = await captureError(() => client.embed(["a"], { signal: controller.signal }));

    expect(error.kind).toBe("aborted");
    expect(resolveApiKey).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("propagates caller cancellation to an in-flight fetch", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "AbortError"));
        });
        controller.abort();
      });
    }) as unknown as typeof fetch;

    const error = await captureError(() =>
      createClient(fetcher).embed(["a"], { signal: controller.signal })
    );

    expect(error.kind).toBe("aborted");
    expect(error.retryable).toBe(false);
  });

  it("aborts a request when its per-batch timeout expires", async () => {
    const fetcher = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "AbortError"));
        });
      });
    }) as unknown as typeof fetch;

    const error = await captureError(() =>
      createClient(fetcher, { timeoutMs: 5 }).embed(["a"])
    );

    expect(error.kind).toBe("timeout");
    expect(error.retryable).toBe(true);
    expect(error.message).not.toContain(API_KEY);
  });

  it("enforces timeout even when injected fetch or response body readers ignore AbortSignal", async () => {
    const stalledFetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const fetchError = await captureError(() =>
      createClient(stalledFetch, { timeoutMs: 5 }).embed(["a"])
    );
    expect(fetchError.kind).toBe("timeout");

    const stalledBody = vi.fn(async () => {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: () => new Promise<string>(() => {})
      } as Response;
    }) as unknown as typeof fetch;
    const bodyError = await captureError(() =>
      createClient(stalledBody, { timeoutMs: 5 }).embed(["a"])
    );
    expect(bodyError.kind).toBe("timeout");
  });

  it.each([
    { status: 401, expectedKind: "authentication", retryable: false },
    { status: 429, expectedKind: "rate_limit", retryable: true },
    { status: 503, expectedKind: "server", retryable: true }
  ] as const)(
    "classifies HTTP $status responses and redacts their body",
    async ({ status, expectedKind, retryable }) => {
      const fetcher = vi.fn(async () => {
        return new Response(
          JSON.stringify({ error: { message: `rejected Authorization Bearer ${API_KEY}` } }),
          { status, statusText: `failed with ${API_KEY}` }
        );
      }) as unknown as typeof fetch;

      const error = await captureError(() => createClient(fetcher).embed(["a"]));

      expect(error).toMatchObject({ kind: expectedKind, status, retryable });
      expect(error.message).not.toContain(API_KEY);
      expect(JSON.stringify(error)).not.toContain(API_KEY);
    }
  );

  it("redacts secrets from network and credential failures", async () => {
    const networkClient = createClient(
      vi.fn(async () => {
        throw new Error(`socket failed for Authorization Bearer ${API_KEY}`);
      }) as unknown as typeof fetch
    );
    const networkError = await captureError(() => networkClient.embed(["a"]));

    expect(networkError.kind).toBe("network");
    expect(networkError.message).not.toContain(API_KEY);

    const credentialClient = new OpenAiCompatibleEmbeddingClient(
      createConfig(),
      {
        resolveApiKey: async () => {
          throw new Error(`credential store leaked ${API_KEY}`);
        }
      },
      { fetch: vi.fn() as unknown as typeof fetch }
    );
    const credentialError = await captureError(() => credentialClient.embed(["a"]));

    expect(credentialError.kind).toBe("credential");
    expect(credentialError.message).not.toContain(API_KEY);
    expect(JSON.stringify(credentialError)).not.toContain(API_KEY);
  });

  it("rejects malformed JSON responses", async () => {
    const fetcher = vi.fn(async () => new Response("not-json", { status: 200 })) as unknown as typeof fetch;

    const error = await captureError(() => createClient(fetcher).embed(["a"]));

    expect(error.kind).toBe("response_body");
  });

  it.each([
    {
      name: "partial response",
      body: { data: [{ index: 0, embedding: [1, 2] }] },
      input: ["a", "b"]
    },
    {
      name: "wrong dimension",
      body: { data: [{ index: 0, embedding: [1, 2, 3] }] },
      input: ["a"]
    },
    {
      name: "non-finite vector value",
      body: { data: [{ index: 0, embedding: [1, null] }] },
      input: ["a"]
    },
    {
      name: "duplicate index",
      body: {
        data: [
          { index: 0, embedding: [1, 2] },
          { index: 0, embedding: [3, 4] }
        ]
      },
      input: ["a", "b"]
    }
  ])("rejects $name", async ({ body, input }) => {
    const fetcher = vi.fn(async () => {
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;

    const error = await captureError(() => createClient(fetcher).embed(input));

    expect(error.kind).toBe("response_validation");
  });
});
