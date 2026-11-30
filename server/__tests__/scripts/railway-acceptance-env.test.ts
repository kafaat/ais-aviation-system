import { describe, expect, it } from "vitest";
import { migrationChildEnv } from "../../../scripts/ci/railway-acceptance-env";

const url =
  "mysql://acceptance:plainword@mysql.railway.internal:3306/ais_acceptance_test";

describe("railway acceptance migration child environment", () => {
  it("hands the migrator only the test mode, log level and target database", () => {
    expect(migrationChildEnv(url, {})).toEqual({
      NODE_ENV: "test",
      LOG_LEVEL: "warn",
      DATABASE_URL: url,
    });
  });

  it("forwards the operator's trigger execution policy path", () => {
    expect(
      migrationChildEnv(url, {
        AIS_TRIGGER_POLICY_FILE:
          "scripts/ci/fixtures/trigger-policy.mysql-root.json",
        DATABASE_URL: "mysql://should-not-leak",
        SOME_SECRET: "never-forwarded",
      })
    ).toEqual({
      NODE_ENV: "test",
      LOG_LEVEL: "warn",
      DATABASE_URL: url,
      AIS_TRIGGER_POLICY_FILE:
        "scripts/ci/fixtures/trigger-policy.mysql-root.json",
    });
  });

  it("treats an empty policy variable as unset so the migrator still refuses explicitly", () => {
    expect(
      migrationChildEnv(url, { AIS_TRIGGER_POLICY_FILE: "   " })
    ).not.toHaveProperty("AIS_TRIGGER_POLICY_FILE");
  });
});
