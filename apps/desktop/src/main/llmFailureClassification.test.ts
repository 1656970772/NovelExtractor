import { getDefaultConfig, type LlmFailurePolicyDefaults } from "@novel-extractor/config";
import { OpenAiCompatibleRequestError } from "@novel-extractor/llm";
import { describe, expect, it } from "vitest";
import {
  classifyLlmFailure,
  isSensitiveInputFailure,
  isNonRetryableContextLimitFailure
} from "./llmFailureClassification";

const defaults: LlmFailurePolicyDefaults = {
  requestAttemptTimeoutMs: 180000,
  nonRetryableContextLimitFragments: [
    "context_length_exceeded",
    "maximum context length",
    "上下文长度超限"
  ],
  toolChoiceUnsupportedMessageFragments: ["does not support this tool_choice"],
  sensitiveInputHttpStatuses: [400, 403],
  sensitiveInputErrorCodes: ["image_content_policy_violation"],
  sensitiveInputMessageFragments: ["input new_sensitive"],
  switchableHttpStatuses: [429, 529],
  switchableMessageFragments: ["rate limit", "额度不足"],
  switchableNetworkErrorFragments: ["ETIMEDOUT"],
  maxAutoFallbackRoundsPerWindow: 2
};

describe("isSensitiveInputFailure", () => {
  it("recognizes configured structured provider input-sensitive errors", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 400 Bad Request", "http", {
      status: 400,
      body: {
        error: {
          code: "image_content_policy_violation",
          message: "input new_sensitive (1026)"
        }
      }
    });

    expect(isSensitiveInputFailure(error, defaults)).toBe(true);
  });

  it("recognizes MiniMax HTTP 422 input-sensitive errors from the default policy", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 422 Unprocessable Entity", "http", {
      status: 422,
      body: {
        type: "error",
        error: {
          type: "unprocessable_entity_error",
          message: "input new_sensitive (1026)",
          http_code: "422"
        }
      }
    });

    expect(isSensitiveInputFailure(error, getDefaultConfig().llmFailurePolicyDefaults)).toBe(true);
  });

  it("does not classify echoed sensitive fragments outside the structured provider error", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 400 Bad Request", "http", {
      status: 400,
      body: {
        echo: "小说正文提到了 input new_sensitive 和 image_content_policy_violation"
      }
    });

    expect(isSensitiveInputFailure(error, defaults)).toBe(false);
  });

  it("does not classify the same structured code on an unconfigured HTTP status", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 500 Internal Server Error", "http", {
      status: 500,
      body: {
        error: {
          code: "image_content_policy_violation",
          message: "input new_sensitive (1026)"
        }
      }
    });

    expect(isSensitiveInputFailure(error, defaults)).toBe(false);
  });
});

describe("isNonRetryableContextLimitFailure", () => {
  it("recognizes configured context limit fragments in structured provider errors", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 400 Bad Request", "http", {
      status: 400,
      body: {
        error: {
          code: "context_length_exceeded",
          message: "This model's maximum context length is 128000 tokens"
        }
      }
    });

    expect(isNonRetryableContextLimitFailure(error, defaults)).toBe(true);
  });

  it("keeps other parameter errors retryable by the window request loop", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 400 Bad Request", "http", {
      status: 400,
      body: { error: { code: "invalid_parameter", message: "temperature must be between 0 and 2" } }
    });

    expect(isNonRetryableContextLimitFailure(error, defaults)).toBe(false);
  });
});

describe("classifyLlmFailure", () => {
  it("marks configured HTTP statuses as switchable and retryable", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 429 rate limit", "http", {
      status: 429,
      statusText: "Too Many Requests",
      body: { error: { message: "rate limit" } }
    });

    expect(classifyLlmFailure(error, defaults)).toEqual({
      switchable: true,
      retryable: true,
      reason: "http_status",
      detail: "429"
    });
  });

  it("treats a MiniMax HTTP 529 overload as retryable and switchable", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 529", "http", {
      status: 529,
      body: {
        error: {
          code: "server_error",
          message: "当前服务集群负载较高，请稍后重试，感谢您的耐心等待。 (2064)"
        }
      }
    });

    expect(classifyLlmFailure(error, defaults)).toEqual({
      switchable: true,
      retryable: true,
      reason: "http_status",
      detail: "529"
    });
  });

  it("marks HTTP body message fragments as switchable when status is not configured", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 402 Payment Required", "http", {
      status: 402,
      statusText: "Payment Required",
      body: { error: { message: "额度不足，请充值" } }
    });

    expect(classifyLlmFailure(error, defaults)).toEqual({
      switchable: true,
      retryable: true,
      reason: "message_fragment",
      detail: "额度不足"
    });
  });

  it("does not treat echoed HTTP body fragments as switchable provider errors", () => {
    const error = new OpenAiCompatibleRequestError("HTTP 500 Internal Server Error", "http", {
      status: 500,
      statusText: "Internal Server Error",
      body: { echo: "用户正文提到了 rate limit，但不是供应商错误" }
    });

    expect(classifyLlmFailure(error, defaults)).toEqual({
      switchable: false,
      retryable: false,
      reason: "message_fragment"
    });
  });

  it("marks configured network fragments as switchable", () => {
    const error = new OpenAiCompatibleRequestError("ETIMEDOUT", "network", {
      body: "ETIMEDOUT"
    });

    expect(classifyLlmFailure(error, defaults)).toEqual({
      switchable: true,
      retryable: true,
      reason: "network_fragment",
      detail: "ETIMEDOUT"
    });
  });

  it("does not classify network errors by HTTP message fragments", () => {
    const error = new OpenAiCompatibleRequestError("rate limit from proxy", "network", {
      body: "rate limit from proxy"
    });

    expect(classifyLlmFailure(error, defaults)).toEqual({
      switchable: false,
      retryable: false,
      reason: "network_fragment"
    });
  });

  it("does not classify ordinary errors as switchable LLM request failures", () => {
    expect(classifyLlmFailure(new Error("tool schema invalid"), defaults)).toEqual({
      switchable: false,
      retryable: false,
      reason: "not_llm_request_error"
    });
  });
});
