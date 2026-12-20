import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  execute: vi.fn(),
  cache: vi.fn(),
  auth: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("../db", () => ({ getDb: () => ({ execute: state.execute }) }));
vi.mock("./redis-cache.service", () => ({
  redisCacheService: { healthCheck: state.cache },
}));
vi.mock("./auth-service.client", () => ({
  authServiceClient: { isHealthy: state.auth },
}));
vi.mock("../_core/logger", () => ({ logger: { warn: state.warn } }));
import { isReady, isAlive, performHealthChecks } from "./health.service";
import { responseContracts } from "../contracts/health";

beforeEach(() => {
  state.execute.mockReset().mockResolvedValue([]);
  state.cache
    .mockReset()
    .mockResolvedValue({ status: "ok", redis: { latency: 1 } });
  state.auth.mockReset().mockResolvedValue(true);
  state.warn.mockClear();
  vi.stubEnv("AIS_PROVIDER_BOUNDARY", "open");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_" + "a".repeat(32));
});
afterEach(() => vi.unstubAllEnvs());

it("starts with a healthy, ready baseline and all four dependencies passing", async () => {
  const health = await performHealthChecks();
  expect(health).toMatchObject({
    status: "healthy",
    checks: {
      database: { status: "pass" },
      stripe: { status: "pass", mode: "configuration" },
      cache: { status: "pass" },
      auth: { status: "pass" },
    },
  });
  expect(await isReady()).toBe(true);
});

it("keeps readiness fail-closed and logs only changed dependency statuses", async () => {
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  expect(await isReady()).toBe(false);
  expect(state.warn).toHaveBeenCalledWith(
    {
      dependencies: {
        database: "pass",
        stripe: "fail",
        cache: "pass",
        auth: "pass",
      },
    },
    "Readiness dependencies are not ready"
  );
  expect(await isReady()).toBe(false);
  expect(state.warn).toHaveBeenCalledTimes(1);
  state.execute.mockRejectedValue(
    new Error("database-password-must-never-be-logged")
  );
  expect(await isReady()).toBe(false);
  expect(state.warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(state.warn.mock.calls)).not.toContain(
    "database-password"
  );
});

it("reports working memory fallback as degraded without removing the API from service", async () => {
  state.cache.mockResolvedValue({
    status: "degraded",
    redis: { connected: false },
  });
  const health = await performHealthChecks();
  expect(health.status).toBe("degraded");
  expect(health.checks.cache.status).toBe("degraded");
  expect(responseContracts.check.parse(health).checks.cache.status).toBe(
    "degraded"
  );
  expect(await isReady()).toBe(true);
  expect(state.warn).toHaveBeenCalledWith(
    {
      dependencies: {
        database: "pass",
        stripe: "pass",
        cache: "degraded",
        auth: "pass",
      },
    },
    "Readiness dependencies are degraded"
  );
  state.cache.mockResolvedValue({ status: "ok", redis: { latency: 1 } });
  expect((await performHealthChecks()).status).toBe("healthy");
  expect(await isReady()).toBe(true);
});

it.each([false, "transport-error"])(
  "does not report ready when auth is unavailable: %s",
  async failure => {
    if (failure === false) state.auth.mockResolvedValue(false);
    else
      state.auth.mockRejectedValue(new Error("private-auth-transport-details"));
    const health = await performHealthChecks();
    expect(health.status).toBe("unhealthy");
    expect(health.checks.auth).toMatchObject({
      status: "fail",
      error: "AUTH_SERVICE_UNAVAILABLE",
    });
    expect(responseContracts.check.parse(health).checks.auth.status).toBe(
      "fail"
    );
    expect(await isReady()).toBe(false);
    expect(state.auth).toHaveBeenCalledWith(1500);
    expect(JSON.stringify(health)).not.toContain(
      "private-auth-transport-details"
    );
  }
);

it("distinguishes working memory fallback from complete cache failure", async () => {
  state.cache.mockResolvedValue({
    status: "error",
    redis: { error: "unavailable" },
  });
  expect((await performHealthChecks()).status).toBe("unhealthy");
  expect(await isReady()).toBe(false);
});

it("keeps liveness process-only even when dependencies fail", () => {
  state.execute.mockRejectedValue(new Error("database down"));
  state.auth.mockResolvedValue(false);
  expect(isAlive()).toBe(true);
  expect(state.execute).not.toHaveBeenCalled();
  expect(state.auth).not.toHaveBeenCalled();
  expect(state.cache).not.toHaveBeenCalled();
});
