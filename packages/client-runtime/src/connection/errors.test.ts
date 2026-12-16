import {
  EnvironmentAuthInvalidError,
  EnvironmentId,
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
  EnvironmentResourceNotFoundError,
  EnvironmentScopeRequiredError,
} from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  EnvironmentRequestFetchError,
  EnvironmentRequestTimeoutError,
  EnvironmentResponseInvalidError,
  EnvironmentResponseStatusError,
} from "../rpc/http.ts";
import { environmentMismatchError, mapEnvironmentRequestError } from "./errors.ts";
import { connectionProjectionPhase, AVAILABLE_CONNECTION_STATE } from "./model.ts";

const traceId = "trace-1";

describe("mapEnvironmentRequestError", () => {
  // Blocked errors stop the supervisor's retry loop, so only failures a retry
  // cannot fix may map to them.
  it("blocks on rejections a retry cannot fix and keeps their trace id", () => {
    const cases = [
      [
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId,
        }),
        "authentication",
      ],
      [
        new EnvironmentScopeRequiredError({
          code: "insufficient_scope",
          requiredScope: "orchestration:read",
          traceId,
        }),
        "permission",
      ],
      [
        new EnvironmentRequestInvalidError({
          code: "invalid_request",
          reason: "invalid_command",
          traceId,
        }),
        "configuration",
      ],
      [
        new EnvironmentResourceNotFoundError({
          code: "not_found",
          reason: "thread_not_found",
          traceId,
        }),
        "configuration",
      ],
    ] as const;

    for (const [error, reason] of cases) {
      const mapped = mapEnvironmentRequestError(error);
      expect(mapped._tag, error._tag).toBe("ConnectionBlockedError");
      expect(mapped.reason, error._tag).toBe(reason);
      expect(mapped.traceId, error._tag).toBe(traceId);
    }
  });

  it("keeps retrying on timeouts, network failures and server-side faults", () => {
    const url = "http://127.0.0.1:3773/api/auth/session";
    const cases = [
      [new EnvironmentRequestTimeoutError(url, 10_000), "timeout"],
      [new EnvironmentRequestFetchError({ message: "fetch failed", cause: null }), "network"],
      [
        new EnvironmentInternalError({
          code: "internal_error",
          reason: "websocket_ticket_issuance_failed",
          traceId,
        }),
        "endpoint-unavailable",
      ],
      [
        new EnvironmentResponseInvalidError({ message: "invalid response", cause: null }),
        "endpoint-unavailable",
      ],
      [new EnvironmentResponseStatusError(url, 502), "endpoint-unavailable"],
    ] as const;

    for (const [error, reason] of cases) {
      const mapped = mapEnvironmentRequestError(error);
      expect(mapped._tag, error._tag).toBe("ConnectionTransientError");
      expect(mapped.reason, error._tag).toBe(reason);
    }
  });

  it("carries the request url and limit into the transient detail", () => {
    const mapped = mapEnvironmentRequestError(
      new EnvironmentRequestTimeoutError("http://127.0.0.1:3773/x", 10_000),
    );
    expect(mapped.message).toBe(
      "Environment endpoint http://127.0.0.1:3773/x timed out after 10000ms.",
    );
  });
});

describe("environmentMismatchError", () => {
  it("blocks the connection and names both environments", () => {
    const error = environmentMismatchError({
      expected: EnvironmentId.make("environment-a"),
      actual: EnvironmentId.make("environment-b"),
    });
    expect(error.reason).toBe("configuration");
    expect(error.message).toBe("Connected environment environment-b does not match environment-a.");
  });
});

describe("connectionProjectionPhase", () => {
  it("is ready only while connected and synchronizing only while connecting", () => {
    const phase = (value: typeof AVAILABLE_CONNECTION_STATE.phase) =>
      connectionProjectionPhase({ ...AVAILABLE_CONNECTION_STATE, phase: value });

    expect(phase("connected")).toBe("ready");
    expect(phase("connecting")).toBe("synchronizing");
    expect(phase("available")).toBe("disconnected");
    expect(phase("backoff")).toBe("disconnected");
    expect(phase("blocked")).toBe("disconnected");
  });
});
