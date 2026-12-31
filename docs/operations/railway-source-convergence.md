# Staging source-convergence evidence gate

On 21 December 2026 the first acceptance of #453 ran against the old auth
image; it was discarded and repeated after auth converged (issue #103,
comment 7917010658). A successful acceptance summary and a later same-SHA
snapshot alone cannot prove that the correct dependencies served the run.

`scripts/ci/railway_source_convergence.py` is an offline, fail-closed reviewer
check for independently acquired evidence. It does not collect metadata,
redeploy, modify the runner, or certify runtime identity by itself. Use it as
an additional acceptance gate, not a replacement for the existing runtime,
provider-isolation, migration or independent lab gates.

## Evidence acquisition (operator or existing trusted controller)

- Independently establish the intended full main SHA and exact staging project
  and environment IDs. Reject the all-zero Git object ID. Do not copy a SHA
  from an unverified summary.
  Independently establish the complete acceptance check count for that exact
  source SHA; do not derive the expected count from the submitted evidence.
- While the exact acceptance deployment is pending and **before** its process
  begins, read the latest deployment for each of ais-web, ais-auth, ais-worker,
  ais-migrate and ais-acceptance, without a SUCCESS filter. Require the four
  dependencies to be SUCCESS on the intended main SHA. Record the UTC time
  after collecting the snapshot. Reject ambiguous/incomplete provider reads.
- Obtain the start/end times and final RAILWAY_ACCEPTANCE_SUMMARY from the logs
  of that exact acceptance deployment. Do not substitute another run or use
  deployment creation time as process start time. After the run has finished,
  collect the latest deployments again (unfiltered) and record collection time.
  If an autodeploy races the collection, the run remains unaccepted; acquire
  a new complete evidence set under the existing authorized operator process.
- Build the local JSON with `before` and `after` objects, each containing
  `projectId`, `environmentId`, `observedAt` (offset-aware ISO timestamp), and
  `latest` (mapping of the five exact service names to their latest deployment
  records). The allowlisted deployment fields are `id`, `serviceId`,
  `environmentId`, `createdAt`, `updatedAt`, `status`, and `meta` with `branch`
  and `commitHash`. Include `run` containing `deploymentId`, `startedAt`,
  `endedAt`, and `summary` (parsed JSON from the final runner line).
- Keep raw logs and any sensitive metadata private. The validator emits only a
  limited receipt or a constant error code. It does not authenticate the input
  file; independent acquisition and review remain required. Two snapshots
  cannot exclude an unobserved transient rollback or confirm which replica
  answered a particular request. A live controller/runtime-attestation gate
  remains separate; do not mark it implemented based on this verifier.

Run from the repository root:

```sh
python scripts/ci/railway_source_convergence.py --evidence /path/to/evidence.json --source-sha "$EXPECTED_SHA" --expected-checks "$EXPECTED_CHECKS"
python -m unittest discover -s scripts/ci -p 'test_railway_source_convergence.py'
```

Only `SOURCE_CONVERGENCE_EVIDENCE_PASS` establishes that the supplied evidence
meets the offline contract. It does not establish production readiness. An
existing historical run without a contemporaneous before snapshot remains
unverified by this gate even when all five deployments are currently SUCCESS.

Evidence is parsed strictly: a JSON object with a repeated key is rejected
(`DUPLICATE_EVIDENCE_KEY`), because the last value would otherwise win and
could hide a failing field, and nesting deep enough to exhaust the parser is
rejected as `EVIDENCE_TOO_DEEP`. `summary.environment` must be `production`:
that is the name of the Railway environment inside the `ais-aviation-staging`
project, not a production deployment.

The validator requires the exact independently established check count, explicit
real MySQL and real Redis results, distinct deployment identities, strictly
ordered snapshots and a positive-duration run. Non-standard JSON constants
(NaN and Infinity) and numeric overflow to non-finite floats (e.g. `1e309`)
are rejected at every nesting level, including otherwise unused fields. If the expected count or timestamp precision
is unavailable, do not accept the evidence.

Retain the complete login journey in the summary. A passed gate must agree
with successful registration, login, session issuance and acceptance, logout,
and the runner's cleanup record showing exactly one synthetic user removed.
Use RFC 3339 timestamps with uppercase T and Z or an explicit numeric offset,
seconds, and up to six fractional digits. Do not truncate finer evidence.

The evidence input must resolve to a regular file. The CLI checks the opened
file descriptor and reads at most 2,000,001 bytes, rejecting input beyond
2,000,000 bytes even if its reported size changes after opening. Named pipes,
directories and device files are refused; no acceptance receipt is emitted.
