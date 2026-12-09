# AIS reporting gap closure — 9 December 2026

## Scope and provenance

This change continues the implementation work in #410, #411 and #412 from
`933c7efbed638104b30646274b651f7b32851bb5` (the merged #431). It does not close
those issues in full. Draft #432 remains a separate change and is not included.

The associated machine-readable receipt records source hashes and local checks.
All final test runs use an isolated `pnpm install --frozen-lockfile
--ignore-scripts` installation. All 143 direct dependency ranges were checked;
there are zero mismatches. The lockfile itself is unchanged.

## Repairs

### Operations dashboard — #412

The latest evidence lookup uses one SQL statement for all applicable registered
sources. Each UNION ALL branch reads at most one row, preserving database
collation, NULL-safe tenant equality and registry order. Receipt ties use the
highest row ID. Sources without evidence remain visible.

Tests cover 1, 8 and 64 sources, missing evidence, collation, tenant isolation
and timestamp ties. This proves bounded returned rows and one database round
trip; it is not a native database latency or query-plan measurement.

### Analytics aggregation — #412

Flight occupancy keeps the existing flight eligibility, booking-state and date
rules, then aggregates the per-flight result in SQL. Cancellation counts share
the booking aggregate. Ancillary distinct booking counts share the existing
funded, active ancillary aggregate.

The 275-flight fixture previously returned 277 rows over three reads and now
returns two rows over two reads, with the same KPI values. This row-transfer
result does not imply a measured latency improvement. Decimal-string driver
values, multi-segment bookings, independent period bounds and empty cohorts
remain covered.

### Customer segmentation — #412

Rule-content fingerprints select the profile cache. Bookkeeping changes do not
invalidate it, while changed rules do. Updating a definition also persists its
segment type.

Bulk processing fixes an upper user-ID boundary, reads pages of at most 100 IDs
and evaluates at most five profiles concurrently. Each short customer
transaction locks the user, checks the current rule snapshot under a shared
definition lock and replaces active memberships. Stale calculations retry at
most three times. Missing customers and failed persistence cannot be cached as
successful membership updates.

Cache hits also reconcile durable membership, including an A-to-B-to-A rule
cycle. Obsolete memberships remain as inactive rows. Atomic count updates cover
both historical and current segment IDs so a failed recount can be retried.

The bulk pass shares its initial rule snapshot but deliberately revalidates
rules per customer. There is no one-rule-query-per-pass claim. Each customer's
existing full booking-history query remains unchanged.

### Warehouse export attempts — #411, W1

New exports start pending. A conditional update assigns a UUID token and a
15-minute lease using database time. The heartbeat can extend only the current,
unexpired attempt. Completion, failure and renewal all check the row ID,
processing status, token and unexpired database lease.

Content, checksum, record count, size and completed status publish in one
conditional update. A late worker cannot overwrite or fail its successor's
artifact. A concurrent caller returns the current job rather than starting a
second exporter. Request-key reuse checks the owner, type and format; retries
retain the stored date range. Lineage exceptions cannot invalidate a published
artifact. Attempt fields are not exposed through export metadata.

Migration `0082_warehouse_export_attempts.sql` adds two nullable columns only.
It has not been applied to a live database. Legacy processing rows without an
attempt token are deliberately not reclaimed. Rollout requires draining old
writers and reconciling those rows before enabling takeover.

The owner already approved snapshot-first execution in
[#411's decision](https://github.com/kafaat/ais-aviation-system/issues/411#issuecomment-7257096718).
This wave implements W1. It does not implement or accept the W2 snapshot, W3
change feed, W4 interface or W5 external acceptance.

### FK/CHECK contract representation — #410

Snapshot and live-schema readers represent ordered foreign-key columns,
referenced columns, actions, CHECK expressions and enforcement state. They fail
closed on incomplete or unsupported metadata. Empty existing fingerprints stay
stable. Constraint additions, changes and removals are still rejected by the
migration data-compatibility gate, including new tables.

This enables representation and drift detection. It does not authorize or
apply referential enforcement, choose deletion policy or certify legacy data.

## Local verification

| Area                                        |  Files | Passing tests |
| ------------------------------------------- | -----: | ------------: |
| Dashboard                                   |      1 |            10 |
| Analytics and period/evidence behavior      |      4 |            32 |
| Segmentation                                |      2 |            52 |
| Warehouse attempt/bounds/scheduler behavior |      3 |            29 |
| Schema, migration preservation and journal  |      6 |            97 |
| Existing chat recovery and cleanup          |      2 |            14 |
| **Total, unique tests**                     | **18** |       **234** |

There are 72 new regressions. None of the 234 tests are skipped. The chat tests
verify an existing main-branch fix; chat archiving was not reimplemented.

`pnpm check:scripts`, ESLint with zero warnings, Prettier on all 12 changed
TypeScript files, and `git diff --check` passed. Full application `pnpm check`
was attempted with the exact dependencies but was killed with exit 137 at
3072 MiB and 2560 MiB heap settings. This is a resource-blocked check, not a
typecheck pass. Earlier success using a reused dependency tree is supplemental
and does not qualify the exact lockfile. Hosted CI must resolve this gate.

Independent agents reviewed analytics, segmentation, the warehouse attempt
logic and the schema contract. Missing-customer and recount-recovery findings
were repaired and reviewed again. No remaining blocking source finding was
reported within these slices.

The database tests use synthetic relational SQLite fixtures or controlled
database/cache I/O. Some fixtures execute real Drizzle SQL with explicit dialect
adaptation. They do not prove native MySQL locking, isolation, migration replay,
CHECK normalization, Redis integration or multiple-process acceptance.

## Integration and remaining acceptance gates

1. Obtain a successful application typecheck and required hosted CI checks on
   the final PR head. A draft PR and local regressions are not merge acceptance.
2. Resolve migration ordering with draft #432 before combining the branches:
   both started from the same migration history and use ordinal 0082. Regenerate
   from the chosen merged history, then repeat snapshot/journal/native checks.
3. Replay the additive migration on the required native MySQL versions and
   qualify simultaneous attempts, expired leases, rule locking and counters.
4. Drain legacy export writers and reconcile unowned processing jobs during a
   separately approved rollout. No live migration or deployment occurred here.
5. Continue #411 W2–W5 using the already approved independent contracts. Feed
   acceptance still requires complete change capture and a defined consumer.
6. #410 still needs orphan/cross-tenant data audit, deletion policy and native
   evidence before enforcement. #412 retains index measurement/removal, payment
   orchestration extraction and helper/dependency cleanup work.

## Report corrections from current records

- #431 is merged. #432 is still an independent draft; its historical tests are
  not fresh execution evidence for this change.
- #411 already has the owner's execution decision. No repeat decision is needed.
- The owner-attestation portion of #103 was completed for its recorded source
  and scope; it must not be relabeled pending or generalized to this new head.
- GitHub issues #112 and #113 are closed. #103 and #279 retain broader acceptance
  obligations; a green local suite does not close every finding.
- A current read of `ais-aviation-staging` showed all eight services offline.
  Its environment is named `production`, but belongs to the staging project.
  Zero recent failed deployments is not evidence that the services are healthy.
  No live acceptance run was performed.
