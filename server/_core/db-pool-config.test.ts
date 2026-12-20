import { describe, expect, it } from "vitest";
import { readPoolConfig } from "./db-pool-config";

describe("finite database admission configuration", () => {
  it("bounds both active connections and queued requests without environment settings", () => {
    expect(readPoolConfig({})).toMatchObject({
      connectionLimit: 20,
      maxIdle: 10,
      queueLimit: 100,
      waitForConnections: true,
      connectTimeout: 10000,
      idleTimeout: 60000,
    });
  });

  it("keeps small pool fixtures valid without requiring a separate idle setting", () => {
    expect(readPoolConfig({ DB_POOL_SIZE: "2" })).toMatchObject({
      connectionLimit: 2,
      maxIdle: 2,
    });
  });

  it("accepts finite operator budgets and explicit zero idle retention", () => {
    expect(
      readPoolConfig({
        DB_POOL_SIZE: "8",
        DB_QUEUE_LIMIT: "25",
        DB_MAX_IDLE: "0",
      })
    ).toMatchObject({ connectionLimit: 8, maxIdle: 0, queueLimit: 25 });
  });

  it.each([
    "0",
    "-1",
    "1.5",
    "100requests",
    "NaN",
    "Infinity",
    "10001",
    "9007199254740993",
  ])("rejects an invalid or unlimited queue budget (%s)", value => {
    expect(() => readPoolConfig({ DB_QUEUE_LIMIT: value })).toThrow(
      /DB_QUEUE_LIMIT/
    );
  });

  it.each(["0", "-3", "2.5", "20pool", "1001"])(
    "rejects an invalid pool size (%s)",
    value => {
      expect(() => readPoolConfig({ DB_POOL_SIZE: value })).toThrow(
        /DB_POOL_SIZE/
      );
    }
  );

  it("rejects idle retention above the active connection budget", () => {
    expect(() =>
      readPoolConfig({ DB_POOL_SIZE: "2", DB_MAX_IDLE: "3" })
    ).toThrow(/DB_MAX_IDLE/);
  });

  it.each(["DB_IDLE_TIMEOUT", "DB_CONNECT_TIMEOUT"])(
    "rejects invalid timer values for %s",
    key => {
      for (const value of ["0", "-1", "5000ms", "2147483648"]) {
        expect(() => readPoolConfig({ [key]: value })).toThrow(key);
      }
    }
  );

  it("uses defaults for absent/blank settings and accepts surrounding whitespace", () => {
    expect(readPoolConfig({ DB_QUEUE_LIMIT: " " }).queueLimit).toBe(100);
    expect(readPoolConfig({ DB_QUEUE_LIMIT: " 42 " }).queueLimit).toBe(42);
  });

  it("does not leak raw configuration values in the error", () => {
    expect(() =>
      readPoolConfig({ DB_QUEUE_LIMIT: "fixture-sensitive-value" })
    ).toThrow("DB_QUEUE_LIMIT must be an integer between 1 and 10000");
  });
});
