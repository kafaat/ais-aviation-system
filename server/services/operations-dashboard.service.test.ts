import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aviationEvidence,
  bookings,
  eventDeliveries,
  eventInbox,
  flightCancellationJobs,
  operationsAlerts,
  outbox,
  scheduledTasks,
} from "../../drizzle/schema";
import { authorityRelationalFixture } from "../__tests__/helpers/authority-relational-fixture";
import type { AviationSource } from "./aviation-evidence.service";

const state = vi.hoisted(() => ({
  db: null as unknown,
  sources: [] as AviationSource[],
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("./aviation-evidence.service", () => ({
  getAviationSources: () => state.sources,
}));
vi.mock("./operational-observations.service", () => ({
  readDurableHealth: async () => ({ instances: [] }),
}));
vi.mock("./outbox.service", () => ({
  recordEvent: vi.fn(),
  OUTBOX_CLAIM_TIMEOUT_MS: 300_000,
}));
vi.mock("./capability-catalog.service", () => ({
  listCapabilities: () => [],
}));
vi.mock("./cron.service", () => ({ PERIODIC_JOB_CATALOG: [] }));

import { readOperationsDashboard } from "./operations-dashboard.service";

let fixture: ReturnType<typeof authorityRelationalFixture>;
const tables = [
  outbox,
  eventDeliveries,
  eventInbox,
  aviationEvidence,
  flightCancellationJobs,
  bookings,
  operationsAlerts,
  scheduledTasks,
];

function source(
  sourceId: string,
  tenantId: number | null,
  overrides: Partial<AviationSource> = {}
): AviationSource {
  return {
    sourceId,
    tenantId,
    capabilities: ["synthetic-observation"],
    secretEnv: "AIS_DASHBOARD_TEST_SECRET",
    validUntil: "2031-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function evidence(
  id: number,
  registeredSource: AviationSource,
  observedAt: string,
  receivedAt = observedAt
) {
  fixture.insert(aviationEvidence, {
    id,
    sourceId: registeredSource.sourceId,
    sourceEventId: `synthetic-dashboard-event-${id}`,
    tenantId: registeredSource.tenantId,
    kind: "synthetic-observation",
    payload: "{}",
    digest: "synthetic digest for relational fixture",
    observedAt,
    receivedAt,
  });
}

function evidenceReads() {
  return fixture.queries.filter(query =>
    query.sql.includes("`aviation_evidence`")
  );
}

beforeEach(() => {
  fixture = authorityRelationalFixture(tables);
  state.db = fixture.db;
  state.sources = [];
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-02T00:00:00Z"));
  vi.stubEnv(
    "AIS_DASHBOARD_TEST_SECRET",
    "synthetic fixture credential only for local dashboard tests"
  );
});

afterEach(() => {
  state.db = null;
  fixture.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("operations dashboard source evidence over actual relational SQL", () => {
  it.each([1, 8, 64])(
    "reads the latest evidence for %i sources in one database query",
    async count => {
      state.sources = Array.from({ length: count }, (_, index) =>
        source(`synthetic-source-${index}`, 101)
      );
      state.sources.forEach((registeredSource, index) => {
        evidence(index * 2 + 1, registeredSource, "2029-12-01 09:00:00");
        evidence(index * 2 + 2, registeredSource, "2030-01-01 09:00:00");
      });

      const result = await readOperationsDashboard(101);

      expect(result.sources).toHaveLength(count);
      expect(result.sources.map(row => row.sourceId)).toEqual(
        state.sources.map(row => row.sourceId)
      );
      expect(
        result.sources.every(
          row =>
            row.lastObservedAt?.toISOString() === "2030-01-01T09:00:00.000Z" &&
            row.lastReceivedAt?.toISOString() === "2030-01-01T09:00:00.000Z"
        )
      ).toBe(true);
      expect(evidenceReads()).toHaveLength(1);
    }
  );

  it("keeps tenant and null-tenant identities separate and preserves sources without evidence", async () => {
    state.sources = [
      source("shared-source", 101),
      source("shared-source", 202),
      source("shared-source", null),
      source("empty-source", 101),
    ];
    evidence(1, state.sources[0], "2030-01-01 01:00:00");
    evidence(2, state.sources[1], "2030-01-01 02:00:00");
    evidence(3, state.sources[2], "2030-01-01 03:00:00");
    evidence(4, source("shared-source", 303), "2030-01-01 04:00:00");
    evidence(5, source("unregistered-source", 101), "2030-01-01 05:00:00");
    evidence(6, source("empty-source", 202), "2030-01-01 06:00:00");

    const global = await readOperationsDashboard(null);
    expect(
      global.sources.map(row => row.lastObservedAt?.toISOString() ?? null)
    ).toEqual([
      "2030-01-01T01:00:00.000Z",
      "2030-01-01T02:00:00.000Z",
      "2030-01-01T03:00:00.000Z",
      null,
    ]);
    expect(global.sources.at(-1)?.lastReceivedAt).toBeNull();

    const scoped = await readOperationsDashboard(101);
    expect(scoped.sources.map(row => row.sourceId)).toEqual([
      "shared-source",
      "empty-source",
    ]);
    expect(scoped.sources[0].lastObservedAt?.toISOString()).toBe(
      "2030-01-01T01:00:00.000Z"
    );
    expect(scoped.sources[1].lastObservedAt).toBeNull();
    expect(evidenceReads()).toHaveLength(2);
  });

  it("orders by receipt time and resolves equal receipt times by the greatest evidence id", async () => {
    const registeredSource = source("ordered-source", 101);
    state.sources = [registeredSource];
    evidence(
      20,
      registeredSource,
      "2030-01-01 20:00:00",
      "2030-01-01 09:00:00"
    );
    evidence(
      19,
      registeredSource,
      "2030-01-01 19:00:00",
      "2030-01-01 10:00:00"
    );
    evidence(
      21,
      registeredSource,
      "2030-01-01 18:00:00",
      "2030-01-01 10:00:00"
    );

    const result = await readOperationsDashboard(101);

    expect(result.sources[0].lastObservedAt?.toISOString()).toBe(
      "2030-01-01T18:00:00.000Z"
    );
    expect(result.sources[0].lastReceivedAt?.toISOString()).toBe(
      "2030-01-01T10:00:00.000Z"
    );
  });

  it("preserves database source-id collation when mapping evidence back to registry entries", async () => {
    // MySQL installations may use a case-insensitive sourceId collation.
    // Execute that matching contract rather than replacing it with JS equality.
    const definition = fixture.sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'aviation_evidence'")
      .get() as { sql: string };
    fixture.sqlite.exec("DROP TABLE aviation_evidence");
    fixture.sqlite.exec(
      definition.sql.replace(
        "`sourceId` TEXT",
        "`sourceId` TEXT COLLATE NOCASE"
      )
    );
    state.sources = [source("SOURCE", 101), source("source", 101)];
    evidence(1, source("Source", 101), "2030-01-01 09:00:00");

    const result = await readOperationsDashboard(101);

    expect(
      result.sources.map(row => row.lastObservedAt?.toISOString())
    ).toEqual(["2030-01-01T09:00:00.000Z", "2030-01-01T09:00:00.000Z"]);
    expect(evidenceReads()).toHaveLength(1);
  });

  it.each([
    { name: "empty registry", sources: [] },
    { name: "another tenant only", sources: [source("other-tenant", 202)] },
  ])(
    "does not read evidence when the requested tenant has no registered source: $name",
    async ({ sources }) => {
      state.sources = sources;
      evidence(1, source("irrelevant-source", 101), "2030-01-01 09:00:00");

      const result = await readOperationsDashboard(101);

      expect(result.sources).toEqual([]);
      expect(evidenceReads()).toEqual([]);
    }
  );

  it("preserves source authorization, capabilities and registry order independently of evidence", async () => {
    vi.stubEnv("AIS_DASHBOARD_TEST_SHORT", "short");
    vi.stubEnv("AIS_DASHBOARD_TEST_ABSENT", "");
    state.sources = [
      source("valid", 101, { capabilities: ["one", "two"] }),
      source("expired", 101, { validUntil: "2030-01-02T00:00:00.000Z" }),
      source("short", 101, { secretEnv: "AIS_DASHBOARD_TEST_SHORT" }),
      source("absent", 101, { secretEnv: "AIS_DASHBOARD_TEST_ABSENT" }),
    ];
    evidence(1, state.sources[1], "2030-01-01 09:00:00");

    const result = await readOperationsDashboard(101);

    expect(result.sources.map(row => row.authorized)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(result.sources.map(row => row.sourceId)).toEqual([
      "valid",
      "expired",
      "short",
      "absent",
    ]);
    expect(result.sources[0].capabilities).toEqual(["one", "two"]);
    expect(result.sources[0].validUntil).toBe("2031-01-01T00:00:00.000Z");
    expect(result.sources[0].lastObservedAt).toBeNull();
    expect(result.sources[1].lastObservedAt?.toISOString()).toBe(
      "2030-01-01T09:00:00.000Z"
    );
  });

  it("keeps database unavailability explicit", async () => {
    state.db = null;
    await expect(readOperationsDashboard(101)).rejects.toThrow(
      "Operations database unavailable"
    );
  });
});
