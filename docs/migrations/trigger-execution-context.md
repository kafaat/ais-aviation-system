# Financial trigger execution-context verification

## Contract and rollout

`migrate`, `preflight`, `verify`, and `baseline` now require an explicit
`AIS_TRIGGER_POLICY_FILE` when their source/applied/target state contains triggers.
Missing policy is a refusal, not a fallback to the former body-only check.
This is a deliberate compatibility change: install the reviewed policy in each
migration/verifier process before using these commands. No production principal
or production policy is selected by this patch.

The portable SQL-derived contract still checks names, tables, events, timing,
and exact trimmed body hashes. It now also checks `ACTION_ORDER`. The supported
migration grammar allows one trigger per `(table, event, timing)` group, whose
order must be 1; multiple triggers or `FOLLOWS`/`PRECEDES` remain unsupported.

A separate environment policy checks the stored `SQL_MODE`, `DEFINER`,
`CHARACTER_SET_CLIENT`, `COLLATION_CONNECTION`, and `DATABASE_COLLATION` for each
trigger. Mode token order, case, whitespace and duplicate tokens are normalized;
no mode is discarded on the assumption that it is irrelevant. Use concrete mode
tokens rather than aliases whose expansion varies by server version.

```json
{
  "version": 1,
  "triggers": {
    "supplier_event_parent": {
      "sqlMode": "ERROR_FOR_DIVISION_BY_ZERO,IGNORE_SPACE,NO_ENGINE_SUBSTITUTION,NO_ZERO_DATE,NO_ZERO_IN_DATE,ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES",
      "definer": "reviewed_financial_principal@reviewed_host",
      "characterSetClient": "utf8mb4",
      "collationConnection": "utf8mb4_unicode_ci",
      "databaseCollation": "utf8mb4_0900_ai_ci"
    }
  }
}
```

This is a shape example, not an approved deployment policy. Add a reviewed entry
for **each** applicable trigger. At migration 0058 the six names are
`supplier_finance_no_update`, `supplier_finance_no_delete`,
`supplier_profile_initial`, `supplier_profile_identity`,
`supplier_profile_no_delete`, and `supplier_event_parent`.

The same logical financial principal may map to different explicit `user@host`
identities across environments. The policy is keyed by trigger name; it is not a
wildcard allowlist. Do not derive or overwrite expected policy from the database
being inspected. Review stored context against the intended provisioning source.
Timestamps, database namespace, passwords, and authentication plugins are not
trigger execution-context equivalence fields. A locked definer account may be
intentional: login locking alone does not prevent trigger execution.

The current MySQL2 connection enables `IGNORE_SPACE` through its client flags.
The session can therefore differ from the server's global SQL mode even before
an explicit `SET` statement. Policy must describe the stored creation context,
not merely `@@GLOBAL.sql_mode` or the verifier's current mode.

## Migration and baseline behavior

Before DDL, the runner verifies existing triggers against the applicable journal
boundary and policy. Before pending trigger creation it checks the authenticated
migration principal, session mode/character settings, and database collation
against the policy. The immutable SQL omits `DEFINER`, so the migration principal
must already be the intended definer. The verifier can be a different account.

The runner does not change session settings, rewrite SQL history, recreate
triggers, or repair drift. Context-changing migration statements outside the
supported grammar are refused. The existing `SET time_zone` migration remains
supported; this policy does not claim to capture every runtime session setting.

After migration it verifies both structure and stored execution context again.
Baseline checks context before creating its journal and again before committing
journal rows. Any detected mismatch is an error. MySQL trigger DDL has implicit
commits: a future deliberate drop/recreate migration requires its own recovery
design; a transaction wrapper does not make that sequence atomic.

The companion CI integration patch provides a static policy only for disposable
test jobs. Its `root@%` fixture must not become a production default. Production
and staging operators need their own approved policy, environment variable and
readable file/container mount before rollout. The isolated matrix and hosted
pipeline must be run on the integrated source before any merge decision.

## What a passing contract does and does not measure

The command output includes:

```json
{
  "storedExecutionContext": "PASS",
  "effectivePrivileges": "NOT_MEASURED",
  "runtimeBehavior": "NOT_MEASURED"
}
```

These are distinct results. A matching `DEFINER` does not prove that the account
exists or retains required direct grants/default roles. Metadata can remain
identical after a revoke or account deletion. A failed operation with a privilege
error is not proof that its financial business guard executed correctly.

Validate both successful authorized transactions and business rejections with
the intended application caller and definer on an isolated restored database.
For the current lookup guards the definer needs relevant `TRIGGER` and `SELECT`
rights, including `OLD`/`NEW` column reads and referenced-table reads. Effective
rights can depend on default roles and `activate_all_roles_on_login`. A partial
`SHOW GRANTS` parser is not a substitute for that runtime evidence.

Trigger failure rolls back the failing statement on the tested InnoDB tables.
Earlier statements in an explicit transaction may remain pending. The business
transaction must explicitly roll back on failure. The measured native fixture
also observed a previously exercised INSERT continuing within an open
transaction after a revoke; it makes no claim that every operation immediately
loses access on an existing connection.

## Regressions and reproduction

The unit suite is `server/__tests__/trigger-execution-context.test.ts`. It checks
strict policy loading, context drift, environment mapping, creation preflight,
action order, and unsupported context-changing SQL. Existing baseline data and
schema/snapshot regressions remain in their existing suites.

The native fixtures accept only an explicitly disposable loopback MySQL:

```sh
export NODE_ENV=test
export AIS_DISPOSABLE_DATABASE=true
export AIS_REVIEW_DATABASE_URL='mysql://<local-admin>:<local-password>@127.0.0.1:43317/ais_trigger_review'
node --import tsx scripts/db/trigger-context-acceptance.ts /tmp/trigger-context.json
node --import tsx scripts/db/trigger-context-migration-acceptance.ts /tmp/trigger-migrations.json
```

The migration fixture intentionally expects the supplied review lab's
`ais_lab_admin@127.0.0.1` principal, MySQL 8.0 defaults plus MySQL2 `IGNORE_SPACE`,
`utf8mb4_unicode_ci` connection collation and `utf8mb4_0900_ai_ci` database
collation. Provision that synthetic principal locally with sufficient rights to
create/drop fixture databases and users. Do not substitute production credentials.
The semantic fixture generates its own temporary principals and schemas. Both
fixtures clean up owned resources and emit source-file SHA256 hashes.

Native cases cover synthetic same-body SQL-mode, collation and order changes;
the actual six financial source triggers and their positive/negative paths;
revocation, locking, default roles, explicit environment mapping and orphan
definers. These cases do not establish financial loss in AIS production. Separate
restore evidence tests a logical dump roundtrip with the genuine financial SQL,
then changed grants and an absent definer. It is a same-server fixture, not a
production backup, separate-server certification or RPO/RTO test.

Official semantics:

- [CREATE TRIGGER](https://dev.mysql.com/doc/refman/8.0/en/create-trigger.html)
- [INFORMATION_SCHEMA.TRIGGERS](https://dev.mysql.com/doc/refman/8.0/en/information-schema-triggers-table.html)
- [Trigger errors and transaction behavior](https://dev.mysql.com/doc/refman/8.0/en/trigger-syntax.html)
- [Stored object access control](https://dev.mysql.com/doc/refman/8.0/en/stored-objects-security.html)
- [Account locking](https://dev.mysql.com/doc/refman/8.0/en/account-locking.html)
- [Implicit commits](https://dev.mysql.com/doc/refman/8.0/en/implicit-commit.html)
