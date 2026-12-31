# Changelog

## What's Changed in v1.46.0

### Upgrade and operations

- **Database settings.** Before restarting the API or worker, remove an explicit `DB_QUEUE_LIMIT=0` or set a finite value from 1 to 10000. The default is 100 waiting requests per pool. Keep `DB_MAX_IDLE` at or below `DB_POOL_SIZE`. Invalid settings stop startup. See the [connection budget](https://github.com/kafaat/ais-aviation-system/blob/cf6c6725531d9a6d1322fe5d471433747fc1c1d2/docs/operations/database-admission-budget.md).
- **Schema.** Verify the backup and migration history before rollout. Migration 0082 records ticket coupon history using triggers. Migration 0083 adds an attempt token and lease expiry to warehouse exports. Check trigger permissions and verify both migrations on the target database.
- **Refunds.** A lost dispute can send a split refund to finance review even when events arrive out of order. Flagged shares require administrative review. Check the provider record before resuming settlement.
- **Health.** The API can remain ready while authentication is degraded or Redis falls back to process memory. Inspect administrative health and verify login separately. Use `/auth/live` for process liveness and `/auth/health` for database readiness.
- **Acceptance.** Confirm that web, auth, worker, migrator and acceptance services use the same intended source during staging verification. Record login, cleanup and provider isolation. Reporting changes leave CAP-01 partial pending operator evidence.

<!-- ais-release-source: cf6c6725531d9a6d1322fe5d471433747fc1c1d2 -->
<!-- ais-release-notes:start -->

### Features

- feat(refunds): re-apply the late-dispute finance review on top of #448 (c868a393)

### Bug Fixes

- fix(ci): unblock aviation dependency checks (#428) (80552c85)
- fix(ci): refresh Alpine security layers and scan all images (25a234c8)
- fix(ci): preserve executable mode of Docker smoke script (ee8e3f09)
- fix(ci): preserve unconditional production vulnerability gates (e908d3d3)
- fix(reports): retain purchase currencies and local coupon observations (70ea85b3)
- fix(reports): deduplicate void receipts at timestamp precision boundary (571c23fd)
- fix: fence warehouse exports and repair reporting gaps (c0c01b6e)
- fix(refunds): scope refund details to the purchaser's current airline (66bc822b)
- fix(refunds): let personal-account owners cancel and refund on any airline (99a58909)
- fix(deps): clear DOMPurify, cross-spawn and Vite advisories (7ce58431)
- fix(deps): override exceljs unzipper to 0.12.5 for Zip Slip (305103c0)
- fix(ci): fail the Railway acceptance runner closed (ff1689a9)
- fix(ci): bound the acceptance readiness wait and require a complete report (0b20431e)
- fix(refunds): keep self-service refunds off suspended airlines (7c3a3d75)
- fix(refunds): re-check the airline and review flag before an owner resume (5a0dd216)
- fix(refunds): keep review-flagged split shares with the admin (27039284)
- fix(acceptance): bound the cleanup DROP and redact prefixed session ids (278e2a42)
- fix(acceptance): close a timed-out MySQL connection at the socket (df5cfa69)
- fix(refunds): leave a share flagged during an owner's resume to the admin (cc3d5e75)
- fix(refunds): send a split refund found after a lost dispute to finance (5fa357d2)
- fix(refunds): send a split refund event after a lost dispute to finance (f1d0714d)
- fix(db): bound and validate connection pool admission (bd7bc1e2)
- fix(runtime): separate auth liveness and bound background resources (55f50a09)
- fix(health): expose cache degradation and bound auth readiness probe (52d3bbed)
- fix(refunds): retain finance review across event orderings (9b5c74a9)
- fix(acceptance): bound the DROP and CREATE that precede the run (06e62b4c)
- fix(acceptance): bound every admin statement and never queue behind a stall (4085b4f5)
- fix(ci): validate refreshed release proposal against shared main (5e2eb8b8)
- fix(health): keep API ready during auth-only outages (7c509b4e)
- fix(refunds): report a reviewed share's posted refund only while the provider confirms it (59428341)
- fix(pricing): count a busy customer as a bulk error, test no-cache (#433) (d07d60e1)
- fix(refunds): keep the lost-dispute review when another refund conflicts (b926e0b9)
- fix(deps): clear the es-toolkit and parse5 high advisories (a1ba8fd6)
- fix(deps): keep jsdom 24 and pin its parse5 instead (52a466d8)
- fix: report a conflicting refund once under concurrent webhooks (75599a5a)
- fix(refunds): keep a lost-dispute finance review when the provider history is empty (2ad6a178)
- fix(refunds): retain lost-dispute review on corrupt frozen requests (ad3d832d)
- fix(refunds): retain verified refund reversal on corrupt request and format regression tests (e0127d78)
- fix(refunds): bind reconciliation identity and await independent worker receipts (a8269028)
- fix(deps): clear the js-yaml high advisory GHSA-2xrw-5p2q-h55j (cd2ded80)

### Documentation

- docs(reports): record account-level CI blocker and validation limits (62dca70e)
- docs(reports): record completed local CAP-01 verification (1a2cfe5a)
- docs(architecture): regenerate the service catalog for the refund owner checks (5af2c043)
- docs(ci): state the native suite's range on main and where #440's time goes (dd51d740)
- docs(health): regenerate auth readiness dependency catalog (3fc9792d)
- docs(events): refresh split refund producer inventory (1e1aecfb)
- docs(architecture): regenerate the event and service catalogs (0dc24963)

### Maintenance

- chore(deps): bump httpx in /auth-service in the auth-compatible group (5fbefaec)
- chore(deps): bump the contracts-compatible group (b3f4a849)
- chore(ci): bump the actions-compatible group with 4 updates (27038cd9)
- chore(deps): bump the npm-compatible group with 8 updates (d437d381)
- chore(deps): bump the auth-compatible group (4f23f925)
- chore(deps): bump the contracts-compatible group (c3d29166)
- chore(ci): bump github/codeql-action/upload-sarif (93f07922)
- chore(deps): bump the npm-compatible group across 1 directory with 52 updates (a95123a5)
- chore(refunds): restore #448 to the reviewed change on current main (31db3bfe)
- chore(deps): bump the auth-compatible group (2c6c4b34)
- chore(deps): bump the contracts-compatible group (7dd36f5b)
- chore(ci): bump github/codeql-action/upload-sarif (72c81fd6)
- chore(deps): bump the npm-compatible group with 32 updates (afc9555c)
- chore(deps): bump the auth-compatible group (ede599e0)
- chore(deps): bump the contracts-compatible group (e4fc8e64)
- chore(ci): bump codecov/codecov-action (6dbaea90)
- chore(deps): bump the npm-compatible group with 14 updates (cc0b406e)
- chore(deps): drop the @types/node-cron stub (b4a400d8)

### Other Changes

- Merge branch 'main' into dependabot/pip/auth-service/auth-compatible-47884bf3ac (a9ba9f5f)
- Merge branch 'main' into dependabot/pip/scripts/contracts/contracts-compatible-8e1f7253f7 (32172366)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-2d491a600c (666e0365)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-9a5478293e (7eb6ebb5)
- Merge branch 'main' into dependabot/pip/scripts/contracts/contracts-compatible-8e1f7253f7 (7c2f0004)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-2d491a600c (b9fcaaea)
- Merge branch 'main' into dependabot/pip/auth-service/auth-compatible-47884bf3ac (9c39e807)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-9a5478293e (21c5a907)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-9a5478293e (0a703d97)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-2d491a600c (809eda24)
- Merge branch 'main' into dependabot/pip/scripts/contracts/contracts-compatible-8e1f7253f7 (558aa8bf)
- Merge branch 'main' into dependabot/pip/auth-service/auth-compatible-47884bf3ac (de85d7f2)
- Merge remote-tracking branches 'origin/pr/421', 'origin/pr/422', 'origin/pr/423' and 'origin/pr/424' into codex/ais-dependabot-integration (7386735d)
- Merge pull request #429 from kafaat/codex/ais-dependabot-integration (da2deb9b)
- Merge pull request #431 from kafaat/codex/ais-refresh-image-security-base (933c7efb)
- test(refunds): refuse an airline user's refund on a no-airline booking (5956a8a6)
- test(e2e): keep revalidation dates inside one pricing month (c42ece3f)
- Merge #438 (main CI repair) into the runner fix (232b184d)
- Merge #438 (main CI repair) into the refund fix (75770e08)
- Merge pull request #438 from kafaat/fix/base-ci-audit-image-e2e (b5c33187)
- Merge main (#438 merged) into the runner fix (ca1c0596)
- Merge main (#438 merged) into the refund fix (01b92ba7)
- Merge pull request #439 from kafaat/fix/acceptance-runner-fail-closed (f3fbe9dd)
- Merge branch 'main' into dependabot/pip/auth-service/auth-compatible-9b711cf1f8 (ee309c49)
- Merge branch 'main' into dependabot/pip/scripts/contracts/contracts-compatible-288994757d (6e523c26)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-ddab5156e4 (aadc4684)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-99d4af1523 (9d4c799e)
- Merge pull request #434 from kafaat/dependabot/pip/auth-service/auth-compatible-9b711cf1f8 (eccc5647)
- Merge branch 'main' into dependabot/pip/scripts/contracts/contracts-compatible-288994757d (90eda46d)
- Merge pull request #435 from kafaat/dependabot/pip/scripts/contracts/contracts-compatible-288994757d (bd5e27f9)
- Merge branch 'main' into fix/owner-self-refund-any-airline (9ccea74e)
- Merge pull request #440 from kafaat/fix/owner-self-refund-any-airline (62c02d8f)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-ddab5156e4 (b10e821d)
- Merge pull request #436 from kafaat/dependabot/github_actions/actions-compatible-ddab5156e4 (e642b8d3)
- Merge branch 'main' into fix/split-settle-flag-admin-only (93ae38a4)
- test(price-alerts): give the native MySQL cases the budget their setup has (d6936c30)
- Merge pull request #443 from kafaat/fix/split-settle-flag-admin-only (c6dc9c84)
- test(price-alerts): name the repo's testTimeout in the comment (dcfad88d)
- Merge main into test/price-alert-mysql-timeouts (2b438498)
- Merge pull request #447 from kafaat/test/price-alert-mysql-timeouts (3d116985)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-99d4af1523 (4bdb3dea)
- test(refunds): pin the N3 paths that no test caught (08e76924)
- Merge pull request #441 from kafaat/dependabot/npm_and_yarn/npm-compatible-99d4af1523 (97c7dd88)
- Merge branch 'main' into fix/acceptance-runner-followups (fc3f9254)
- style(docs): format database admission settings table (bfa3e7a1)
- Merge pull request #442 from kafaat/fix/acceptance-runner-followups (b365d187)
- test(refunds): pin pending and requires_action refunds after a lost dispute (14e1d4c6)
- test(disputes): pin current ledger read in lock ordering (6981d15c)
- Merge branch 'main' into fix/availability-db-queue-20261220 (729f90eb)
- test(acceptance): pin teardown of a held connection and timeout-only marking (de681be7)
- Merge pull request #444 from kafaat/fix/availability-db-queue-20261220 (62c586e3)
- Merge branch 'main' into fix/acceptance-precreate-ddl-bound (fd70e4fe)
- Merge branch 'main' into fix/split-refund-followups (1a01e65a)
- test(auth): qualify asynchronous liveness dispatch on current main (1dc667fa)
- Merge pull request #451 from kafaat/fix/acceptance-precreate-ddl-bound (800a3b59)
- Merge branch 'main' into fix/split-refund-followups (95cf41da)
- test(refunds): pin the refund-id and lost-only conditions of the late-dispute review (64eddaab)
- Merge branch 'main' into fix/release-proposal-main-ancestor-20261221 (eb98e132)
- Merge branch 'main' into fix/ais-cap01-partial-reports-20261204 (d11da03b)
- Merge branch 'main' into fix/availability-health-20261220 (e9591aa2)
- Merge pull request #448 from kafaat/fix/split-refund-followups (51608fc6)
- Merge branch 'main' into fix/split-refund-late-dispute-review (4ab2f4b8)
- Merge branch 'main' into fix/ais-cap01-partial-reports-20261204 (9874f828)
- Merge branch 'main' into codex/ais-gap-closure-20261209 (077014f2)
- Merge branch 'main' into fix/availability-health-20261220 (763656bd)
- Merge branch 'main' into fix/release-proposal-main-ancestor-20261221 (a3b908e5)
- Merge current main into qualified liveness branch (7e0290a4)
- test(refunds): pin the canceled half of the owner's refunded-amount rule (9df86b35)
- Merge pull request #454 from kafaat/dependabot/pip/scripts/contracts/contracts-compatible-e37e9b77f2 (d94b159f)
- Merge branch 'main' into dependabot/pip/auth-service/auth-compatible-9a332ed79a (27b702bc)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-696e75714c (c11c6549)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-95e4b60550 (bdfc7a15)
- Merge pull request #453 from kafaat/dependabot/pip/auth-service/auth-compatible-9a332ed79a (9e884bd6)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-696e75714c (0f626f8e)
- carrier: merge #432 (9874f828d49e622ecb442e2ad23889808de2139a) (0623b41f)
- carrier: merge #433 (077014f2f79c0e90937bc71ca61d3025cd29e87d) (24ee6fca)
- carrier fix (#433): re-add the warehouse export migration as 0083 (55a60123)
- carrier: merge #445 (7e0290a4272d26f05169161d27479d37dd0db037) (2aa754c6)
- carrier: merge #446 (763656bdcb0341c49b0f2589e75c06f0a9f64363) (36ac20da)
- carrier: merge #452 (a3b908e58312a8bf77f5c14489aa86f8f3ce0de2) (31dbb7b0)
- carrier: merge #450 (9df86b35269acd6a6bc34bd0ff16c4c72eaaa78a) (5dddad95)
- carrier fix (#432, #433): regenerate the service catalog (1f8b91d6)
- Merge pull request #455 from kafaat/dependabot/github_actions/actions-compatible-696e75714c (35d94f26)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-95e4b60550 (d483bc4e)
- Merge pull request #456 from kafaat/dependabot/npm_and_yarn/npm-compatible-95e4b60550 (3eb21285)
- carrier fix (#433): segment persistence must not wait on the caller's row lock (5a78e298)
- Merge main into integration/fix-carrier-20261221 (b1523910)
- Merge pull request #457: carry every open fix PR on current main (#432, #433, #445, #446, #452, #450) (994c8f6b)
- Merge pull request #460 from kafaat/claude/fix-parse5-es-toolkit-advisories (5f7dcb19)
- Merge main (#460 dependency fix) into the split-refund fix (b61b6656)
- Merge pull request #458 from kafaat/claude/split-refund-keep-lost-dispute-marker (5d514464)
- test(refunds): cover conflict reports on reviewed split shares; type conflictingRefundId (1905930b)
- Merge pull request #462 from kafaat/claude/refund-conflict-test-gaps (ef69b64c)
- test(refunds): cover the review notes on split refund conflict reports (98b30bd7)
- Merge pull request #463 from kafaat/claude/refund-conflict-review-notes (fd204000)
- Merge pull request #465: keep a lost-dispute finance review when the provider history is empty (040a8174)
- Merge pull request #469 from kafaat/dependabot/pip/scripts/contracts/contracts-compatible-c4dd2194dd (d2d71f8e)
- Merge branch 'main' into dependabot/pip/auth-service/auth-compatible-5bd75c1173 (b1b5c5c2)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-bbfbebd1b7 (9f7c46c6)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-84aa08a720 (6cf2980a)
- Merge pull request #468 from kafaat/dependabot/pip/auth-service/auth-compatible-5bd75c1173 (069fd031)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-bbfbebd1b7 (383eafaf)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-84aa08a720 (1327f38f)
- Merge pull request #470 from kafaat/dependabot/github_actions/actions-compatible-bbfbebd1b7 (575c2ad2)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-84aa08a720 (2d8908d2)
- Merge pull request #471 from kafaat/dependabot/npm_and_yarn/npm-compatible-84aa08a720 (51313c98)
- style(deps): indent the js-yaml override like its neighbours (bde29b7d)
- Merge pull request #473 from kafaat/fix/js-yaml-ghsa-2xrw (37e13970)
- Merge branch 'main' into chore/drop-types-node-cron (315096a5)
- Merge pull request #472 from kafaat/chore/drop-types-node-cron (cf6c6725)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.45.5...v1.46.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.45.5

<!-- ais-release-source: 39b6b2773c4a998596ebd00f42df81a79370b654 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(ci): forward the trigger execution policy to the acceptance migration child (#425) (49c25d7f)
- fix(ci): create the acceptance database in the collation the trigger policy records (#427) (39b6b277)

### Maintenance

- build(db): verify stored trigger execution context against an explicit policy (8417c1d0)
- build(db): replace a non-null assertion in the migration acceptance fixture (d00746fa)

### Other Changes

- Merge branch 'main' into claude/trigger-execution-context-405 (f7c44ae4)
- Merge branch 'main' into claude/trigger-execution-context-405 (cc9595dc)
- Merge branch 'main' into claude/trigger-execution-context-405 (0489ba62)
- Merge pull request #408 from kafaat/claude/trigger-execution-context-405 (4b54a496)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.45.4...v1.45.5

<!-- ais-release-notes:end -->

---

## What's Changed in v1.45.4

<!-- ais-release-source: 5be98ef7461dafbfd35208ba4f535d2e4656db52 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(audit): enforce purchaser authority and repair passenger and deployment contracts (#407) (5be98ef7)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.45.3...v1.45.4

<!-- ais-release-notes:end -->

---

## What's Changed in v1.45.3

<!-- ais-release-source: 84fabfdd8519e84b67c293b2668665d7d51a5546 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(price-alerts): neutral wording, observation time, daily cap and quiet hours (#416) (266ec554)

### Documentation

- docs(architecture): add C4 context, container and API component diagrams (#414) (398c53fd)
- docs(architecture): add C4 evidence map and correct unverified relationships (#415) (9ecbff72)
- docs(pr-template): add evidence, decisions, not-verified and owner-decision sections (#417) (84fabfdd)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.45.2...v1.45.3

<!-- ais-release-notes:end -->

---

## What's Changed in v1.45.2

<!-- ais-release-source: b3de65c4447d35a8f8b1eef762659adcac88ccb1 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(i18n): resolve region-tagged arabic and add seat plural forms (#409) (b3de65c4)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.45.1...v1.45.2

<!-- ais-release-notes:end -->

---

## What's Changed in v1.45.1

<!-- ais-release-source: 97f5fbf3375102fff420a2e8f404bd2e9f742fbf -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(deps): reconcile npm updates with main and formatter (bcae1b4e)

### Maintenance

- chore(deps): bump the auth-compatible group (4569d3e2)
- chore(deps): bump the contracts-compatible group (39ed33c6)
- chore(ci): bump actions/dependency-review-action (bafc6c84)
- chore(deps): bump the npm-compatible group with 20 updates (a69e15e0)
- chore(deps): bump i18next from 25.10.10 to 26.3.4 (7deb5d51)
- ci: do not treat a stale unpublished release branch as a proposal to refresh (#404) (0897f738)

### Other Changes

- Merge pull request #399 from kafaat/dependabot/pip/auth-service/auth-compatible-e9133e4828 (fa101a0d)
- Merge branch 'main' into dependabot/pip/scripts/contracts/contracts-compatible-0ac459a531 (749554af)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-a5963559a0 (b45d096c)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-283e460a14 (e2eb7241)
- Merge pull request #400 from kafaat/dependabot/pip/scripts/contracts/contracts-compatible-0ac459a531 (ba1e4204)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-a5963559a0 (4c372387)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-283e460a14 (645ead8a)
- Merge branch 'main' into dependabot/github_actions/actions-compatible-a5963559a0 (aa453e7a)
- Merge branch 'main' into dependabot/npm_and_yarn/i18next-26.3.4 (43953aaa)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-283e460a14 (0fed400f)
- Merge pull request #401 from kafaat/dependabot/github_actions/actions-compatible-a5963559a0 (fa0c13d0)
- Merge branch 'main' into dependabot/npm_and_yarn/i18next-26.3.4 (686a7783)
- Batch flight availability reads and enforce database integrity checks (992b9e25)
- Merge pull request #403 from kafaat/dependabot/npm_and_yarn/i18next-26.3.4 (c3b769fc)
- Merge branch 'main' into codex/ais-data-integrity-search-pagination-20261127 (85d75e9d)
- test: preserve booking tenant scope checks with pagination (6ce498e9)
- Merge pull request #405 from kafaat/codex/ais-data-integrity-search-pagination-20261127 (14924821)
- Merge branch 'main' into dependabot/npm_and_yarn/npm-compatible-283e460a14 (4dc198b1)
- Merge pull request #402 from kafaat/dependabot/npm_and_yarn/npm-compatible-283e460a14 (97f5fbf3)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.45.0...v1.45.1

<!-- ais-release-notes:end -->

---

## What's Changed in v1.45.0

<!-- ais-release-source: a7daef05f1fd77daa64de5e2ca9a19ce465b6328 -->
<!-- ais-release-notes:start -->

### Features

- feat(refunds): operator list and in-app resolution for failed servicing refunds (#382, part A) (#396) (a7daef05)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.44.1...v1.45.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.44.1

<!-- ais-release-source: fabda722d6b46f4885f63fbfa724d36c21f32520 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(payments): answer a recorded failed payment only when nothing awaits review (#393) (38abb0d0)

### Maintenance

- ci: ignore a stale unpublished release branch instead of blocking proposals (#395) (fabda722)

### Other Changes

- test(currency): build the import graph's real edges once per worker (#394) (6d95958b)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.44.0...v1.44.1

<!-- ais-release-notes:end -->

---

## What's Changed in v1.44.0

<!-- ais-release-source: b4f1ce4bbe508e7e0a13dadc234607484a1233a2 -->
<!-- ais-release-notes:start -->

### Features

- feat(security): ship Content-Security-Policy-Report-Only bound to the client build (#355) (76288ac)

### Bug Fixes

- fix(reports): exclude superseded FX rates from current report state (1c03e0a)
- fix(ui): payment-return notice from server state and error states for airports, booking and admin reads (review R4, R6) (14ee18b)
- fix(ui): correlate payment-return notice to the returned booking via server checkout state (review R4) (8564b41)
- fix(ui): never render raw error.message in SourceErrorAlert (R6) (82ab850)
- fix(reference): report unavailable airport and airline data sources (d705e19)

### Other Changes

- test(reports): reproduce superseded FX quote classified as current (6fff33e)
- style(tests): keep FX report assertion formatter-stable (707564e)
- Merge pull request #386 from kafaat/chatgpt/fix-report4-superseded-fx-20261117 (603bd82)
- Merge branch 'main' into claude/ui-r4-r6-error-and-payment-return (e5f19e5)
- Merge pull request #387 from kafaat/claude/ui-r4-r6-error-and-payment-return (85d2931)
- Merge branch 'main' into fix/csp-report-only-20261119 (040ab90)
- Merge pull request #388 from kafaat/fix/csp-report-only-20261119 (400a6b8)
- Merge pull request #390 from kafaat/fix/reference-data-source-unavailable-355 (b4f1ce4)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.43.0...v1.44.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.43.0

<!-- ais-release-source: 9e7c7874b1c611d6b5f80ad4be72ccdec119305b -->
<!-- ais-release-notes:start -->

### Features

- feat(currency): operator-entered rates with provenance and a staleness alarm (#319 Wave 1, slice A) (#378) (9e7c7874)

### Other Changes

- test(api-process): make the shared-quota follow-up check window-aware (#384) (d3b38e24)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.42.1...v1.43.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.42.1

<!-- ais-release-source: 681fda6d26098f046bbdc0a343eb7edafcb8c841 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(split-payments): deliver payer requests when a plan is created and allow resending (review R1) (#379) (5815dfce)
- fix(ai-pricing): show the current AI pricing state and let admins switch it off (review R5) (#380) (58a25078)
- fix(refunds): send held upgrade money to settlement review after a single-intent refund (#377) (681fda6d)

### Maintenance

- chore(deps): bump the contracts-compatible group in /scripts/contracts with 6 updates (#372) (ead13fd8)
- chore(deps): bump the auth-compatible group in /auth-service with 2 updates (#371) (32cbc250)
- chore(deps): bump the npm-compatible group across 1 directory with 20 updates (#374) (9f1eb1aa)
- chore(ci): bump actions/cache from 5.1.0 to 6.1.0 (#373) (d1bc20e7)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.42.0...v1.42.1

<!-- ais-release-notes:end -->

---

## What's Changed in v1.42.0

<!-- ais-release-source: 433193fab10ed7ddaf196324165fce84466be118 -->
<!-- ais-release-notes:start -->

### Features

- feat(refunds): refund across the original and upgrade intents (decision 7) (#365) (5e8ab034)

### Performance Improvements

- perf(db): index bookingId on miles transactions, loyalty credit lots and payment receipts (review R7) (#376) (433193fa)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.41.2...v1.42.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.41.2

<!-- ais-release-source: 786c6295628fe9ddba0d9962bf8c5b4faf471a2c -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(a11y): name the date buttons with their visible text (WCAG 2.5.3) (#369) (786c6295)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.41.1...v1.41.2

<!-- ais-release-notes:end -->

---

## What's Changed in v1.41.1

<!-- ais-release-source: 8e96da51f3e9d57afa0987fed9f4961266f723c5 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(server): review R7 hardenings on the server side (#367) (8e96da51)

### Documentation

- docs(currency): record the owner decisions that close Wave 0 (#366) (63696277)
- docs(reports): classify the 99 catalog reports by product scope, owner-approved (#349) (ab7a6a8f)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.41.0...v1.41.1

<!-- ais-release-notes:end -->

---

## What's Changed in v1.41.0

<!-- ais-release-source: e138b142197d7f745711f98d1bc4bf33a09af425 -->
<!-- ais-release-notes:start -->

### Features

- feat(ticketing): suspend coupons while dispute funds are withdrawn (S-08) (#363) (e138b142)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.40.2...v1.41.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.40.2

<!-- ais-release-source: 37a427713c0f4b4a7700af607bcd45f28cae65b3 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(kiosk): bound kiosk sign-in by address and by reference (review R2) (#360) (df70b5e7)
- fix(admin): route booking status changes through the product rules (review R3) (#361) (37a42771)

### Documentation

- docs(remediation): record UI-07 as deferred by owner decision (#357) (1a326c53)
- docs(currency): record the Wave 0 owner decision for multi-currency (#359) (6df1318b)

### Other Changes

- test(acceptance): keep the coupon-close control off the fee-tier boundary (#358) (c2a391eb)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.40.1...v1.40.2

<!-- ais-release-notes:end -->

---

## What's Changed in v1.40.1

<!-- ais-release-source: 7a4c28e31af057860a4e1eb61b7799ae2798dfe0 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(security): answer foreign and missing rows alike with NOT_FOUND (S-28 decision) (#354) (7a4c28e3)

### Other Changes

- test(security): behavioral control matrix for every public mutation family (S-27) (#352) (999c4b2a)
- test(security): cross-tenant isolation sweep on native MySQL (S-28) (#353) (48b54ee6)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.40.0...v1.40.1

<!-- ais-release-notes:end -->

---

## What's Changed in v1.40.0

<!-- ais-release-source: c031245db33410970d07d4a8692fca8d605d66ca -->
<!-- ais-release-notes:start -->

### Features

- feat(audit): record every privileged mutation from the procedure builders (S-21) (#348) (4feaae10)

### Bug Fixes

- fix(offers): refuse an offer that expires between lock and consumption (S-02) (#350) (c031245d)

### Other Changes

- test(ticketing): observe the booking lock between concurrent first ticket reads (S-07) (#347) (41c95cc6)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.39.5...v1.40.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.39.5

<!-- ais-release-source: 1d8c87c4e4d3804a699c2ac25cebc0ab11fb9584 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(bookings): refuse paid cancellation that owes a refund (#341) (1f83d5b4)
- fix(auth): check the account lock before answering a password login (#343) (83aa5268)
- fix(inventory): enforce tenant, waitlist and per-user hold guards (#342) (a6a68ba8)
- fix(auth): rate-limit anonymous OAuth starts and purge expired login states (#344) (38e63a1c)
- fix: sweeper lock order, suspension review and refund cap after a downgrade (#346) (1d8c87c4)

### Maintenance

- chore(ops): require archive copies for section B only in the branch prune script (#340) (38c49cbe)

### Other Changes

- test: strengthen native offer identity and passenger ordering evidence (#339) (189bbe20)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.39.4...v1.39.5

<!-- ais-release-notes:end -->

---

## What's Changed in v1.39.4

<!-- ais-release-source: 933db8e48edbb6bcc6a9b27f9a5b31fa517f1758 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix: close verified review defects and native acceptance gaps (#337) (933db8e4)

### Documentation

- docs(architecture): improvement plan from the sixteen-stage journey benchmark (#328) (30537cd3)

### Other Changes

- test(security): sweep every router procedure against a committed public allowlist (#329) (9d74a546)
- test(ticketing): prove one ticket number under concurrent first reads on native MySQL (#330) (5289926d)
- test: consolidate wave a scenarios, plan errata, hitit study and the branch prune list (#336) (98bca076)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.39.3...v1.39.4

<!-- ais-release-notes:end -->

---

## What's Changed in v1.39.3

<!-- ais-release-source: 8873f9db73aa2391324af7b7a5e5779508089256 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(auth-service): apply Alpine package updates so the auth image passes the security gate (#324) (992b7a3b)
- fix(ci): wait for the web replica before the Railway acceptance probes (#323) (d1924712)

### Documentation

- docs(coverage): record the present-day re-measurement on current main in the closure ledger (#315) (941f86c9)
- docs(coverage): re-bind the closure ledger to the current main source and verify UI-05 (#316) (8d7b251f)
- docs(decisions): adopt the gap-closure decision package of 2026-11-10 (#318) (e652e035)
- docs(decisions): correct decision 6 to the approved multi-currency priority (#320) (1c29db10)
- docs(architecture): multi-currency scope, owner roles and acceptance matrix for #319 (#321) (b9addba2)
- docs(architecture): record the YER default base currency, role authority and the multi-tenant platform ADR (#322) (3786c7b7)

### Other Changes

- test(e2e): migrate the authentication suite to the product as built and retire the currency spec (#314) (61f64b54)
- test: tolerate quota window rollover and give hooks a 60 s budget on the shared CI database (#326) (8873f9db)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.39.2...v1.39.3

<!-- ais-release-notes:end -->

---

## What's Changed in v1.39.2

<!-- ais-release-source: ce07843b480305da66ef72265ef0df90f42b5f84 -->
<!-- ais-release-notes:start -->

### Maintenance

- chore(deps): bump schemathesis (50cc38a7)
- chore(ci): bump the actions-compatible group with 3 updates (#311) (42e99661)
- chore(deps): bump the auth-compatible group in /auth-service with 2 updates (#310) (76fbf8fc)
- chore(deps): bump the npm-compatible group with 71 updates (#312) (ce07843b)

### Other Changes

- test(auth): add private staging credential handshake evidence probe (#307) (fe4dda3c)
- test(acceptance): prove a registered-user login through the deployed web on every staging run (#308) (74a2cf86)
- Merge pull request #309 from kafaat/dependabot/pip/scripts/contracts/contracts-compatible-80f50ae30b (75802e82)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.39.1...v1.39.2

<!-- ais-release-notes:end -->

---

## What's Changed in v1.39.1

<!-- ais-release-source: 465b10d4c1d5d0728b9325c0ed21c7e9bdd02166 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(auth): require explicit validated database connection (f285bc59)
- fix(ops): restore Nginx readiness and native proxy acceptance (#297) (71b88aff)
- fix(metrics): fail closed for missing production scraper credentials (#302) (7609dd34)
- fix(pwa): align installed-app shortcuts with registered routes (#299) (3a34fb64)
- fix(auth): require a verified service credential across Node and FastAPI (#306) (465b10d4)

### Other Changes

- Initial plan (5632609a)
- Merge main into auth database configuration fix for current-base verification (c8d5f7c7)
- Merge main v1.39.0 into auth-service database configuration fix (0f1b7184)
- Merge pull request #303 from kafaat/copilot/fix-auth-require-explicit-db-url (bb57cfed)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.39.0...v1.39.1

<!-- ais-release-notes:end -->

---

## What's Changed in v1.39.0

<!-- ais-release-source: 97bfe08099c28e51665ddf5633c962e4b62f479c -->
<!-- ais-release-notes:start -->

### Features

- feat(ndc): gate servicing actions with a distribution capability matrix (#292) (bd567f72)
- feat(crew): enforce FTL legality as a hard constraint on every assignment path (#293) (0d6f1ada)
- feat(bsp): generate DISH RET, ingest HOT and gate settlement on reconciliation (#295) (6de8fba8)

### Bug Fixes

- fix(servicing): bind exchange consent to the quote version and prove the end-to-end journey (#296) (97bfe080)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.38.0...v1.39.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.38.0

<!-- ais-release-source: 56554f82c9ed593c79a65b7e2978f7e5f10c4366 -->
<!-- ais-release-notes:start -->

### Features

- feat(reports): add scoped HTTP QUERY preview (#286) (fcc32cc)

### Bug Fixes

- fix(ui): connect service navigation and align platform read access (#288) (50a3114)
- fix(currency): preserve minor units and validate cached rate windows (df6d05e)
- fix(pricing): apply target currency exponent at response boundaries (7573b7a)
- fix(currency): preserve the existing display-rate predicate and normalize formatting (4ea3a21)
- fix(currency): revalidate observations after cache and database waits (48a10b1)
- fix(currency): honor observation boundaries and preserve exact conversion (065829d)
- fix(audit): reconcile financial authority, ownership and operational consumers (3aca7f4)
- fix(e2e): retain Chromium sandboxing on hosted Ubuntu runners (409c30c)
- fix(e2e): use installed Chrome sandbox profile on hosted CI (bbd8e19)

### Code Refactoring

- refactor(currency): name decimal scaling factors explicitly (d6a4095)

### Other Changes

- test(currency): cover real SQL selection and response contracts (c5edd22)
- test(currency): add isolated MySQL Redis and HTTP acceptance (061fed5)
- style(currency): apply repository line wrapping (c57fac6)
- style(test): normalize currency contract regression formatting (9a0fd2f)
- style(test): normalize native currency acceptance formatting (49da6f9)
- test(currency): reject observations that expire during cache waits (e004993)
- test(audit): resolve native fixture loading and isolate health probes (28de80d)
- Merge pull request #289 from kafaat/fix/backend-nonsecurity-seven-20261105 (335b8bf)
- Merge branch 'main' into codex/ais-forensic-phase1-20261105 (e2ffb03)
- Merge pull request #290 from kafaat/codex/ais-forensic-phase1-20261105 (56554f8)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.37.1...v1.38.0

<!-- ais-release-notes:end -->

---

## What's Changed in v1.37.1

<!-- ais-release-source: 10a3f5e83bad2d7726841becc15f421d1a5b8727 -->
<!-- ais-release-notes:start -->

### Bug Fixes

- fix(ci): refresh release proposals and verify tag deployment (#282) (146a88d)
- fix: enforce fare and document boundaries and recover client flows (#284) (d68881c)
- fix: close native payment and process acceptance gaps (#285) (10a3f5e)

### Other Changes

- test(ci): gate 38 gap closures and 99 report classifications on evidence (#281) (0eb7bc5)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.37.0...v1.37.1

<!-- ais-release-notes:end -->

---

## What's Changed in v1.37.0

### Features

- Add station-scoped handler coupon receipts and passenger roster-change checks to the departure desk (#261).
- Add a standard-report catalog, owner-scoped saved templates, and durable manual or scheduled CSV, HTML and XML exports with checksums and delivery-state tracking (#266).

### Bug Fixes

- Connect report views and exports to scoped operational and financial sources, reconcile reporting metrics, and preserve filtering, currency and UTC boundaries in generated reports (#263, #265).
- Preserve refresh-token family revocation and MFA state changes across transaction boundaries; strengthen internal-refund, inventory and delivery authority checks (#268).
- Correct stale multi-city quotes, terminal payment states, private client-cache cleanup, report export actions and template recovery, and drain the API and database pool during shutdown (#268).
- Recover isolated Stripe readiness without weakening required health checks; stabilize privacy-worker shutdown, flight-search state and consent recovery (#267, #269, #271).
- Persist cache namespace generations, enforce bounded Redis operations and atomic quota updates, and exclude report records with conflicting ownership before row limits and aggregation (#271).
- Guard booking soft deletion, restoration and exact-ID purging with transactional financial and document checks, and reject invalid crew-expiry evidence (#271).
- Serialize compensation filing with booking purge using the booking's transaction lock, and roll back claim creation when final readback fails (#277).
- Preserve owner-scoped Profile edits during refetch and save completion, prevent late responses from restoring private data after logout or identity changes, and show Notifications read and mutation failures with retry and accessible action labels (#277).

### Security and Dependencies

- Remediate vulnerable dependencies and the authentication image, and enforce dependency audits and HIGH/CRITICAL image-scan gates (#270).
- Update the compatible authentication-service and contract-test dependencies, and pin the updated SARIF, SBOM and PR-size GitHub Actions (#273, #274, #275).

### Database Upgrade

- Apply the committed migrations through the normal deployment migrator before running the upgraded application: `0066_standard_reporting` creates `standard_report_templates` and `standard_report_runs` with their ownership, scheduling and recovery indexes; `0067_cache_namespace_generations` adds the persistent cache-generation authority table (#266, #271).
- Retain the normal backup and migration preflight process. The CI restore evidence exercises a separate MySQL database and does not establish production storage recovery objectives.

### Tests and Maintenance

- Add and publish reporting/export browser evidence, source-bound coverage manifests, and native transaction, credit authority, cache, shutdown and ownership regression checks, including claim-versus-purge locking cases on MySQL 8.0 and 9.7 (#264, #268, #269, #271, #277).
- Isolate Codecov uploads from application tests and authenticate them with GitHub OIDC; derive disjoint `server`, `client` and `shared` LCOV reports, verify their source and artifact identities, and upload each with its matching flag (#276, #277).
- Correct unsupported Codecov configuration fields and refresh the CI action runtimes while preserving the configured coverage targets and acceptance boundaries (#269, #271, #277).
- Report failed authentication image builds and reject missing, empty, malformed or incompatible Trivy JSON reports with explicit Docker validation errors, while retaining all HIGH/CRITICAL scan gates (#278).

### Scope and Acceptance

- The catalog contains 99 report definitions: 36 available from local sources, 35 partial and 28 blocked. The catalog and source-read fixes do not establish missing historical data, recognized revenue, external GDS/interline/ETL acceptance, or physical printer, carrier or bank certification.
- Scoped Codecov upload acceptance and processing must be verified for the released source; a successful PR run or uploader job alone is insufficient. CI/V8 and Codecov aggregate coverage use different counting rules and are not interchangeable.

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.36.0...v1.37.0

---

## What's Changed in v1.36.0

### Features

- Add scoped staff baggage handover grants and receipts, agency credit approval, marketing-carrier seat allotments and local ticket revalidation against issued coupons and funded reservations (#254).
- Extend the departure desk with No Rec and Go Show cases, date-range seat blocks, compatible aircraft-layout reloads, passenger cabin-change quotes, APFAX and meal reports, supervised final closure and recorded off-blocks time (#258, integrated through #254).
- Add a Windows Honeywell station client that routes boarding passes and registered bag tags to distinct local printer shares, keeps durable retry receipts and compares scanner input with the issued payload (#255).
- Improve native mobile booking navigation and carry the operator's identity through passenger search, login, booking review, invoices and payment history. Add independent YE/YER preferences and direct, time-limited SAR exchange observations for secondary display estimates; booking, invoice, Stripe and wallet amounts remain in SAR (#259).

### Bug Fixes

- Separate kiosk sessions, document issuance and requested printing from verified physical output, and add a station pilot label and one documented printer acceptance command (#252, #253).
- Preserve recorded passengers, bags, inventory and financial receipts when an externally confirmed refund conflicts with a closed departure. Block fresh check-in, boarding, seat selection and bag acceptance while that departure refund awaits reconciliation, including on an onward sector or after supervised reopening (#254).
- Allow supervised reopening of a cancelled flight's final closure before recorded OUT; keep attendance and baggage recovery subject to the existing funded reservation and custody rules (#254).
- Reject final closure with unresolved reservation or servicing holds, acquire seat-block locks in a stable order, and refresh station reports before export or printing (#254).
- Await bag-return transaction and passenger-command boundaries while preserving asynchronous rejection behavior, fixing the zero-warning lint gate (#254).
- Preserve native operator-name and logo configuration on all three Docker API replicas (#259).

### Changed

- Retire the optional external Videcom booking entry introduced during this development cycle. Retain the guide as a product reference and keep passenger, agency, ownership and payment journeys within native AIS (#256, #259).

### Tests and Maintenance

- Extend live MySQL/Redis acceptance for baggage handovers, closed-departure recovery, refund admission holds, agency credit, marketing inventory and ticket revalidation. Cover full and partial refund replay and retain the configured payment-settlement coverage thresholds (#254, #258).
- Exercise both station roles through the Windows RAW spooler using disposable file-backed printer ports. These checks do not establish physical printer or airport-reader acceptance (#255).
- Verify the mobile embedded journey through an HTTPS test proxy that forwards actual AIS responses and security headers. Require explicit browser refusal of an unlisted parent origin and successful native navigation from the allowed origin (#259).
- Add bounded, sanitized privacy-worker phase and resource-type diagnostics to investigate intermittent browser-test timeouts. Keep production lifecycle behavior, timeouts, retries and assertions unchanged (#259).
- Replace synthetic test idempotency literals with runtime-generated nonces and suppress only their three historical false-positive fingerprints; retain credential detection and its positive controls (#254).

### Operations and Documentation

- Apply migrations `0064_vrs_local_service_acceptance.sql` and `0065_station_departure_operations.sql` in journal order. Previous-release upgrade and restore checks preserve existing data; the migrations do not invent historical sector scope or physical movement evidence (#254, #258).
- Document station grants, handovers, commercial servicing limits, Honeywell commissioning, operator branding and embedded-search policy. Carrier/provider acknowledgements, live exchange observations, physical devices and dispatch release retain their documented operator acceptance requirements (#254, #255, #258, #259).

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.35.0...v1.36.0

---

## What's Changed in v1.35.0

### Features

- feat(dcs): issue BCBP boarding passes with PDF417 and verify scans (#240) (3e5631e)
- feat: implement gated airline standards readiness (#242) (336efd8)
- feat(aviation): complete local airline servicing and evidence workflows (#243) (3a706dc)
- feat: connect passenger and airline self-service workflows (1db45df)
- feat: complete operational and passenger service journeys (9a76876)
- feat: assign funded passenger extras to their booked sector (#246) (d0710a9)
- feat(booking): add per-sector named fares, eligible passenger extras, codeshare carrier details, and funded baggage allowances in tickets and kiosk reads (#248).
- feat(ibe): preserve passenger counts, return and multi-city searches, promotions and safe login return paths through owned invoice checkout (#250).
- feat(bookings): add rate-limited reference-and-surname itinerary lookup within the deployment's tenant boundary (#250).
- feat(agent): link agencies to tenant-matched owners and provide a session-authenticated browser portal for their own searches, bookings and invoices (#248, #250).
- feat(ibe): add operator branding, allowlisted embedded search and display-currency estimates while retaining the invoice currency (#250).
- feat(dcs): add a tenant-scoped departure desk with check-in controls, boarding, attendance changes and audited command receipts (#247).
- feat(baggage): register physical bags against the exact paid passenger and sector, and recover the original staff receipt after a lost response or same-tab reload (#247, #251).
- feat(passengers): support individual family check-in, passenger/flight document entry, untransmitted APIS drafts and sector-specific special-service requests (#247, #251).

### Bug Fixes

- fix(e2e): invalidate the flight-search cache after inserting a fixture flight (#241) (35d0328)
- fix(payments): separate idempotency keys from trace ids and key every money-moving operation (#239) (4d76c94)
- fix: reconcile scoped extras across invoice edits and refunds (#246) (04e73ce)
- fix(finance): block whole-itinerary cancellation when a coupon has flown, require posted funding for commission approval and reject unverified agency payout settlement (#248).
- fix(reports): align booking, flight and revenue exports with their date/status filters and canonical financial projections (#248).
- fix(checkout): preserve the submitted payload through uncertain booking responses and verify agency ownership and tenant before execution or replay (#250).
- fix(client): cap tRPC batches at the server limit so concurrent booking and allowance reads remain usable (#250).
- fix(dcs): permit deplane and offload after departure time or flight cancellation only while the reservation remains funded and active, retaining seat, tenant and baggage guards (#251).
- fix(dcs): preserve boarding denial across seat release, enforce it during free-seat selection and retain boarded-passenger and physical-bag reconciliation after financial cleanup (#247, #251).

### Tests

- Extend isolated browser and MySQL acceptance journeys for invoice recovery, agency ownership, passenger-sector baggage, departure recovery and report-owner separation (#247, #248, #250, #251).

### Documentation

- Document public lookup, agent portal and embedding configuration, DCS migration and legacy-sector review requirements, and the remaining provider, device and dispatch acceptance boundaries (#247, #250, #251).

### Other Changes

- style: format privacy export browser assertions (c423fbd)
- Merge pull request #244 from kafaat/codex/ais-passenger-and-airline-workflows (26fd19b)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.34.0...v1.35.0

---

## What's Changed in v1.34.0

### Features

- feat: correct AIS pricing, Saudi claim adjudication and operational acceptance gaps (#236) (1b15916)

### Documentation

- docs(research): market gap analysis of AIS against 2024-2026 airline systems (#235) (fa4d609)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.33.5...v1.34.0

---

## What's Changed in v1.33.5

### Bug Fixes

- fix(client): add the missing privacy policy page and remove the dead Stripe webhook service (#232) (3bb3ce2)
- fix(client): show flight times in the airport's local zone with a next-day marker (#231) (f49b61a)
- fix(e2e): pin the fixture flight to 12:00 UTC so its UTC date is its civil day (#234) (109aa69)
- fix(i18n): translate 747 missing keys and split keys reused with conflicting meanings (#230) (64f5cbb)

### Documentation

- docs(runbook): parked pull_request runs on a release proposal must be approved (#229) (31e5761)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.33.4...v1.33.5

---

## What's Changed in v1.33.4

### Bug Fixes

- fix(auth-service): call bcrypt directly instead of through passlib (#227) (80700b8)

### Documentation

- docs(ops): record the isolated worker deployment on the staging environment (#226) (7271a0b)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.33.3...v1.33.4

---

## What's Changed in v1.33.3

### Bug Fixes

- fix(auth): give MFA its own encryption key and gate the metrics endpoint (#222) (ac696e8)
- fix(price-calendar): bucket and bound calendar days in the origin airport's zone (#224) (6e35730)
- fix(search): serve live seat counts and status from cached results, keep delayed flights everywhere (#221) (80f36f8)

### Maintenance

- chore(deps): pin follow-redirects 1.16.2 and qs 6.16.1 for new advisories (#223) (f760a79)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.33.2...v1.33.3

---

## What's Changed in v1.33.2

### Bug Fixes

- fix(value): grant redeemed miles as credit, protect wallet-funded bookings, one voucher per invoice (#214) (0e62d54)
- fix(search): resolve the search day in the origin airport's zone (#215) (bb48cf7)
- fix(auth): enforce account locks, detect refresh reuse, harden MFA and the auth-service boundary (#216) (c458389)
- fix(ops): correct bulk-cargo volume, waitlist priority, crew availability, disruption resolution and delay arithmetic (#217) (8f6cbaf)
- fix(jobs): make background processing recoverable and honest (#219) (ee87813)
- fix(edge): bound request bodies and batches, enforce AI chat caps, hide error details outside development (#220) (fe2d4fc)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.33.1...v1.33.2

---

## What's Changed in v1.33.1

### Bug Fixes

- fix(client): correct loyalty value, super_admin gating and raw i18n keys (#208) (3ca35eb)
- fix(auth): tie identifier-keyed handlers to the caller (#207) (8a08adb)
- fix(payments): cancel on fee-bearing refunds, keep declined invoices open, guard expiry against live checkouts (#209) (20fc53e)
- fix(db): store dates of birth and document expiries as DATETIME (#212) (105dd3c)

### Maintenance

- build(deps): bump certifi from 2026.7.22 to 2026.10.18 in /scripts/contracts (#205) (6b7a42f)
- chore(deps): pin fast-uri 3.x to the patched 3.1.9 (#206) (abd9618)
- ci: gate images on Security Scan, run release checks once, fix auth healthcheck and the pre-commit hook (#211) (d62ab7b)
- ci: do not count an action_required pull_request run as a started check (#213) (70dbd08)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.33.0...v1.33.1

---

## What's Changed in v1.33.0

### Features

- feat(ci): package portable Railway connection template with offline installer (23f6cfa)

### Bug Fixes

- fix(deps): patch zod and body-parser advisories and surface E2E consent failures (#204) (5c36977)

### Maintenance

- ci: adopt scoped read-only Railway connection proof for AIS (#201) (2f0786a)

### Other Changes

- Merge pull request #202: reusable Railway connection template (370ae7c)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.32.4...v1.33.0

---

## What's Changed in v1.32.4

### Bug Fixes

- Validate cached flight search and detail data, restore known date fields, and preserve internal tenant identity (#198).
- Refresh malformed cache entries from the database and reject cached details for a different flight ID (#198).

### Tests

- Verify repeated Redis-backed flight HTTP reads and booking-screen rendering after warming the cache (#198).
- Test hosted-provider handoff, provider failure and missing URL without live payment calls; assert invoices remain unpaid and seats unreserved (#200).

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.32.3...v1.32.4

---

## What's Changed in v1.32.3

### Bug Fixes

- Validate optional passport numbers before ordinary and split checkout, with accessible feedback (#194).
- Restore airport and airline dates from Redis JSON cache without weakening response contracts (#196).

### Tests

- Select calendar dates through the visible control in English and Arabic, including a year boundary (#196).
- Verify repeated reference HTTP reads and reject invalid passports before any booking or payment request.

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.32.2...v1.32.3

---

## What's Changed in v1.32.2

### Bug Fixes

- fix(security): close remaining dependency advisories (e3ca25e)
- fix(security): close remaining dependency advisories (#192) (522b060)

### Other Changes

- Merge released v1.32.1 main into dependency security closure (7db095d)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.32.1...v1.32.2

---

## What's Changed in v1.32.1

### Bug Fixes

- fix(auth): remove unused vulnerable python-jose and sync main (76144a2)
- fix(security): pin transitive DOMPurify to patched 3.4.17 (243e3bb)
- fix(security): remove unused jose and patch DOMPurify (#186) (df4ecf5)

### Maintenance

- build(deps): bump the pip group across 2 directories with 2 updates (a8bf47f)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.32.0...v1.32.1

---

## What's Changed in v1.32.0

### Features

- feat(finance): aggregate existing cash and booking day buckets by month (5586c57)

### Bug Fixes

- fix(finance): share monthly report projection between generation and listing (91baf9a)
- fix(finance): make unverified revenue nullable and declare monthly cash read contract (6b7a73c)
- fix(finance): render live cash reports without fabricating recognition (1e48e16)
- fix(security): remediate Oct 2026 pnpm audit and Docker image vulnerabilities (af37b08)

### Documentation

- docs: record the main ruleset activation (#182) (825d7d1)
- docs(finance): define monthly cash semantics and acceptance limitations (7fce8dd)
- docs(security): format audit evidence without markdown table alignment drift (500742c)

### Maintenance

- ci: surface GitHub's error message when applying the main ruleset fails (#181) (d820737)
- ci: turn off last-push approval in the main ruleset (#183) (0d4a0df)
- chore(ci): temporarily print targeted formatting patch for verification (55661ad)
- chore(ci): remove temporary formatting diagnostics (f8feb39)
- ci(test): allow isolated MySQL acceptance only in disposable test job (fb051ee)
- chore(ci): temporarily expose native-test Prettier diff (08e2b85)
- chore(ci): remove temporary formatting trace and keep scoped MySQL test (4e4be94)
- chore(finance): synchronize PR #184 with merged security fixes (#185) (8c1cc8d)

### Other Changes

- test(finance): reproduce divergent monthly report and list projections (de280a5)
- style(finance): apply CI-produced Prettier formatting for RevenueAccounting.tsx (99dd5f4)
- style(finance): apply CI-produced Prettier formatting for monthly-financial-report-consistency.test.ts (bd6cc43)
- style(finance): apply CI-produced Prettier formatting for revenue-accounting.service.ts (09c7cd6)
- test(finance): add disposable native MySQL monthly cash reconciliation (61d18b6)
- test(finance): count distinct booking and ledger observation days (9e8dcbc)
- style(finance): apply CI Prettier output for native MySQL acceptance (11a75d0)
- Merge pull request #185 from kafaat/codex/ais-security-pnpm-cve-20261021 (8f5f19e)
- Merge pull request #184 from kafaat/codex/ais-monthly-financial-consistency-20261021 (cf07e01)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.31.2...v1.32.0

---

## What's Changed in v1.31.2

### Bug Fixes

- fix: freeze seat capacity at cost ingest; historical gap analysis; ADR 0001 order record of truth (#179) (5342bcb)

### Maintenance

- build(deps): bump urllib3 (b77f254)
- ci: drop a release branch once its version is tagged (#178) (04921be)

### Other Changes

- Merge pull request #175 from kafaat/dependabot/pip/scripts/contracts/pip-2a4a739b48 (a99e64d)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.31.1...v1.31.2

---

## What's Changed in v1.31.1

### Bug Fixes

- fix: pin brace-expansion to patched lines for GHSA-6j4f-fj2g-mc7p (#174) (8c947d7)

### Documentation

- docs: record that ais-acceptance tracks main and its first main-sourced run (#167) (d48a5c7)
- docs: remove inline GITHUB_TOKEN assignment examples from main-protection guidance (#172) (7565068)

### Maintenance

- ci: require the MySQL 9.7 gate leg in the prepared main policy; record the F27 follow-up (#168) (8ab8357)
- ci: propose release version bumps as pull requests and publish from the merged commit (#169) (22cb75d)
- ci: require zero approving reviews on main by operator decision (#170) (ab19081)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.31.0...v1.31.1

---

## What's Changed in v1.31.0

### Maintenance

- ci: run the acceptance suite inside Railway and on MySQL 9.7; add the isolated provider boundary (#166) (5d23f3f)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.30.1...v1.31.0

---

## What's Changed in v1.30.1

### Bug Fixes

- fix: distinguish baggage inventory notes and prove custody guard (c350fe4)

### Other Changes

- Merge pull request #165 from kafaat/codex/baggage-report-verification-20260916 (cc6d9e3)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.30.0...v1.30.1

---

## What's Changed in v1.30.0

### Features

- feat: baggage entitlement consumers, mutation proofs and MySQL acceptance (#164) (45a3d5b)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.29.0...v1.30.0

---

## What's Changed in v1.29.0

### Features

- feat: enforce funded baggage entitlements (#163) (5126357)

### Other Changes

- test: verify refund boundaries and harden deployment secret transport (#162) (b69c5a5)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.28.0...v1.29.0

---

## What's Changed in v1.28.0

### Features

- feat: harden internal refunds, privacy exports and operational evidence (09be0a8)

### Bug Fixes

- fix(ci): retain production bootstrap and isolate browser sessions (1bade10)

### Other Changes

- test: exercise crew history in batch acceptance (e74d4a7)
- Merge pull request #161 from kafaat/codex/project-hardening-20260915 (fe123b4)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.27.3...v1.28.0

---

## What's Changed in v1.27.3

### Bug Fixes

- fix(events): validate pricing loyalty and tenant governance payloads (40bd4d6)
- fix(events): cover operational producers and require registered payloads (e676c87)

### Other Changes

- Merge pull request #160 from kafaat/codex/governance-event-contracts-20260915 (914f4eb)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.27.2...v1.27.3

---

## What's Changed in v1.27.2

### Bug Fixes

- fix(events): validate waitlist and recovery payload contracts (a7938cb)

### Other Changes

- Merge pull request #159 from kafaat/codex/event-payload-closure-20260915 (b4d6ef4)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.27.1...v1.27.2

---

## What's Changed in v1.27.1

### Bug Fixes

- fix(audit): enforce ownership and connect operational workflows (ffef730)
- fix(ci): format generated contracts and catalog at generation time (aec00bb)
- fix(review): preserve itinerary scope and serialize privacy transitions (da16d8f)

### Other Changes

- Merge pull request #158 from kafaat/codex/audit-gap-closure-20260915 (116bd25)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.27.0...v1.27.1

---

## What's Changed in v1.27.0

### Features

- feat(weather): add the aviation weather source adapter (R2-10) (1f17c25)
- feat(oncall): deliver operational alerts and record acknowledgement (R2-09) (c849f6c)
- feat(observability): propagate trace context and record data lineage (R2-08) (d09f3b8)
- feat(irops): add an exact advisory reaccommodation assignment (R2-11) (240bb01)

### Bug Fixes

- fix(openapi): document only the error statuses a route can return (f4831bd)
- fix(r2): close assignment, trace and incident-delivery gaps (3881d6d)

### Documentation

- docs(r2): record why the ONE Record cargo pilot is not started (52aa07e)

### Other Changes

- Merge pull request #157 from kafaat/codex/r2-gap-repairs (d44bc2d)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.26.0...v1.27.0

---

## What's Changed in v1.26.0

### Features

- feat(operations): reconcile supplier hotel fulfillment (R2-04) (122a12b)
- feat(platform): version durable events and add CloudEvents contracts (R2-05) (dae3c00)

### Bug Fixes

- fix(payments): preserve wallet dispute tenant ownership (R2-01) (eea140a)
- fix(release): resume publication without another version commit (R2-02) (3466e7d)
- fix(departure): serialize gate reservations and invalidate stale assignments (R2-03) (c8d2a32)
- fix(aviation): close six blocking defects found reviewing R2-01…R2-07 (e5674d6)
- fix(aviation): close the remaining review findings from R2-01…R2-07 (428a5e9)
- fix(catalog): record the gate router as an rbac consumer (033cd6c)
- fix(labs): give the transport lab workable deadlines and real diagnostics (2a64236)
- fix(labs): kill the lab's process group so a timeout cannot hang the job (5530caf)

### Other Changes

- test(integrations): exercise REST state and provider wire contracts (R2-06) (c52b6b0)
- test(platform): prove TCP faults and killed-worker recovery (R2-07) (0edab63)
- Merge pull request #152 from kafaat/claude/project-exploration-JWCKA (b436716)
- Merge pull request #153 from kafaat/claude/project-exploration-JWCKA (f237008)
- Merge pull request #154 from kafaat/claude/project-exploration-JWCKA (b0c0a4e)
- Merge pull request #155 from kafaat/claude/project-exploration-JWCKA (bce787c)
- Merge pull request #156 from kafaat/claude/project-exploration-JWCKA (42e86b4)
- Merge pull request #151 from kafaat/codex/r2-aviation-components-20260913 (b163aad)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.25.0...v1.26.0

---

## What's Changed in v1.25.0

### Features

- feat(payments): record Stripe dispute evidence from signed webhooks (6daf437)

### Other Changes

- Merge pull request #150 from kafaat/claude/project-exploration-JWCKA (c73f254)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.24.1...v1.25.0

---

## What's Changed in v1.24.1

### Bug Fixes

- fix(audit): cover loyalty and family reconciliation gaps (a7bec7f)

### Other Changes

- Merge pull request #149 from kafaat/codex/remaining-data-acceptance-20260913 (4ac7474)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.24.0...v1.24.1

---

## What's Changed in v1.24.0

### Features

- feat(operations): persist health evidence and expose controlled recovery workflows (a462bfd)

### Bug Fixes

- fix(ci): constrain secret exemptions and check all scripts (4cb9f1c)
- fix(check-in): unify passenger departure state and signed passes (cf762ea)
- fix(inventory): unify waitlist and group booking allocations (649d6b2)
- fix(flights): make operational transitions atomic across itinerary legs (137bf8d)
- fix(finance): resume payer refunds and isolate event consumer effects (97490eb)
- fix(departure): bind documents and seat changes to the active itinerary (61d0cdb)
- fix(recovery): require current crew tail and source evidence at execution (e894bdc)
- fix(loyalty): conserve expiring credits and atomic family transfers (dc70d5c)

### Documentation

- docs(audit): record integration gaps and reproducible evidence (b4fdf54)

### Other Changes

- Merge pull request #147 from kafaat/codex/integration-audit-20260912 (c4638b1)
- test(integration): enforce regression gates and document operational boundaries (13b85bf)
- test(payments): extend sandbox acceptance to captures and payer refunds (563eb1a)
- Merge pull request #148 from kafaat/codex/integration-remediation-20260913 (773e0cd)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.23.0...v1.24.0

---

## What's Changed in v1.23.0

### Features

- feat(retail): bind bookings and NDC offers to persisted fare snapshots (8834541)
- feat(operations): ingest signed flight events and report observed performance (406a270)
- feat(orders): settle paid itinerary exchanges and original-payer refunds (3226822)
- feat(baggage): persist verified custody chains across journey legs (1f7743f)
- feat(recovery): apply operator crew rules and approved inventory recovery (3ba1cad)
- feat(economics): consume closed cost snapshots and maintenance-backed rotations (532a503)
- feat(retail): govern premium discounts and measure persistent experiment cohorts (977c359)
- feat(travel): source emissions and traveler rules and enforce document clearance (b1ce178)

### Bug Fixes

- fix(finance): separate invoices from posted collections and refunds (9903f65)
- fix(irops): persist recovery plans and require execution evidence (169c471)
- fix(agents): bind human price approvals to atomic execution receipts (ec13a84)
- fix(forecasting): evaluate temporal baselines and preserve unknown accuracy (b9b5e6f)

### Maintenance

- ci(security): add a gitleaks config for two synthetic fixture credentials (fe40fba)

### Other Changes

- Merge main into the aviation research patch series (516b7d4)
- Merge pull request #146 from kafaat/aviation-research-patches (97bcd99)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.12...v1.23.0

---

## What's Changed in v1.22.12

### Bug Fixes

- fix(scripts): name-check unique constraints in the schema verifier (748d778)

### Code Refactoring

- refactor(refunds): replace non-null assertions in itinerary and refund paths (a368620)
- refactor: clear the remaining non-null assertions in application code (9fa9b2d)

### Maintenance

- ci(lint): take the warning cap to zero (88d76c1)

### Other Changes

- Merge branch 'claude/backup-digest-and-lint-debt' into claude/non-null-assertions (35cff2d)
- Merge remote-tracking branch 'origin/main' into claude/non-null-assertions (ba609ed)
- Merge pull request #145 from kafaat/claude/non-null-assertions (c0ccad5)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.11...v1.22.12

---

## What's Changed in v1.22.11

### Bug Fixes

- fix(backup): pin the default backup image by digest (3467a1b)
- fix(admin): restore tRPC type checking on six admin pages (8807d74)
- fix(client): type error handlers and list callbacks instead of any (c08ca06)
- fix(services): correct six always-zero row counts hidden by as-any casts (a4c1bdd)
- fix(client): type selected-row state, exposing a broken modify dialog (b8176cf)
- fix(services): type middleware, blobs and query builders; restore a dropped column (afaedb6)
- fix(acceptance): restore async on a forensic check that awaits (99d074b)

### Code Refactoring

- refactor: clear every require-await and unused-symbol warning (b0b6f2c)
- refactor(services): give the cache and queue services real types (58be522)
- refactor: eliminate the last of the explicit any warnings (60c623c)

### Other Changes

- Merge pull request #144 from kafaat/claude/backup-digest-and-lint-debt (7218e93)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.10...v1.22.11

---

## What's Changed in v1.22.10

### Bug Fixes

- fix(backup): harden the production backup Job and let operators size it (87847a1)

### Maintenance

- ci(release): prove the release commit carries no code before pushing (70e993d)
- ci(lint): cap ESLint warnings so the backlog cannot keep growing (92927eb)

### Other Changes

- Merge pull request #143 from kafaat/claude/project-exploration-JWCKA (35b2d19)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.9...v1.22.10

---

## What's Changed in v1.22.9

### Bug Fixes

- fix: isolate financial status polling from mutation quotas (e5f5074)

### Other Changes

- Merge pull request #142 from kafaat/fix/payment-read-rate-limits (5dca17b)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.8...v1.22.9

---

## What's Changed in v1.22.8

### Bug Fixes

- fix: reconcile refund dashboards and exports with posted ledger (43f8d0a)
- fix: start supported read-only refund reporting snapshots (bc912f4)
- fix: let drained API callers exit after rate-limit cleanup (4cad234)

### Other Changes

- Merge pull request #141 from kafaat/fix/refund-reporting-ledger (414b57f)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.7...v1.22.8

---

## What's Changed in v1.22.7

### Bug Fixes

- fix: make split cancellation refunds durable for every payer (354128a)
- fix: route compatibility webhooks through canonical settlement (78caf8e)
- fix: make split refund forensic queries valid on MySQL (c32dc44)

### Other Changes

- Merge pull request #140 from kafaat/fix/split-refund-cancellation (eb30384)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.6...v1.22.7

---

## What's Changed in v1.22.6

### Bug Fixes

- fix: make split checkout and collection lifecycle durable (f074e94)
- fix: surface missing split funding receipts for review (48e563b)

### Other Changes

- Merge pull request #139 from kafaat/fix/split-payment-lifecycle (fa468db)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.5...v1.22.6

---

## What's Changed in v1.22.5

### Bug Fixes

- fix: make historical data reconciliation measurable and read only (0db3b11)
- fix: serialize invoice payment and unpaid NDC servicing (28e596a)
- fix: satisfy invoice closure formatting and import gates (b8dc9b8)
- fix: fit replacement hold identity to the persisted column (0e38644)
- fix: consolidate the NDC settlement import (95fc6b4)

### Other Changes

- test: isolate invoice fixtures from nonexistent booking sentinels (c6f1784)
- Merge pull request #138 from kafaat/fix/sequential-operational-closure (b891130)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.4...v1.22.5

---

## What's Changed in v1.22.4

### Bug Fixes

- fix: close forensic booking and operational integration gaps (45eb18d)
- fix: preserve command response fidelity and validate integration HTTP boundaries (5b913f5)
- fix: reconcile NDC cancellation and refunds across all resources (c37a5d1)

### Other Changes

- Merge pull request #137 from kafaat/fix/forensic-remaining-gaps (2e5cf25)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.3...v1.22.4

---

## What's Changed in v1.22.3

### Bug Fixes

- fix: enforce resource ownership and configured production SMS (a8e02dc)

### Other Changes

- Merge pull request #136 from kafaat/fix/forensic-service-ownership (04fc7a2)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.2...v1.22.3

---

## What's Changed in v1.22.2

### Bug Fixes

- fix: contain production simulations and authorize biometric passengers (3d6e3c8)
- fix(ci): derive preservation expectations from applied migration history (dbf0693)

### Other Changes

- Merge pull request #135 from kafaat/fix/review-production-simulation-boundaries (52fa789)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.1...v1.22.2

---

## What's Changed in v1.22.1

### Bug Fixes

- fix: restore migration and production runtime contracts (8a1dec1)
- fix: enforce tenant boundaries and per-procedure request limits (be56013)
- fix: require MFA and unify revocable session families (006eaab)
- fix: settle verified payments and booking inventory atomically (aeb6084)
- fix: persist operational state and require real delivery acknowledgements (075be79)
- fix: update security dependencies and protect telemetry data (58d31d5)
- fix(api): restore REST and truthful OpenAPI without mutating RPC schemas (1dd1b90)
- fix(payments): align refund locks and guard legacy receipt imports (7e434d0)
- fix(payments): retain unsettled collections for controlled refund review (ccbac5e)
- fix(inventory): read current holds and gate live transaction acceptance (5b45225)
- fix: restore preference defaults and verify cancellation refunds (87a9de9)
- fix(auth): normalize only bare MySQL database URL schemes (59fe16d)
- fix: verify durable database backups through isolated restoration (2921575)
- fix(migrations): reconcile audit changes after adopted main history (76f33ca)

### Maintenance

- ci: scan the tested production runtime image before merge (51e2795)

### Other Changes

- style: satisfy CI formatting for audit remediation (022550f)
- Merge pull request #130 from kafaat/fix/audit-ef2a2db-sequential (b94d8f2)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.22.0...v1.22.1

---

## What's Changed in v1.22.0

### Features

- feat(migrations): adopt an unjournaled database without replaying its schema (0dc23eb)

### Bug Fixes

- fix(migrations): write the adopted journal in one transaction (b0157ac)
- fix(migrations): require a transactional journal before adoption (54f0f0f)
- fix(ci): integrate baseline adoption with verified main (5d3be3e)

### Other Changes

- Merge pull request #131 from kafaat/claude/project-exploration-JWCKA (a5c754f)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.21.2...v1.22.0

---

## What's Changed in v1.21.2

### Bug Fixes

- fix(migrations): reconcile schema and enforce guarded MySQL replay (defb20d)
- fix: remove unused npm from deployed images and scan both targets (4176902)
- fix: patch migration toolchain and exclude deployed installers (540f93c)
- fix(ci): reconcile migration branch with production preflight bootstrap (322632d)
- fix(migrations): stabilize schema fingerprint table order (b139cd1)

### Other Changes

- test(migrations): measure schema snapshot drift (4f97d8d)
- style(migrations): format drift guard (5387205)
- test: fail explicitly when deployed installer commands remain (cb2fa3e)
- test: read JSON installation metadata emitted by pinned pnpm (518342f)
- Merge pull request #129 from kafaat/fix/migration-schema-snapshot-reconciliation-20260909 (b550494)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.21.1...v1.21.2

---

## What's Changed in v1.21.1

### Bug Fixes

- fix(docker): remove unused npm from the runtime image (a044f9e)

### Other Changes

- Merge pull request #134 from kafaat/fix/runtime-image-npm-cves-20260910 (0e08b04)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.21.0...v1.21.1

---

## What's Changed in v1.21.0

### Features

- feat: add production database preflight automation (6b76a0b)
- feat: wrap approved db preflight tool (874c615)

### Bug Fixes

- fix: harden preflight schema inspection (3c6c184)
- fix: ensure preflight entrypoint runs under tsx (61754ae)
- fix: wrap approved production preflight tool (acf87ba)
- fix: harden production preflight wrapper safeguards (af29a86)
- fix: always honor preflight run flag (4c1537a)
- fix: harden approved preflight checkout (fb3a2ce)
- fix(ci): fail preflight reports on incomplete or drifting evidence (56b4445)

### Other Changes

- test: finalize production preflight validation (e8cb049)
- test: finalize approved preflight wrapper flow (bdda9e6)
- test: add preflight context injection guard (8e92bf4)
- test: cover preflight run gate (cfdb79a)
- style: format workflow hardening test (10813f2)
- Merge pull request #132 from kafaat/copilot/setup-copilot-production-checks (18237aa)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.26...v1.21.0

---

## What's Changed in v1.20.26

### Bug Fixes

- fix(docker): patch Alpine runtime packages (ddd2159)

### Other Changes

- Merge pull request #128 from kafaat/fix/docker-image-vulnerabilities-20260909 (92c6236)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.25...v1.20.26

---

## What's Changed in v1.20.25

### Bug Fixes

- fix(tenant): scope booking seat economics reads (8c543d0)
- fix(tenant): bind seat economics router to tenant (f479cf4)

### Other Changes

- test(tenant): guard seat economics tenant boundary (638e517)
- Merge pull request #127 from kafaat/fix/tenant-seat-economics-booking-20260909 (f27f61a)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.24...v1.20.25

---

## What's Changed in v1.20.24

### Bug Fixes

- fix(tenant): fail closed without tenant context (37f0477)

### Other Changes

- test(tenant): require fail-closed helpers (4f8ae3b)
- Merge pull request #126 from kafaat/fix/tenant-seat-economics-boundary-20260909 (750f0b6)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.23...v1.20.24

---

## What's Changed in v1.20.23

### Bug Fixes

- fix(tenant): scope my bookings queries (2f2fef9)

### Maintenance

- chore(ci): apply tenant my-bookings scope slice (3739de3)
- chore(ci): fix tenant slice applicator (201cdd2)

### Other Changes

- Merge pull request #125 from kafaat/fix/tenant-mybookings-scope-20260909 (13de499)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.22...v1.20.23

---

## What's Changed in v1.20.22

### Bug Fixes

- fix(auth): add authenticated route guard (bade7bd)
- fix(auth): protect account-scoped client routes (ca6f3c4)

### Maintenance

- ci(tmp): apply protected route wrappers (a76ad7d)
- chore(ci): remove temporary route applicator (cb4ba36)

### Other Changes

- test(auth): guard account route protection (6f868ba)
- Merge pull request #124 from kafaat/fix/protected-user-routes-20260909 (5db2661)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.21...v1.20.22

---

## What's Changed in v1.20.21

### Bug Fixes

- fix(pwa): keep one service worker authority (3a4aa9f)
- fix(pwa): reference shipped manifest assets (e6ca5fe)

### Other Changes

- test(pwa): guard single service worker authority (802ad86)
- Merge pull request #123 from kafaat/fix/pwa-single-authority-20260909 (7c6945c)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.20...v1.20.21

---

## What's Changed in v1.20.20

### Bug Fixes

- fix(ci): enforce public health probe topology (25ef77e)
- fix(ci): align topology guard with current deployment contract (d9f899d)

### Other Changes

- Merge pull request #121 from kafaat/fix/health-topology-20260909 (19cb2f3)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.19...v1.20.20

---

## What's Changed in v1.20.19

### Bug Fixes

- fix(tenancy): bind booking writes and cancellation to tenant (6daa109)
- fix(tenancy): enforce booking tenant boundary and passenger ownership (1f0560c)

### Maintenance

- ci(production): fail closed on deployment verification (40a20b5)
- ci: format PR120 with repository prettier (86728f1)
- ci(tenancy): retrigger checks after bot formatting (b537482)
- ci(tenancy): establish authoritative verification head (ef2ad42)

### Other Changes

- test(ci): guard production deployment fail-closed contract (7c5727e)
- style(ci): format production deployment contract test (f730cea)
- Merge pull request #119 from kafaat/fix/production-ci-fail-closed-20260908 (759f987)
- test(tenancy): guard booking tenant boundary (3d6acc3)
- style(tenancy): format booking boundary slice (4f9aba0)
- test(tenancy): retrigger booking boundary gates (fe75ed2)
- Merge pull request #120 from kafaat/fix/booking-tenant-boundary-20260908 (2fa2826)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.18...v1.20.19

---

## What's Changed in v1.20.18

### Bug Fixes

- fix(release): skip unconfigured deployment dispatch (adcd5c5)

### Maintenance

- chore(ci): stage release trigger fix (33aae5c)
- chore(ci): remove release trigger helper (29f10eb)

### Other Changes

- test(release): guard optional deployment dispatch (dcec42f)
- Merge pull request #117 from kafaat/fix/release-deployment-trigger-20260908 (7b3993c)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.17...v1.20.18

---

## What's Changed in v1.20.17

### Bug Fixes

- fix(migrations): make Drizzle journal authoritative (b7fdf60)
- fix(ci): align Docker smoke with authoritative migration root (1c5a4d6)

### Maintenance

- chore(migrations): preserve legacy migration archive bytes (e2ea30a)
- chore(ci): temporarily format PR115 with pinned Prettier (11af8e6)
- chore(ci): remove temporary PR115 formatter (1bef350)

### Other Changes

- style(migrations): format journal parity guard (7dd3775)
- style(migrations): apply pinned Prettier output (7f7feac)
- Merge pull request #115 from kafaat/fix/migration-journal-parity-20260908 (ba645d9)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.16...v1.20.17

---

## What's Changed in v1.20.16

### Bug Fixes

- fix(tenancy): make tenant query scope strict by default (8cf5ec3)

### Maintenance

- ci(migrations): test previous-release upgrades (f8b60c8)
- ci: fail closed and pin external actions (#109) (97cf0ae)

### Other Changes

- Merge pull request #108 from kafaat/fix/migration-upgrade-parity-20260908 (4cdb6b4)
- test(tenancy): cover strict default and legacy compatibility (b646734)
- Merge pull request #110 from kafaat/fix/tenant-strict-default-20260908 (719667f)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.15...v1.20.16

---

## What's Changed in v1.20.15

### Bug Fixes

- fix(inventory): make waitlist offers atomic (5dace59)

### Maintenance

- ci: apply waitlist inventory atomicity (2aa2452)
- chore(ci): remove temporary waitlist applicator (490eba4)

### Other Changes

- Merge pull request #107 from kafaat/fix/waitlist-inventory-atomicity-20260908 (51c8323)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.14...v1.20.15

---

## What's Changed in v1.20.14

### Bug Fixes

- fix(inventory): make agent booking creation atomic (#106) (36c05c1)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.13...v1.20.14

---

## What's Changed in v1.20.13

### Bug Fixes

- fix(inventory): make group booking approval atomic (1e96ad2)

### Maintenance

- ci: apply group booking inventory atomicity (4e1ab0c)
- chore(ci): remove temporary group booking applicator (5b24fce)

### Other Changes

- Merge pull request #105 from kafaat/fix/group-booking-inventory-atomicity-20260908 (ce98c4e)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.12...v1.20.13

---

## What's Changed in v1.20.12

### Bug Fixes

- fix(inventory): fail closed on Stripe seat oversell (8e643a1)

### Maintenance

- ci: apply Stripe inventory oversell guard (9ef9bf0)
- chore(ci): remove temporary Stripe inventory applicator (6e43220)

### Other Changes

- Merge pull request #104 from kafaat/fix/stripe-inventory-oversell-guard-20260908 (4aa57b5)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.11...v1.20.12

---

## What's Changed in v1.20.11

### Bug Fixes

- fix(refunds): make local reconciliation atomic (#102) (b01469d)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.10...v1.20.11

---

## What's Changed in v1.20.10

### Bug Fixes

- fix(webhooks): consolidate stripe processing on one authority (#101) (3f54f29)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.9...v1.20.10

---

## What's Changed in v1.20.9

### Bug Fixes

- fix(webhooks): sanitize Stripe signature verification failures (e13056a)

### Maintenance

- ci: apply reviewed legacy webhook salvage (fda7eb6)
- ci: narrow legacy salvage to signature error boundary (ed63362)
- chore: remove temporary legacy salvage workflow (ee3ff57)

### Other Changes

- Merge pull request #100 from kafaat/fix/legacy-salvage-stripe-webhook-20260907 (e8bbed0)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.8...v1.20.9

---

## What's Changed in v1.20.8

### Bug Fixes

- fix(auth): fail closed on weak or missing JWT signing secret (f1f9501)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.7...v1.20.8

---

## What's Changed in v1.20.7

### Bug Fixes

- fix(refunds): bind refund detail reads to authenticated owner (519b35d)
- fix(refunds): pass authenticated actor into detail lookup (ffaec51)

### Maintenance

- chore: apply scoped refund detail authority fix (77cdf76)
- chore: remove failed temporary refund fix workflow (ca7a6a5)

### Other Changes

- test(refunds): guard refund detail ownership boundary (6c7cc09)
- style(refunds): format refund authority regression guard (d214228)
- style(refunds): format refund detail authority service (91b79f7)
- style(refunds): match repository prettier output (41c1824)
- test(refunds): simplify refund detail authority guard (78a9938)
- style(refunds): wrap authority assertion for prettier (3eebd6f)
- Merge pull request #98 from kafaat/fix/refund-detail-ownership-20260907 (49f8076)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.6...v1.20.7

---

## What's Changed in v1.20.6

### Bug Fixes

- fix(refunds): enforce cumulative refund accounting and idempotency (64ec639)
- fix(refunds): recover provider-success retries before balance guard (1704786)

### Maintenance

- chore: add one-shot refund formatter (0c14996)
- chore: remove one-shot refund formatter (ab45388)

### Other Changes

- test(refunds): cover cumulative balance and provider idempotency (1e2e898)
- style(refunds): apply repository prettier (59fec15)
- Merge pull request #96 from kafaat/fix/refund-cumulative-idempotency-20260907 (9f01703)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.5...v1.20.6

---

## What's Changed in v1.20.5

### Bug Fixes

- fix(payments): derive modification checkout amount server-side (24b8bd6)
- fix(client): stop sending modification payment amount (4f5dc25)

### Maintenance

- ci: format self-service security slice once (a2f01a2)
- ci: remove one-time self-service formatter (272825d)

### Other Changes

- security: add scoped self-service capability tokens (b8b53e6)
- security: bind kiosk actions to authenticated capability (9a49d94)
- security: require signed admission and session scopes for bag drop (ae8f0cd)
- test: prove self-service capability isolation (706744e)
- test: lock kiosk and bag-drop authority boundaries (aff70c6)
- style: format bag-drop security boundary (0ccc150)
- style: format self-service boundary tests (284368b)
- style: format self-service capability service (dac7a28)
- style: apply repository formatter to bag-drop boundary (618ad91)
- Merge pull request #94 from kafaat/fix/self-service-capability-boundary-20260907 (a0f06a2)
- test: lock modification checkout price authority (9952049)
- Merge pull request #95 from kafaat/fix/modification-checkout-authority-20260907 (ebdaa7b)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.4...v1.20.5

---

## What's Changed in v1.20.4

### Bug Fixes

- fix(prod): use public liveness probe for container health (32f37fa)
- fix(prod): align compose healthcheck with public liveness probe (5a7ae44)
- fix(prod): use public liveness probe on all API replicas (e1d33d0)

### Maintenance

- ci: add hard production readiness gates (b770c24)

### Other Changes

- style(prod): preserve Prettier formatting for health probe change (91dd4e8)
- test(prod): guard all production healthcheck surfaces (237664e)
- Merge pull request #93 from kafaat/fix/main-production-gates-20260907 (3ad6f86)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.3...v1.20.4

---

## What's Changed in v1.20.3

### Bug Fixes

- fix(security): close auth and financial authority bypasses with regression tests (08f166b)
- fix(security): route booking checkout through provider and format tests (4cbe6a9)

### Maintenance

- build(deps): update dependencies, fix post-deploy CI gate and changelog formatting (#91) (5788af7)

### Other Changes

- test(security): remove one-off preflight and keep regression mocks warning-free (3a49594)
- Merge pull request #92 from kafaat/fix/ais-security-boundaries-20260907 (73f6636)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.2...v1.20.3

---

## What's Changed in v1.20.2

### Bug Fixes

- fix(build): pin pnpm and verify production-only Docker images (7ba8942)
- fix(build): compile frontend in production mode after installing build tools (6b9026d)
- fix(build): resolve PR90 Dockerfile conflict with main v1.20.1 (c91752c)

### Other Changes

- test(build): supply isolated webhook settings for production boot smoke (ce9f3c1)
- style: format build regression test and generated release changelog (923ed90)
- test(docker): consolidate pinning and runtime checks from PR89 (647be14)
- test(docker): distinguish production peers from root development dependencies (be922c7)
- Merge pull request #90 from kafaat/fix/ais-docker-pnpm-20260906 (cd050ce)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.1...v1.20.2

---

## What's Changed in v1.20.1

### Bug Fixes

- fix(docker): pin pnpm from manifest and validate production images before merge (d1903c9)

### Other Changes

- style: format generated v1.20.0 changelog without weakening CI (a6dc74a)
- Merge pull request #89 from kafaat/fix/docker-pnpm-pinning-20260906 (32e6769)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.20.0...v1.20.1

---

## What's Changed in v1.20.0

### Features

- feat(revenue+ai): per-seat economics + AI cost attribution & decision overrides (198cdbc)
- feat(saas): multi-tenancy foundation (Phase 0) + seat-economics/AI-cost dashboard (846e7d3)
- feat(saas): tenant-scope core tables + migration-aware query helpers (Phase 0 step 2) (f4d553d)
- feat(pricing): customer-facing price quote (reference gap-fill) + mapping doc (17384b0)
- feat(boarding-pass): cryptographically signed, offline-verifiable boarding pass (aaf99cd)
- feat(events): transactional outbox — event-driven foundation (Phase 1) (57a1340)
- feat: implement the safe, infra-free batch of remaining gaps (8c9c426)
- feat(ndc): formal ONE Order state machine + lifecycle domain events (6ba7de6)
- feat(events): emit transactional outbox events on payment, refund & ticketing (1f8d311)

### Bug Fixes

- fix(security): enforce tenant isolation on ID-based endpoints + sync docs (1eb6c6e)
- fix(seed): add canonical db:seed script and fix node→tsx invocation (eabb582)
- fix(review): address Copilot findings on outbox, AI usage, price quote, seat economics (acf350b)
- fix(worker): start cron jobs (outbox relay, lock cleanup) in the worker process (1c4f59f)

### Code Refactoring

- refactor(resilience): protect auth-service client with the circuit breaker + tests (bcf57a5)

### Documentation

- docs: add Airline SaaS gap analysis & phased architecture proposal (93318fe)
- docs: add AI agent operations & development ideas (inspired by PilotDeck) (231c090)
- docs: add full-project gap audit (security, data, airline domain, FE/testing/CI) (c399a4f)
- docs: fix markdown escaping of table names in gap audit (0d56d6a)

### Maintenance

- ci: run E2E seed script with tsx so the schema import resolves (93463a3)
- chore: merge main (#80 E2E hardening) into project-exploration branch (16bf543)
- chore: merge main (#80 E2E hardening) into project-exploration branch (aeaa677)
- ci: upgrade semantic PR action to node24-compatible version (d826442)

### Other Changes

- style: apply prettier formatting to CHANGELOG.md (bacb343)
- test(e2e): fix Playwright strict-mode violations in visibility probes (#80) (6e59a32)
- test(ci): run stable e2e smoke coverage in github actions (1adc221)
- test(ci): add dedicated playwright smoke script (a46574e)
- Merge pull request #87 from kafaat/copilot/fix-github-actions-job (dc5c656)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.19.1...v1.20.0

---

## What's Changed in v1.19.1

### Bug Fixes

- fix: critical bug fixes and comprehensive type safety improvements (1fb5014)
- fix: comprehensive review - service bugs, type safety, docs update (a8f4b1e)
- fix: comprehensive service audit - transactions, validation, performance (2880c00)
- fix(lint): resolve remaining require-await warnings (1b6246f)
- fix: deep audit and fix all server/services/ (34 files, 50+ bugs) (8c2d841)
- fix(ci): add Playwright globalTimeout and reduce E2E job timeout (4bd72c1)
- fix(e2e): resolve strict mode violation on password field selector (0d432eb)
- fix(e2e): resolve login button strict mode violation (3 elements) (1fc64e6)
- fix(ci): add auth service to E2E job for login support (3806c46)
- fix(tests): resolve all 19 failing test files (0 failures now) (4d1c5c8)
- fix(e2e): seed test users before E2E tests to fix login timeouts (0008a50)

### Other Changes

- merge: resolve CHANGELOG.md conflict with main (9c83bdb)
- Merge pull request #73 from kafaat/claude/fix-gaps-and-bugs-Tzdte (2e46df2)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.19.0...v1.19.1

---

## What's Changed in v1.19.0

### Critical Security Fixes

- **fix(compensation):** Fix 4 SQL injection vulnerabilities — replaced raw string interpolation with parameterized Drizzle queries
- **fix(wallet):** Fix financial race conditions — switched to SQL-level arithmetic inside transactions to prevent lost updates
- **fix(mobile-auth-v2):** Fix token refresh race condition — wrapped verify-revoke-create flow in database transaction

### Critical Bug Fixes

- **fix(webhooks):** Remove duplicate seat deduction from `payment_intent.succeeded` handler - previously both `checkout.session.completed` and `payment_intent.succeeded` deducted seats, causing flight availability to go negative in race conditions
- **fix(refunds):** Add seat restoration when full refund is processed - neither the webhook handler nor the refund service was restoring seats back to flight availability on full refund/cancellation
- **fix(bookings):** Make `cancelBooking` atomic with database transaction - booking status update and seat restoration were separate DB calls, risking partial failure
- **fix(payments):** Target specific payment record by `transactionId` instead of updating all payment records for a booking via `bookingId`
- **fix(rebooking):** Wrap multi-step rebooking (booking + passengers + ancillaries + seat update) in single database transaction to prevent partial failures and orphan records
- **fix(rebooking):** Fix ancillary pricing copied as 0 during rebooking - now preserves original unit/total prices
- **fix(disruption):** Wrap flight disruption creation in transaction to prevent race conditions between concurrent disruption reports
- **fix(kiosk):** Fix seat assignment race condition - seat availability check and assignment now wrapped in transaction
- **fix(split-payment):** Fix markSplitPaid race condition - split status update, all-paid check, and booking confirmation now atomic in single transaction

### Transaction Safety (14+ services)

- Wrapped multi-step operations in database transactions: irops, crew-assignment, emergency-hotel, eticket, multi-city, price-lock, travel-scenarios, stripe-webhook, idempotency-v2

### Bug Fixes

- **fix(ancillary):** Replace plain `Error` throws with proper `TRPCError` in ancillary services (12 instances)
- **fix(loyalty):** Fix race condition in `processExpiredMiles` - wrap each account's mile expiration in a database transaction with fresh balance reads and SQL-level arithmetic
- **fix(notification):** Replace 9 plain `Error` throws with `TRPCError`, add null check on insert result
- **fix(disruption):** Replace plain `Error` with `TRPCError`, add input validation (type, delayMinutes, newDepartureTime)
- **fix(cancellation-fees):** Add input validation for totalAmount and departureTime, handle unconfirmed bookings
- **fix(dcs):** Add try-catch around 3 JSON.parse calls (cargoZones, cargoDistribution, warnings) with safe fallbacks
- **fix(kiosk):** Add try-catch around JSON.parse for applicableCabinClasses with safe fallback
- **fix(types):** Replace 30+ `any` types with proper types in core infrastructure (errors.ts, correlation.ts, idempotency.service.ts, audit.service.ts, storage.ts)
- **fix(types):** Fix non-null assertions across 15+ service files with proper null checks
- 75+ plain `Error` → `TRPCError` replacements across 20+ service files
- JSON.parse safety with try-catch in 7 files (weight-balance, codeshare, apis, db-optimizer, queue, queue-v2, dcs)

### Performance

- **perf(db):** Fix N+1 query in `getBookingsByUserId` - reduced from N+1 queries to exactly 2 queries using batch passenger fetch with `inArray`

### Features

- **feat(intelligence):** Add Intelligence Kernel (AAIP) - multi-agent autonomous platform with Economics, Fraud, and Operations agents, AI Gateway, and tRPC router with 9 endpoints

### Maintenance

- **refactor:** Fix all `require-await` lint warnings (correlation.ts, intelligence router/kernel, fare-rules, load-planning, notification helpers, stripe-webhook-v2)
- **refactor:** Reduce ESLint warnings from 835 to 233 (0 errors)
- **test:** All 755 tests passing, full build verified (dist/index.js + dist/worker.js)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.18.0...v1.19.0

---

## What's Changed in v1.18.0

### Features

- feat: activate remaining Phase 4 features with admin pages, navigation, and operations guide (8df652d)

### Bug Fixes

- fix(ci): add pre-commit hook and auto-format to prevent recurring Prettier failures (bb7d7fe)

### Other Changes

- Merge remote-tracking branch 'origin/main' into claude/implement-todo-zrBPj (f92512a)
- Merge pull request #70 from kafaat/claude/implement-todo-zrBPj (2c97729)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.17.0...v1.18.0

---

## What's Changed in v1.17.0

### Features

- feat: implement TODO items - payment history, soft delete, security, timeouts, i18n emails (7eb36c5)
- feat: add Arabic translations for Phase 4 pages and improve UI styling (8c0d604)

### Bug Fixes

- fix: complete SLA Dashboard translation updates from background agent (c9d3bbb)
- fix: finalize SLA Dashboard i18n translation updates (2a4903f)
- fix: format SLADashboard and RevenueAccounting with Prettier (47e1525)
- fix(ci): resolve dependency-review error and breaking-changes false positives (bce4e0b)
- fix(lint): resolve 10 lint warnings across client components (4ec4877)

### Maintenance

- ci: retrigger CI pipeline (67f1d38)

### Other Changes

- test: add comprehensive tests for new features (68 tests) (4c2b8b5)
- Fix skip-nav links visible in RTL mode & add flights table docs (2168eff)
- Merge branch 'main' into claude/implement-todo-zrBPj (ab2e0b3)
- style: format CHANGELOG.md with Prettier (d62052e)
- Merge pull request #69 from kafaat/claude/implement-todo-zrBPj (8df6e72)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.16.0...v1.17.0

---

## What's Changed in v1.16.0

### Features

- feat: implement TODO features - flight preview, smart suggestions, form validation, loading states (6762fb7)

### Other Changes

- Merge remote-tracking branch 'origin/main' into claude/implement-todo-zrBPj (a2977c7)
- style: format CHANGELOG.md after merge from main (1e2a2fb)
- Merge pull request #68 from kafaat/claude/implement-todo-zrBPj (c370d25)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.15.0...v1.16.0

---

## What's Changed in v1.15.0

### Features

- feat: add phase 5 schema and competitive analysis roadmap (462c42f)
- feat: add ndc, gds, and codeshare/interline services (b9632f8)
- feat: add emd, fare rules, and seat map services (8896512)
- feat: add phase 5 routers for ndc, gds, codeshare, interline, emd, fares, seats (4013618)
- feat: add i18n keys for phase 5 aviation modules (en/ar) (fa84b59)

### Other Changes

- style: fix prettier formatting for fare-rules and gds services (65054ec)
- frontend running successfully (95079c1)
- Merge remote-tracking branch 'origin/main' into claude/implement-todo-zrBPj (8871df5)
- style: format CHANGELOG.md after merge from main (91422e5)
- Merge pull request #67 from kafaat/claude/implement-todo-zrBPj (9caf74c)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.14.0...v1.15.0

---

## What's Changed in v1.14.0

### Features

- feat: add multi-provider payment gateway with local and regional providers (3d8d588)

### Other Changes

- Add analytics date filters/export, account lockout security, and i18n (965cd7c)
- Merge remote-tracking branch 'origin/main' into claude/implement-todo-zrBPj (7ac0857)
- Fix Prettier formatting for CHANGELOG.md after merge from main (f267a5f)
- Merge pull request #66 from kafaat/claude/implement-todo-zrBPj (c7d9d99)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.13.0...v1.14.0

---

## What's Changed in v1.13.0

### Features

- feat: close competitive gaps with 22 new feature modules (40946f8)

### Bug Fixes

- fix: resolve ESLint errors and format CHANGELOG.md (814b80b)

### Documentation

- docs: update documentation for Phase 4 competitive gap features (1001d1a)

### Other Changes

- Merge remote-tracking branch 'origin/main' into claude/implement-todo-zrBPj (37fba0d)
- Merge pull request #65 from kafaat/claude/implement-todo-zrBPj (9041964)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.12.0...v1.13.0

---

## What's Changed in v1.12.0

### Features

- feat: add live flight tracking, inventory locking, overbooking management, and quick rebooking (dc4981b)
- feat: add admin overbooking management page and fix unused imports (3f0310c)

### Bug Fixes

- fix: rewrite CHANGELOG.md with consistent format and fix version-bump script (f5da47f)
- fix: close critical integration gaps for inventory, rebooking, and overbooking (97399fd)

### Documentation

- docs: add comprehensive system comparison analysis (AR/EN) (0a2f08a)

### Other Changes

- style: apply prettier formatting to OverbookingManagement (2dbc1eb)
- Merge pull request #64 from kafaat/claude/implement-todo-zrBPj (fa25bf1)

**Full Changelog**: https://github.com/kafaat/ais-aviation-system/compare/v1.11.0...v1.12.0

---

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.11.0] - 2026-02-08

### Added

- Sanaa, Aden, and Muscat destinations with airlines and flights (0be56d6)
- Aircraft type models to seed data: A320, A330, A350, B727, B737, B777, B787 (9c26281)
- SeatMap displays aircraft-specific seat layouts (8b47507)
- SeatMap component integrated into booking flow (bad4715)

### Documentation

- Update documentation for new destinations and currencies (cf01410)

**Full Changelog**: [v1.10.1...v1.11.0](https://github.com/kafaat/ais-aviation-system/compare/v1.10.1...v1.11.0)

---

## [1.10.1] - 2026-02-08

### Fixed

- Improve accessibility across all major pages — WCAG compliance (3d7e966)
- Add kubeconfig validation to prevent deploy failures (1fb1a88)
- Auth service not registered (9668b04)

**Full Changelog**: [v1.10.0...v1.10.1](https://github.com/kafaat/ais-aviation-system/compare/v1.10.0...v1.10.1)

---

## [1.10.0] - 2026-02-08

### Added

- FastAPI auth service with password-based authentication (c525250)
  - New `auth-service/` microservice (FastAPI + SQLAlchemy + bcrypt)
  - User registration, login, and password verification endpoints
  - Auth service client for Node.js backend communication
  - Docker Compose integration for all environments
  - Updated Login page with email/password form alongside OAuth

### Fixed

- Resolve non-DB E2E test failures (87d2f90)
- Resolve login 404 by fixing CSP, service worker, and PWA config (d3da166)

### Security

- Upgrade python-jose 3.3.0 → 3.4.0 (CVE-2024-33663, CVE-2024-33664)
- Upgrade python-multipart 0.0.20 → 0.0.22 (CVE-2026-24486)
- Upgrade cryptography 44.0.0 → 44.0.1 (CVE-2024-12797)

**Full Changelog**: [v1.9.0...v1.10.0](https://github.com/kafaat/ais-aviation-system/compare/v1.9.0...v1.10.0)

---

## [1.9.0] - 2026-02-08

### Added

- AI dynamic pricing system with ML demand forecasting, customer segmentation, revenue optimization, and A/B testing (afbe66f)

### Fixed

- Integrate AI pricing with booking flow and add comprehensive tests (57195da)
- Add E2E test support with data-testid attributes and dev login form (953a4b3)

**Full Changelog**: [v1.8.4...v1.9.0](https://github.com/kafaat/ais-aviation-system/compare/v1.8.4...v1.9.0)

---

## [1.8.4] - 2026-02-08

### Fixed

- Address security vulnerabilities and race conditions (bdf1e8e)
- UI fixes — icons, RTL support, accessibility, and dead links (7c11bad)
- Resolve CI lint warnings and Docker build failure (e135804)
- Deep UI audit — critical bugs, RTL, accessibility, and cleanup (9369970)
- Resolve 5 critical middleware bugs found in deep review (96ef1a5)
- Comprehensive backend review — 28 files, security and correctness fixes (ebd4b1e)
- Phase 2 — architecture, integration, and infrastructure deep review (49 files) (9b7bb52)
- Remove stale patchedDependencies from lockfile (2084105)
- Resolve 8 failing test cases across 4 test files (df7b0b8)
- Fix duplicate 'db' variable declaration in flight-status test (e33e840)

**Full Changelog**: [v1.8.3...v1.8.4](https://github.com/kafaat/ais-aviation-system/compare/v1.8.3...v1.8.4)

---

## [1.8.3] - 2026-02-07

### Fixed

- Login button now navigates to dedicated /login page (a6a9475)

**Full Changelog**: [v1.8.2...v1.8.3](https://github.com/kafaat/ais-aviation-system/compare/v1.8.2...v1.8.3)

---

## [1.8.2] - 2026-02-07

### Fixed

- Prevent crash when VITE_OAUTH_PORTAL_URL is not configured (4244894)

### Documentation

- Comprehensive documentation update for all sessions and phases (27b16ac)

**Full Changelog**: [v1.8.1...v1.8.2](https://github.com/kafaat/ais-aviation-system/compare/v1.8.1...v1.8.2)

---

## [1.8.1] - 2026-02-07

### Fixed

- Mock loyalty tests and add missing env vars documentation (ad11c89)
- Prevent Sentry crash with invalid/placeholder DSN values (2de0629)

**Full Changelog**: [v1.8.0...v1.8.1](https://github.com/kafaat/ais-aviation-system/compare/v1.8.0...v1.8.1)

---

## [1.8.0] - 2026-02-07

### Added

- Comprehensive admin, notifications, email, error handling, and security improvements (c039ce9)
- Background job worker (`server/worker.ts` → `dist/worker.js`)
- Inventory lock conversion after payment confirmation
- Price alerts notification delivery (in-app + email)
- Docker `.dockerignore` for optimized builds
- `.env.prod.example` with Docker-specific URLs
- HEALTHCHECK in Dockerfile.prod
- Redis service in docker-compose.prod.yml
- Admin sidebar links for Baggage, Corporate, Travel Agents
- 7 new routes: /baggage, /admin/baggage, /admin/corporate, /admin/travel-agents, /corporate, /corporate/bookings
- 78+ i18n translation keys (Arabic analytics, cancel/modify booking dialogs)
- Queue service: cancellation, refund, and push notification delivery
- Carbon offset calculation with DB-backed airport coordinates

### Fixed

- Seats now deducted from flight availability after Stripe payment
- AccessibilityProvider missing in App.tsx (Home page crash)
- Vite dev server config not resolving (defineConfig function spread)
- `throw new Error()` replaced with `TRPCError` in bookings router
- Currency default changed from USD to SAR in payment service
- E-ticket generation blocked for cancelled/pending bookings
- Group bookings always using economy price (cabinClass now passed)
- Corporate credit calculation Math.abs bug
- Waitlist seat deduction on offer to prevent overbooking
- Travel agent monthly booking limit enforcement
- Split payment server-side amount and expiry validation
- AI chat date comparison (eq → lt) for archiving old conversations
- AI guardrails returning safe:true for warning severity
- Rebooking status eligibility check (only confirmed/pending)
- Stripe webhook path mismatch in nginx.conf
- Disruption queries optimized with SQL WHERE IN
- BaggageStatus.tsx wrong useAuth import source
- JoinWaitlistDialog not passing notification preferences
- DCS aircraft seat validation (totalSeats >= economy + business)

### Changed

- Build script now produces both dist/index.js and dist/worker.js
- `allowNonAppliedPatches` updated to `allowUnusedPatches` in pnpm config
- CI pipeline: build job no longer depends on E2E tests
- family-pool.service imports from main schema.ts instead of loyalty-schema.ts
- AIChatBox demo code corrected: trpc.ai.chat → trpc.aiChat.sendMessage

### Removed

- 4 duplicate schema files (loyalty-schema, flight-status-history-schema, inventory-locks-schema, modification-schema)

**Full Changelog**: [v1.7.2...v1.8.0](https://github.com/kafaat/ais-aviation-system/compare/v1.7.2...v1.8.0)

---

## [1.7.2] - 2026-02-07

### Fixed

- Critical frontend issues — missing providers, routes, and navigation (1f2e14e)
- Critical Phase 1 & 2 bugs — seat deduction, pricing, validation (a01b959)
- Consolidate schema imports and fix demo code router name (7659fdd)
- Phase 3 bugs + Docker configuration fixes (d348b22)
- Worker entry point, inventory locks, price alerts, and prettier (93b7789)
- Complete all remaining issues with i18n, todos, and documentation (9a49d52)
- Replace hardcoded strings with i18n, fix TODOs in MultiCity and email worker (3ff81ff)

### Refactored

- Remove duplicate schema files in favor of main schema.ts (279f443)

**Full Changelog**: [v1.7.1...v1.7.2](https://github.com/kafaat/ais-aviation-system/compare/v1.7.1...v1.7.2)

---

## [1.7.1] - 2026-02-06

### Fixed

- CI pipeline and project issues (b0e7be8)
- Resolve vite config function before spreading in dev server (a6e5ace)

**Full Changelog**: [v1.7.0...v1.7.1](https://github.com/kafaat/ais-aviation-system/compare/v1.7.0...v1.7.1)

---

## [1.7.0] - 2026-02-06

### Added

- Phase 5: AI guardrails, chat UX, and production enhancements (5cda54a)

### Fixed

- Add shamefully-hoist for pnpm to fix E2E server startup (4d4bdf2)
- Use dynamic imports for trpc-openapi to prevent server crash at startup (4ead878)
- Wrap OpenAPI document generation in try/catch (92bf803)
- Make E2E tests non-blocking and wrap OpenAPI middleware in try/catch (474c2ec)

**Full Changelog**: [v1.6.0...v1.7.0](https://github.com/kafaat/ais-aviation-system/compare/v1.6.0...v1.7.0)

---

## [1.6.0] - 2026-02-06

### Added

- Rebooking from previous booking feature (5b73f4b)
- 6 travel scenarios: pricing, validation, auto check-in, sharing, carbon, travel docs (86391d0)
- Phase 3 DCS — Departure Control System (29b11b2)
- Phase 4: payment history and soft delete for bookings (f9d94b8)

### Fixed

- Resolve 5 pre-existing test failures in CI (5f4079d)
- Resolve CI failures: vouchers reserved word and idempotency null check (47e7bf3)
- Rewrite idempotency to check-first approach for MySQL NULL handling (f4bc165)
- Change OAuth server URL from manus.space to localhost (475dafc)

**Full Changelog**: [v1.4.0...v1.6.0](https://github.com/kafaat/ais-aviation-system/compare/v1.4.0...v1.6.0)

---

## [1.4.0] - 2026-02-06

### Added

- Interactive seat map integration into check-in (bb708fb)
- Price lock, meal pre-order, and family mile pooling features (ad8c5e1)
- Digital wallet, enhanced price calendar, and disruption hub (8a448ea)

### Fixed

- Improve test mocks to work without database connection (434ba94)
- Add default value of 1 for numberOfPassengers in bookings table (6b282b7)
- Correct stripeEvents column names in critical-paths tests (0e11ca8)

**Full Changelog**: [v1.3.3...v1.4.0](https://github.com/kafaat/ais-aviation-system/compare/v1.3.3...v1.4.0)

---

## [1.3.3] - 2026-02-05

### Fixed

- Resolve 41 lint warnings across client and server (0708071)
- Update critical-paths.test.ts to use correct schema (a7048f1)
- Update CodeQL to v4 and fix coverage thresholds (4278905)

**Full Changelog**: [v1.3.2...v1.3.3](https://github.com/kafaat/ais-aviation-system/compare/v1.3.2...v1.3.3)

---

## [1.3.2] - 2026-02-05

### Fixed

- Add booking ownership verification to ancillary service endpoints (2181b21)
- Align test fixtures with current database schema (e967302)
- Remove non-existent password field from test user inserts (dba030b)

**Full Changelog**: [v1.3.1...v1.3.2](https://github.com/kafaat/ais-aviation-system/compare/v1.3.1...v1.3.2)

---

## [1.3.1] - 2026-02-05

### Fixed

- Resolve lint errors: duplicate imports and prefer-const (1317f22)
- Resolve gitleaks commit range error in CI (17c1a5d)
- Add --force flag to db:push for non-interactive CI (253dd66)
- Resolve test failures in CI (7d0fc45)

### Documentation

- Update CLAUDE.md with Phase 2 features documentation (9bc474c)

**Full Changelog**: [v1.3.0...v1.3.1](https://github.com/kafaat/ais-aviation-system/compare/v1.3.0...v1.3.1)

---

## [1.3.0] - 2026-02-05

### Added

- Phase 2 components, services, and TypeScript fixes (505ceae)
- Voucher/credits system and Phase 2 features (041ccec)
- Gate management UI and translations (5ee327a)

**Full Changelog**: [v1.2.0...v1.3.0](https://github.com/kafaat/ais-aviation-system/compare/v1.2.0...v1.3.0)

---

## [1.2.0] - 2026-02-05

### Added

- Phase 2 features: advanced aviation system capabilities (ac7ce89)

**Full Changelog**: [v1.1.1...v1.2.0](https://github.com/kafaat/ais-aviation-system/compare/v1.1.1...v1.2.0)

---

## [1.1.1] - 2026-02-05

### Fixed

- Handle repository-dispatch permission issue gracefully (2c3fe3c)
- Resolve duplicate import errors in MyBookings and SearchResults (248c94c)
- Make dependency review optional when Dependency Graph is disabled (f14c385)
- Update lockfile and fix breaking changes check script (6134101)

**Full Changelog**: [v1.1.0...v1.1.1](https://github.com/kafaat/ais-aviation-system/compare/v1.1.0...v1.1.1)

---

## [1.1.0] - 2026-02-05

### Added

- Production-ready improvements: security, monitoring, and testing (e953154)
- Comprehensive CLAUDE.md for AI assistant guidelines (a8e87b6)
- AI chat booking system and enhanced features (804f546)
- Reports dashboard, price calendar, SMS service, loyalty admin (91688a5)
- Favorites, check-in reminders, search history (944814b)
- Advanced features: lazy loading, accessibility, PWA, WebSocket (4dbd34d)

### Fixed

- Update wouter version and fix pnpm lockfile (955aa36)
- Fix TypeScript errors in Stripe services (8495681)
- Fix all 55 TypeScript errors in the codebase (e91b108)

**Full Changelog**: [v1.0.0...v1.1.0](https://github.com/kafaat/ais-aviation-system/compare/v1.1.0-beta...v1.1.0)

---

## [1.0.0] - 2025-10-01

### Added

- Flight search by route and date
- Complete booking flow from search to payment
- Stripe checkout and webhooks integration
- OAuth user authentication
- Admin dashboard for flight and booking management
- Online check-in with seat selection
- React 19 + TypeScript frontend
- Express + tRPC backend
- MySQL/TiDB with Drizzle ORM
- Tailwind CSS + shadcn/ui
- Vite build system
