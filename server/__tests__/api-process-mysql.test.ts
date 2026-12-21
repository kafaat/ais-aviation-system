import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createPortReservation } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apiProcessWebhookSecret,
  apiProcessProviderDiagnostic,
  startApiProcessFixture,
  type ApiProcessOptions,
} from "./helpers/api-process-fixture";

const nativeDescribe =
  process.env.AIS_DISPOSABLE_DATABASE === "true" &&
  process.env.NODE_ENV === "test" &&
  process.env.DATABASE_URL
    ? describe
    : describe.skip;

nativeDescribe.sequential(
  "actual API process with isolated native MySQL and controlled providers",
  () => {
    let admin: mysql.Connection | undefined;
    let pool: mysql.Pool | undefined;
    let api: Awaited<ReturnType<typeof startApiProcessFixture>> | undefined;
    let databaseName = "";
    let databaseUrl = "";
    let created = false;
    let phase = "startup readiness";

    beforeAll(async () => {
      const source = new URL(process.env.DATABASE_URL!);
      const sourceDatabase = source.pathname.slice(1);
      if (
        source.protocol !== "mysql:" ||
        !/^[A-Za-z0-9_]+_test$/.test(sourceDatabase) ||
        !["127.0.0.1", "localhost", "[::1]"].includes(source.hostname)
      )
        throw new Error(
          "Native API acceptance requires a loopback disposable _test source"
        );
      const options = {
        host: source.hostname.replace(/^\[|\]$/g, ""),
        port: Number(source.port || 3306),
        user: decodeURIComponent(source.username),
        password: decodeURIComponent(source.password),
        timezone: "Z",
      };
      databaseName = "ais_api_process_" + randomBytes(6).toString("hex");
      if (!/^ais_api_process_[0-9a-f]{12}$/.test(databaseName))
        throw new Error("Invalid owned schema name");
      admin = await mysql.createConnection(options);
      await admin.query("CREATE DATABASE " + databaseName);
      created = true;
      pool = mysql.createPool({
        ...options,
        database: databaseName,
        connectionLimit: 2,
      });
      // Preserve the migration-verified native catalog, including the API's
      // admission guard and final observation write. Non-probe requests fail
      // closed without ip_blacklist, before auth, raw bodies or quotas run.
      // There are no users/bookings or financial effects.
      for (const table of [
        "ip_blacklist",
        "stripe_events",
        "operational_samples",
        "scheduled_tasks",
        "outbox",
        "operations_alerts",
        "alert_dispatches",
      ])
        await pool.query(
          `CREATE TABLE \`${table}\` LIKE \`${sourceDatabase}\`.\`${table}\``
        );
      source.pathname = "/" + databaseName;
      databaseUrl = source.toString();
      api = await startApiProcessFixture(databaseUrl);
      await ready();
    }, 40_000);

    afterAll(async () => {
      try {
        await api?.close();
      } finally {
        try {
          await pool?.end();
        } finally {
          if (admin) {
            try {
              if (created) await admin.query("DROP DATABASE " + databaseName);
            } finally {
              await admin.end();
            }
          }
        }
      }
    }, 25_000);

    async function request(path: string, init?: RequestInit, target = api) {
      if (!target) throw new Error("API fixture was not started");
      const started = Date.now();
      try {
        const response = await fetch(target.origin + path, {
          ...init,
          signal: AbortSignal.timeout(5000),
        });
        const text = await response.text();
        return {
          status: response.status,
          headers: response.headers,
          elapsedMs: Date.now() - started,
          text,
          body: JSON.parse(text) as Record<string, unknown>,
        };
      } catch (error) {
        throw new Error(
          `API request failed during ${phase}: ${init?.method ?? "GET"} ${path} after ${Date.now() - started}ms; child DB proxy sockets=${target.proxy.connections()}\nCaptured child output (bounded):\n${target.diagnostics()}`,
          { cause: error }
        );
      }
    }
    async function ready(target = api) {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const result = await request(
          "/api/rest/health/ready",
          undefined,
          target
        );
        if (result.status === 200) {
          expect(result.body).toEqual({ ready: true });
          return;
        }
        if (Date.now() >= deadline)
          throw new Error(
            `API did not become ready: ${result.text}; ${target?.diagnostics()}`
          );
        await delay(250);
      }
    }
    function trpcData(body: Record<string, unknown>) {
      const result = body.result as { data: { json: unknown } };
      return result.data.json;
    }
    function assertPublicResponse(text: string) {
      expect(text).not.toMatch(
        /mysql:|ECONN|SELECT |sqlMessage|stack|dependencies|"checks"|"database"/i
      );
      expect(text).not.toContain(databaseName);
      expect(text).not.toContain(apiProcessWebhookSecret);
      expect(text).not.toContain(apiProcessProviderDiagnostic);
    }

    async function withProcess(
      options: ApiProcessOptions,
      work: (child: NonNullable<typeof api>) => Promise<void>
    ) {
      const child = await startApiProcessFixture(databaseUrl, options);
      try {
        await work(child);
      } finally {
        await child.close();
      }
    }

    it("keeps REST/tRPC liveness while only the child's DB route fails, then recovers readiness in the same process", async () => {
      phase = "before DB outage";
      expect(api!.proxy.connections()).toBeGreaterThan(0);
      const pid = api!.pid;
      const initial = await request("/api/trpc/health.ready");
      expect(initial.status).toBe(200);
      expect(trpcData(initial.body)).toEqual({ ready: true });
      api!.proxy.disconnect();
      phase = "readiness during DB outage";
      try {
        for (const path of [
          "/api/rest/health/ready",
          "/api/trpc/health.ready",
        ]) {
          const unavailable = await request(path);
          expect(unavailable.status).toBe(503);
          expect(unavailable.text).toContain("Service is not ready");
          assertPublicResponse(unavailable.text);
        }
        for (const [path, trpc] of [
          ["/api/rest/health/live", false],
          ["/api/trpc/health.live", true],
        ] as const) {
          phase = "liveness during DB outage";
          const live = await request(path);
          expect(live.status).toBe(200);
          expect(trpc ? trpcData(live.body) : live.body).toEqual({
            alive: true,
          });
        }
        const [control] =
          await admin!.query<mysql.RowDataPacket[]>("SELECT 1 AS alive");
        expect(control[0].alive).toBe(1);
      } finally {
        api!.proxy.reconnect();
      }
      phase = "readiness after DB recovery";
      await ready();
      const recovered = await request("/api/trpc/health.ready");
      expect(recovered.status).toBe(200);
      expect(trpcData(recovered.body)).toEqual({ ready: true });
      expect(api!.pid).toBe(pid);
    }, 25_000);

    it("proves the Nginx loopback health path against the real API process and native MySQL", async () => {
      phase = "real Nginx to API readiness";
      const nginxConfig = await readFile("nginx.conf", "utf8");
      const healthLocations = Array.from(
        nginxConfig.matchAll(/^\s*location\s*=\s*\/health\s*\{[^{}]*\}/gm),
        match => match[0]
      );
      expect(healthLocations).toHaveLength(2);
      expect(healthLocations[0]).toContain("allow 127.0.0.1;");
      expect(healthLocations[0]).toContain("deny all;");
      expect(healthLocations[0]).toContain(
        "proxy_pass http://ais_api/api/trpc/health.ready;"
      );
      const portHolder = createPortReservation();
      await new Promise<void>((resolve, reject) => {
        portHolder.once("error", reject);
        portHolder.listen(0, "127.0.0.1", resolve);
      });
      const address = portHolder.address();
      if (!address || typeof address === "string")
        throw new Error("Cannot reserve Nginx test port");
      const port = address.port;
      await new Promise<void>(resolve => portHolder.close(() => resolve()));
      const upstream = new URL(api!.origin);
      const directory = await mkdtemp(join(tmpdir(), "ais-live-nginx-"));
      const configuration = join(directory, "nginx.conf");
      let nginx: ReturnType<typeof spawn> | undefined;
      let errors = "";
      try {
        const configText = [
          "worker_processes 1;",
          "pid " + directory + "/nginx.pid;",
          "error_log " + directory + "/error.log warn;",
          "events { worker_connections 128; }",
          "http {",
          await readFile("scripts/ci/nginx-test-temp-paths.conf", "utf8"),
          "  access_log off;",
          "  upstream ais_api { server 127.0.0.1:" + upstream.port + "; }",
          "  server { listen 127.0.0.1:" + port + ";",
          healthLocations[0],
          "    location / { return 301 https://ais.example.com$request_uri; }",
          "  }",
          "}",
        ].join("\n");
        await writeFile(configuration, configText);
        const syntax = spawnSync(
          "nginx",
          ["-t", "-c", configuration, "-p", directory],
          { encoding: "utf8" }
        );
        expect(syntax.status, syntax.stderr || syntax.error?.message).toBe(0);
        nginx = spawn(
          "nginx",
          ["-c", configuration, "-p", directory, "-g", "daemon off;"],
          { stdio: ["ignore", "ignore", "pipe"] }
        );
        nginx.stderr?.on("data", (chunk: Buffer) => {
          errors = (errors + chunk.toString("utf8")).slice(-3000);
        });
        const healthUrl = "http://127.0.0.1:" + port + "/health";
        let connected = false;
        for (let attempt = 0; attempt < 80; attempt++) {
          try {
            const probe = await fetch(healthUrl, {
              signal: AbortSignal.timeout(1000),
            });
            if (probe.status === 200) {
              connected = true;
              break;
            }
          } catch {
            // The process may not have opened its listener yet.
          }
          if (nginx.exitCode !== null)
            throw new Error("Nginx exited unexpectedly: " + errors);
          await delay(50);
        }
        expect(connected, errors).toBe(true);
        const live = await fetch(healthUrl, {
          signal: AbortSignal.timeout(3000),
        });
        expect(live.status).toBe(200);
        expect(await live.text()).toContain('"ready":true');
        expect((await fetch(healthUrl, { method: "HEAD" })).status).toBe(200);
        const notHealth = await fetch(
          "http://127.0.0.1:" + port + "/api/trpc/health.check",
          { redirect: "manual" }
        );
        expect(notHealth.status).toBe(301);
        // Disconnect only the child API's database transport. The source MySQL
        // remains healthy and the proxy must reflect the child readiness.
        api!.proxy.disconnect();
        phase = "real Nginx to API during native DB outage";
        const down = await fetch(healthUrl, {
          signal: AbortSignal.timeout(5000),
        });
        expect(down.status).toBe(503);
        assertPublicResponse(await down.text());
        expect((await fetch(healthUrl, { method: "HEAD" })).status).toBe(503);
        api!.proxy.reconnect();
        phase = "real Nginx to API after native DB recovery";
        await ready();
        expect(
          (await fetch(healthUrl, { signal: AbortSignal.timeout(3000) })).status
        ).toBe(200);
      } finally {
        api!.proxy.reconnect();
        if (nginx && nginx.exitCode === null) {
          nginx.kill("SIGTERM");
          await Promise.race([once(nginx, "exit"), delay(1500)]);
          if (nginx.exitCode === null) nginx.kill("SIGKILL");
        }
        await rm(directory, { recursive: true, force: true });
      }
    }, 30_000);

    it("keeps detailed health protected on both registered transports", async () => {
      phase = "protected health";
      for (const path of ["/api/rest/health", "/api/trpc/health.check"]) {
        const denied = await request(path);
        expect(denied.status).toBe(401);
        assertPublicResponse(denied.text);
      }
    });

    it("enforces a native IP block before auth and webhooks while retaining the exact live/ready probes", async () => {
      phase = "native IP admission block";
      const [blocked] = await pool!.execute<mysql.ResultSetHeader>(
        "INSERT INTO ip_blacklist (ipAddress, reason, blockedBy) VALUES (?, ?, ?)",
        ["127.0.0.1", "Native API admission control", "native-fixture"]
      );
      const invalidWebhook = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": "fixture",
        },
        body: "{}",
      };
      try {
        for (const path of [
          "/api/rest/health",
          "/api/trpc/health.check",
          "/api/stripe/webhook",
        ]) {
          const denied = await request(
            path,
            path === "/api/stripe/webhook" ? invalidWebhook : undefined
          );
          expect(denied.status).toBe(403);
          expect(denied.body).toEqual({
            error: "IP_BLOCKED",
            message: "Access denied",
          });
          assertPublicResponse(denied.text);
        }
        for (const [path, trpc, body] of [
          ["/api/rest/health/live", false, { alive: true }],
          ["/api/trpc/health.live", true, { alive: true }],
          ["/api/rest/health/ready", false, { ready: true }],
          ["/api/trpc/health.ready", true, { ready: true }],
        ] as const) {
          const probe = await request(path);
          expect(probe.status).toBe(200);
          expect(trpc ? trpcData(probe.body) : probe.body).toEqual(body);
          assertPublicResponse(probe.text);
        }
      } finally {
        await pool!.execute("DELETE FROM ip_blacklist WHERE id=?", [
          blocked.insertId,
        ]);
      }
      phase = "native IP admission restored";
      for (const path of ["/api/rest/health", "/api/trpc/health.check"])
        expect((await request(path)).status).toBe(401);
      const signatureRejected = await request(
        "/api/stripe/webhook",
        invalidWebhook
      );
      expect(signatureRejected.status).toBe(400);
      expect(signatureRejected.body).toEqual({
        error: "Signature verification failed",
        retryable: false,
      });
    });

    it("keeps readiness with unavailable Redis under the documented memory-fallback policy", async () => {
      phase = "explicit Redis memory fallback";
      expect(api!.redis.mode).toBe("unavailable");
      expect(api!.redis.rejectedConnections()).toBeGreaterThan(0);
      expect(
        api!.records.some(record =>
          /using memory fallback/.test(String(record.message))
        )
      ).toBe(true);
      for (const [path, trpc] of [
        ["/api/rest/health/ready", false],
        ["/api/trpc/health.ready", true],
      ] as const) {
        const result = await request(path);
        expect(result.status).toBe(200);
        expect(trpc ? trpcData(result.body) : result.body).toEqual({
          ready: true,
        });
        assertPublicResponse(result.text);
      }
    });

    it.each(["unavailable", "timeout"] as const)(
      "keeps liveness, redacts provider %s and recovers readiness in the same actual process",
      async state => {
        phase = `provider ${state}`;
        const pid = api!.pid;
        const firstRecord = api!.records.length;
        const firstRequest = api!.providerRequests.length;
        api!.setProviderState(state);
        try {
          for (const path of [
            "/api/rest/health/ready",
            "/api/trpc/health.ready",
          ]) {
            const result = await request(path);
            expect(result.status).toBe(503);
            expect(result.text).toContain("Service is not ready");
            assertPublicResponse(result.text);
            if (state === "timeout") {
              expect(result.elapsedMs).toBeGreaterThanOrEqual(1200);
              expect(result.elapsedMs).toBeLessThan(4000);
            }
          }
          for (const [path, trpc] of [
            ["/api/rest/health/live", false],
            ["/api/trpc/health.live", true],
          ] as const) {
            const live = await request(path);
            expect(live.status).toBe(200);
            expect(trpc ? trpcData(live.body) : live.body).toEqual({
              alive: true,
            });
          }
          await expect
            .poll(() =>
              api!.records.slice(firstRecord).some(
                record =>
                  record.message === "Readiness dependencies are not ready" &&
                  JSON.stringify(record.dependencies) ===
                    JSON.stringify({
                      database: "pass",
                      stripe: "fail",
                      cache: "degraded",
                      auth: "pass",
                    })
              )
            )
            .toBe(true);
          expect(api!.providerRequests.length).toBeGreaterThan(firstRequest);
        } finally {
          api!.setProviderState("ready");
        }
        await ready();
        const recovered = await request("/api/trpc/health.ready");
        expect(trpcData(recovered.body)).toEqual({ ready: true });
        expect(api!.pid).toBe(pid);
      },
      15_000
    );

    it.each(["missing-key", "missing-mock"] as const)(
      "starts live but refuses readiness for isolated provider configuration %s without calling a provider",
      async providerConfiguration => {
        phase = `provider configuration ${providerConfiguration}`;
        await withProcess({ providerConfiguration }, async child => {
          for (const path of [
            "/api/rest/health/ready",
            "/api/trpc/health.ready",
          ]) {
            const result = await request(path, undefined, child);
            expect(result.status).toBe(503);
            assertPublicResponse(result.text);
          }
          const live = await request("/api/rest/health/live", undefined, child);
          expect(live.body).toEqual({ alive: true });
          expect(live.status).toBe(200);
          expect(child.providerRequests).toHaveLength(0);
          await expect
            .poll(() => child.records)
            .toContainEqual(
              expect.objectContaining({
                message: "Readiness dependencies are not ready",
                dependencies: {
                  database: "pass",
                  stripe: "fail",
                  cache: "degraded",
                  auth: "pass",
                },
              })
            );
        });
      },
      40_000
    );

    it("stays ready across an owned native Redis partition and recovers Redis in the same API process", async () => {
      phase = "native Redis partition and recovery";
      await withProcess({ redis: "native" }, async child => {
        const direct = new Redis(child.redis.nativeUrl!, {
          lazyConnect: true,
          maxRetriesPerRequest: 0,
        });
        try {
          await direct.connect();
          const readyRecords = () =>
            child.records.filter(
              record => record.message === "Redis cache service ready"
            ).length;
          await expect
            .poll(readyRecords, { timeout: 10_000 })
            .toBeGreaterThan(0);
          await ready(child);
          const pid = child.pid;
          const initialReady = readyRecords();
          const firstRecord = child.records.length;
          child.redis.disconnect();
          await expect
            .poll(() =>
              child.records
                .slice(firstRecord)
                .some(record => record.message === "Redis connection closed")
            )
            .toBe(true);
          expect(await direct.ping()).toBe("PONG");
          await ready(child);
          const fallback = await request(
            "/api/trpc/health.ready",
            undefined,
            child
          );
          expect(fallback.status).toBe(200);
          expect(trpcData(fallback.body)).toEqual({ ready: true });
          assertPublicResponse(fallback.text);
          child.redis.reconnect();
          await expect
            .poll(readyRecords, { timeout: 15_000 })
            .toBeGreaterThan(initialReady);
          await ready(child);
          expect(child.pid).toBe(pid);
          expect(await direct.ping()).toBe("PONG");
        } finally {
          child.redis.reconnect();
          direct.disconnect();
        }
      });
    }, 50_000);

    it("verifies the original raw webhook bytes before JSON parsing and commits one receipt for an unsupported harmless event", async () => {
      phase = "signed raw webhook";
      const eventId = `evt_nativeapi_${randomUUID()}`;
      const payload =
        JSON.stringify(
          {
            id: eventId,
            object: "event",
            type: "customer.created",
            livemode: false,
            api_version: "2025-12-15.clover",
            data: { object: { id: "cus_native_fixture", object: "customer" } },
          },
          null,
          2
        ) + "\n";
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", apiProcessWebhookSecret)
        .update(`${timestamp}.${payload}`)
        .digest("hex");
      const headers = {
        "Content-Type": "application/json",
        "Stripe-Signature": `t=${timestamp},v1=${signature}`,
      };
      const invalid = await request("/api/stripe/webhook", {
        method: "POST",
        headers,
        body: payload + " ",
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toEqual({
        error: "Signature verification failed",
        retryable: false,
      });
      const [before] = await pool!.query<mysql.RowDataPacket[]>(
        "SELECT id FROM stripe_events WHERE id=?",
        [eventId]
      );
      expect(before).toHaveLength(0);
      const accepted = await request("/api/stripe/webhook", {
        method: "POST",
        headers,
        body: payload,
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body).toEqual({ received: true });
      const replay = await request("/api/stripe/webhook", {
        method: "POST",
        headers,
        body: payload,
      });
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual({ received: true, deduplicated: true });
      const [stored] = await pool!.query<mysql.RowDataPacket[]>(
        "SELECT id,type,processed,retryCount FROM stripe_events WHERE id=?",
        [eventId]
      );
      expect(stored).toMatchObject([
        { id: eventId, type: "customer.created", processed: 1, retryCount: 0 },
      ]);
    });

    it("rejects oversized JSON and raw-webhook bodies at the real middleware limits", async () => {
      phase = "body limits";
      const json = await request("/api/rest/health/live", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ padding: "x".repeat(1024 * 1024) }),
      });
      expect(json.status).toBe(413);
      expect(json.body).toMatchObject({ statusCode: 413 });
      assertPublicResponse(json.text);
      const raw = await request("/api/stripe/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": "fixture",
        },
        body: JSON.stringify({ padding: "x".repeat(128 * 1024) }),
      });
      expect(raw.status).toBe(413);
      assertPublicResponse(raw.text);
    });

    it("does not create a pool or connection while stopping an API that has never used the database", async () => {
      phase = "uninitialized pool shutdown";
      await withProcess({}, async child => {
        // Do not probe readiness or send a request: either would legitimately
        // initialize DB work. server_started proves the real entry is listening.
        expect(
          child.records.some(record => record.event === "server_started")
        ).toBe(true);
        expect(
          child.records.some(record => record.event === "pool_initialized")
        ).toBe(false);
        expect(child.proxy.attempts()).toBe(0);
        const stopped = await child.stop("SIGTERM");
        expect(stopped, child.diagnostics()).toEqual({ code: 0, signal: null });
        const events = child.records.map(record => record.event);
        expect(
          events.filter(event => event === "shutdown_initiated")
        ).toHaveLength(1);
        expect(events).toContain("shutdown_completed");
        expect(events).not.toContain("pool_initialized");
        expect(events).not.toContain("pool_closed");
        expect(events).not.toContain("forced_shutdown");
        expect(child.proxy.attempts()).toBe(0);
      });
    }, 40_000);

    it("handles actual SIGINT and a following SIGTERM with one drain and one existing-pool close", async () => {
      phase = "SIGINT during an actual readiness request";
      await withProcess({}, async child => {
        await ready(child);
        const beforeConnections = child.proxy.attempts();
        const beforeProvider = child.providerRequests.length;
        child.setProviderState("timeout");
        const inFlight = request("/api/rest/health/ready", undefined, child);
        // This real provider request holds an actual HTTP response open, so the
        // second signal is delivered while the original shutdown is draining.
        await expect
          .poll(() => child.providerRequests.length)
          .toBeGreaterThan(beforeProvider);
        const stopped = child.stop("SIGINT");
        await expect
          .poll(() =>
            child.records.some(
              record =>
                record.event === "shutdown_initiated" &&
                record.signal === "SIGINT"
            )
          )
          .toBe(true);
        child.signal("SIGTERM");
        expect((await inFlight).status).toBe(503);
        expect(await stopped, child.diagnostics()).toEqual({
          code: 0,
          signal: null,
        });
        const events = child.records.map(record => record.event);
        for (const event of [
          "shutdown_initiated",
          "http_server_closed",
          "observations_stopped",
          "pool_initialized",
          "pool_closed",
          "database_closed",
          "shutdown_completed",
        ])
          expect(
            events.filter(value => value === event),
            event
          ).toHaveLength(1);
        expect(events.indexOf("observations_stopped")).toBeLessThan(
          events.indexOf("pool_closed")
        );
        expect(events.indexOf("pool_closed")).toBeLessThan(
          events.indexOf("shutdown_completed")
        );
        expect(events).not.toContain("forced_shutdown");
        expect(child.proxy.attempts()).toBe(beforeConnections);
        await expect.poll(() => child.proxy.connections()).toBe(0);
      });
    }, 40_000);

    it("exits unsuccessfully after an explicitly injected mysql2 end rejection without claiming a native MySQL failure or a successful close", async () => {
      phase = "injected driver close failure in real API process";
      await withProcess({ poolEndFault: "reject" }, async child => {
        await ready(child);
        expect(child.proxy.connections()).toBeGreaterThan(0);
        const stopped = await child.stop("SIGTERM");
        expect(stopped, child.diagnostics()).toEqual({ code: 1, signal: null });
        const events = child.records.map(record => record.event);
        for (const event of [
          "fixture_pool_end_fault",
          "pool_close_failed",
          "database_closed_error",
          "shutdown_failed",
        ])
          expect(
            events.filter(value => value === event),
            event
          ).toHaveLength(1);
        expect(child.records).toContainEqual(
          expect.objectContaining({
            event: "fixture_pool_end_fault",
            fault: "reject",
            evidence: "injected mysql2 end outcome; not a native MySQL failure",
          })
        );
        for (const event of [
          "pool_closed",
          "database_closed",
          "shutdown_completed",
          "forced_shutdown",
        ])
          expect(events).not.toContain(event);
        await expect.poll(() => child.proxy.connections()).toBe(0);
        const [control] =
          await admin!.query<mysql.RowDataPacket[]>("SELECT 1 AS alive");
        expect(control[0].alive).toBe(1);
      });
    }, 40_000);

    it("enforces the actual shutdown deadline for an explicitly hung driver end and ignores a second signal", async () => {
      phase = "injected driver close hang in real API process";
      await withProcess({ poolEndFault: "hang" }, async child => {
        await ready(child);
        const started = Date.now();
        const stopped = child.stop("SIGINT");
        await expect
          .poll(() =>
            child.records.some(
              record =>
                record.event === "fixture_pool_end_fault" &&
                record.fault === "hang"
            )
          )
          .toBe(true);
        child.signal("SIGTERM");
        expect(await stopped, child.diagnostics()).toEqual({
          code: 1,
          signal: null,
        });
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(9500);
        expect(elapsed).toBeLessThan(13_000);
        const events = child.records.map(record => record.event);
        for (const event of [
          "shutdown_initiated",
          "fixture_pool_end_fault",
          "forced_shutdown",
        ])
          expect(
            events.filter(value => value === event),
            event
          ).toHaveLength(1);
        expect(child.records).toContainEqual(
          expect.objectContaining({
            event: "forced_shutdown",
            signal: "SIGINT",
          })
        );
        for (const event of [
          "pool_closed",
          "database_closed",
          "shutdown_completed",
        ])
          expect(events).not.toContain(event);
        await expect.poll(() => child.proxy.connections()).toBe(0);
      });
    }, 45_000);

    it("enforces real REST/tRPC and webhook quotas during Redis fallback, then recovers after their unchanged windows", async () => {
      phase = "real middleware quota exhaustion and window recovery";
      const pid = api!.pid;
      const livePaths = ["/api/rest/health/live", "/api/trpc/health.live"];
      // Both quotas use fixed one-minute windows. A sequential burst on a
      // loaded runner can straddle a window reset, so the count of admitted
      // requests starts again whenever the remaining header rises instead of
      // falling; the assertion is still the real limiter's 429, never a fake
      // clock or a test-only limit.
      async function exhaust(
        limit: number,
        send: (attempt: number) => ReturnType<typeof request>,
        admitted: (result: Awaited<ReturnType<typeof request>>) => void
      ) {
        let accepted = 0;
        let previousRemaining = Number.POSITIVE_INFINITY;
        for (let attempt = 0; attempt <= limit * 2 + 1; attempt++) {
          const result = await send(attempt);
          expect(result.headers.get("x-ratelimit-limit")).toBe(String(limit));
          if (result.status === 429) {
            expect(accepted).toBeGreaterThan(0);
            expect(result.headers.get("x-ratelimit-remaining")).toBe("0");
            expect(Number(result.headers.get("retry-after"))).toBeGreaterThan(
              0
            );
            expect(
              Number(result.headers.get("retry-after"))
            ).toBeLessThanOrEqual(60);
            return result;
          }
          admitted(result);
          const remaining = Number(result.headers.get("x-ratelimit-remaining"));
          if (remaining > previousRemaining) accepted = 0;
          previousRemaining = remaining;
          accepted++;
        }
        throw new Error(
          `quota of ${limit} never answered 429 within ${limit * 2 + 2} requests`
        );
      }
      const apiLimited = await exhaust(
        60,
        attempt => request(livePaths[attempt % livePaths.length]),
        result => expect(result.status).toBe(200)
      );
      expect(apiLimited.body).toMatchObject({
        error: "TOO_MANY_REQUESTS",
        limit: 60,
      });
      assertPublicResponse(apiLimited.text);
      // Both transports share the original anonymous quota, even with Redis
      // unavailable. Switching routers must not bypass the exhausted bucket.
      // The fixed window can reset between the 429 above and this check on a
      // loaded runner (#383); an admitted response is then accepted only when
      // its remaining count shows a fresh window, never a bypass of the
      // exhausted one, and the bucket is exhausted again before re-checking.
      // The limiter itself is unchanged: real windows, real 429s.
      for (let round = 0; ; round++) {
        const results: Awaited<ReturnType<typeof request>>[] = [];
        for (const path of livePaths) results.push(await request(path));
        if (results.every(result => result.status === 429)) break;
        if (round === 2)
          throw new Error("shared quota window reset on three checks in a row");
        for (const result of results) {
          expect(result.status).toBe(200);
          expect(
            Number(result.headers.get("x-ratelimit-remaining"))
          ).toBeGreaterThanOrEqual(60 - livePaths.length);
        }
        await exhaust(
          60,
          attempt => request(livePaths[attempt % livePaths.length]),
          result => expect(result.status).toBe(200)
        );
      }

      const invalidWebhook = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": "fixture",
        },
        body: "{}",
      };
      const webhookLimited = await exhaust(
        50,
        () => request("/api/stripe/webhook", invalidWebhook),
        // An admitted invalid signature reaches the real raw-body handler;
        // it has no financial or receipt effect and is distinct from a 429.
        result => expect(result.status).toBe(400)
      );
      expect(webhookLimited.body).toMatchObject({ error: "TOO_MANY_REQUESTS" });
      // Real elapsed time, without fake clocks, quota resets or test-only limits.
      await expect
        .poll(
          async () => {
            const responses = await Promise.all([
              ...livePaths.map(path => request(path)),
              request("/api/stripe/webhook", invalidWebhook),
            ]);
            return responses.map(response => response.status);
          },
          { timeout: 65_000, interval: 1000 }
        )
        .toEqual([200, 200, 400]);
      expect(api!.pid).toBe(pid);
      await ready();
      expect(api!.redis.rejectedConnections()).toBeGreaterThan(0);
    }, 80_000);

    it("exits on a real SIGTERM after flushing observations and closing its existing pool", async () => {
      phase = "shutdown readiness";
      await ready();
      const diagnostics = () => {
        const lifecycle = api!.records
          .filter(record =>
            /shutdown|closed|stopped|sentry_/.test(String(record.event))
          )
          .slice(-20)
          .map(record => ({ event: record.event, message: record.message }));
        return `API shutdown receipts:\n${JSON.stringify(lifecycle, null, 2).slice(-4000)}\nCaptured child output (bounded):\n${api!.diagnostics()}`;
      };
      let stopped;
      try {
        stopped = await api!.stop();
      } catch (error) {
        throw new Error(diagnostics(), { cause: error });
      }
      expect(stopped, diagnostics()).toEqual({ code: 0, signal: null });
      const events = api!.records.map(record => record.event);
      expect(events).toContain("pool_closed");
      expect(events).toContain("database_closed");
      expect(events).toContain("shutdown_completed");
      expect(events).not.toContain("forced_shutdown");
      expect(events.indexOf("pool_closed")).toBeLessThan(
        events.indexOf("shutdown_completed")
      );
      await expect.poll(() => api!.proxy.connections()).toBe(0);
      const [samples] = await pool!.query<mysql.RowDataPacket[]>(
        "SELECT requests FROM operational_samples WHERE component='api'"
      );
      expect(samples.some(sample => Number(sample.requests) > 0)).toBe(true);
      expect(api!.providerRequests.length).toBeGreaterThan(0);
      expect(
        api!.providerRequests.every(
          request =>
            request.method === "GET" &&
            request.path === "/v1/balance" &&
            request.authorized
        )
      ).toBe(true);
    }, 15_000);
  }
);
