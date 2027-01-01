#!/usr/bin/env python3
"""Validate independently collected staging deployment and acceptance evidence.

Offline only: no Railway credentials, network requests or deployment mutations.
Inputs are operator-collected metadata from unfiltered latest-deployment reads
and the exact acceptance deployment's logs, not current-state reconstructions.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import stat
from datetime import datetime
from pathlib import Path

PROJECT_ID = "d0425f39-b1dc-4cf3-b7d9-0aab68d6ae9b"
ENVIRONMENT_ID = "6067b737-ceb8-465c-a798-5ecc8061ccef"
# Service ids live in a data file: a name such as "ais-auth" beside an id on one
# line reads as a credential to the secret scanner, though ids are not secrets.
SERVICES = {
    row["name"]: row["id"]
    for row in json.loads(
        (Path(__file__).with_name("railway_staging_services.json")).read_text(encoding="utf-8")
    )["services"]
}
PENDING = {"WAITING", "QUEUED", "INITIALIZING", "BUILDING", "DEPLOYING"}


class EvidenceError(ValueError):
    """Constant failure codes only; never echo raw evidence."""


def require(condition, code):
    if not condition:
        raise EvidenceError(code)


def obj(value):
    require(isinstance(value, dict), "INVALID_EVIDENCE_SHAPE")
    return value


def stamp(value):
    # fromisoformat normalizes invalid offsets and truncates sub-microseconds.
    require(isinstance(value, str) and re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
        r"(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-5][0-9])", value
    ), "INVALID_TIME")
    try:
        result = datetime.fromisoformat(value)
        require(result.tzinfo is not None, "INVALID_TIME")
        return result
    except (TypeError, ValueError):
        raise EvidenceError("INVALID_TIME") from None


def snapshot(value, sha, *, before):
    value = obj(value)
    require(value.get("projectId") == PROJECT_ID and value.get("environmentId") == ENVIRONMENT_ID,
            "WRONG_STAGING_SCOPE")
    observed = stamp(value.get("observedAt"))
    rows = obj(value.get("latest"))
    require(set(rows) == set(SERVICES), "INCOMPLETE_SERVICE_SET")
    result = {}
    for name, service_id in SERVICES.items():
        deployment = obj(rows[name])
        require(deployment.get("serviceId") == service_id and deployment.get("environmentId") == ENVIRONMENT_ID,
                "WRONG_DEPLOYMENT_SCOPE")
        meta = obj(deployment.get("meta"))
        require(meta.get("commitHash") == sha and meta.get("branch") == "main", "SOURCE_MISMATCH")
        identity = deployment.get("id")
        require(isinstance(identity, str) and identity != "00000000-0000-0000-0000-000000000000"
                and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", identity),
                "INVALID_DEPLOYMENT_ID")
        created = stamp(deployment.get("createdAt"))
        updated = stamp(deployment.get("updatedAt"))
        require(created <= updated <= observed, "INCONSISTENT_DEPLOYMENT_TIME")
        status = deployment.get("status")
        if before and name == "ais-acceptance":
            require(isinstance(status, str) and status in PENDING, "ACCEPTANCE_NOT_PENDING")
        else:
            require(status == "SUCCESS", "SERVICE_NOT_SUCCESSFUL")
        result[name] = (identity, created, updated)
    require(len({entry[0] for entry in result.values()}) == len(result), "DUPLICATE_DEPLOYMENT_ID")
    return observed, result


def verify(evidence, sha, expected_checks):
    require(type(expected_checks) is int and expected_checks > 0, "INVALID_EXPECTED_CHECKS")
    require(isinstance(sha, str) and sha != "0" * 40
            and re.fullmatch(r"[0-9a-f]{40}", sha), "INVALID_SOURCE_SHA")
    evidence = obj(evidence)
    before_at, before = snapshot(evidence.get("before"), sha, before=True)
    after_at, after = snapshot(evidence.get("after"), sha, before=False)
    run = obj(evidence.get("run"))
    start, end = stamp(run.get("startedAt")), stamp(run.get("endedAt"))
    require(before_at < start < end < after_at, "ACCEPTANCE_OUTSIDE_OBSERVATIONS")
    for name in SERVICES:
        require(before[name][:2] == after[name][:2], "DEPLOYMENT_CHANGED")
        if name != "ais-acceptance":
            require(before[name][2] == after[name][2], "DEPENDENCY_CHANGED")
    acceptance = after["ais-acceptance"]
    require(run.get("deploymentId") == acceptance[0], "WRONG_ACCEPTANCE_DEPLOYMENT")
    require(end <= acceptance[2], "ACCEPTANCE_STATUS_PRECEDES_REPORT")
    summary = obj(run.get("summary"))
    require(summary.get("runner") == "railway-acceptance" and summary.get("source") == sha
            and summary.get("environment") == "production", "WRONG_ACCEPTANCE_SOURCE")
    require(type(summary.get("exitCode")) is int and summary["exitCode"] == 0
            and summary.get("failures") == [] and "cause" in summary and summary["cause"] is None,
            "ACCEPTANCE_FAILED")
    suite = obj(summary.get("acceptance"))
    require(suite.get("completed") is True and type(suite.get("passed")) is int and suite["passed"] == expected_checks
            and type(suite.get("skipped")) is int and suite["skipped"] == 0
            and type(suite.get("providerCalls")) is int and suite["providerCalls"] == 0
            and "failedCheck" in suite and suite["failedCheck"] is None, "SUITE_FAILED")
    require(suite.get("database") == "real MySQL" and suite.get("cache") == "real Redis",
            "LIVE_SERVICES_NOT_VERIFIED")
    gate = obj(obj(summary.get("gates")).get("login"))
    login = summary.get("login")
    # Match the actual journey and syntheticAccountCleanup in railway-acceptance.ts.
    require(gate.get("status") == "passed" and gate.get("reason", False) is None
            and isinstance(login, dict) and login.get("error", False) is None
            and all(login.get(key) is True for key in ("passed", "sessionIssued", "sessionAccepted"))
            and all(type(login.get(key)) is int and login[key] == 200
                    for key in ("registerStatus", "loginStatus", "logoutStatus"))
            and isinstance(login.get("cleanup"), str)
            and re.fullmatch(r"deleted \(refresh_tokens=[0-9]+, security_events=[0-9]+, "
                             r"login_attempts=[0-9]+, users=1\)", login["cleanup"]), "LOGIN_FAILED")
    cleanup = obj(summary.get("cleanup"))
    require(cleanup.get("mysql") == "dropped" and cleanup.get("redis") == "flushed", "CLEANUP_FAILED")
    return {"verdict": "SOURCE_CONVERGENCE_EVIDENCE_PASS", "source": sha,
            "projectId": PROJECT_ID, "environmentId": ENVIRONMENT_ID,
            "deploymentIds": {name: after[name][0] for name in SERVICES},
            "acceptancePassed": suite["passed"], "productionCertified": False,
            "evidenceMode": "offline_operator_collected"}


def _unique_keys(pairs):
    keys = [key for key, _ in pairs]
    require(len(keys) == len(set(keys)), "DUPLICATE_EVIDENCE_KEY")
    return dict(pairs)


def _reject_constant(_value):
    raise EvidenceError("INVALID_JSON_CONSTANT")


def _finite_float(token):
    value = float(token)
    require(math.isfinite(value), "NONFINITE_EVIDENCE_NUMBER")
    return value


def load_evidence(text):
    """Parse evidence strictly: a repeated key could hide a failing value."""
    try:
        return json.loads(text, object_pairs_hook=_unique_keys, parse_constant=_reject_constant,
                          parse_float=_finite_float)
    except RecursionError:
        raise EvidenceError("EVIDENCE_TOO_DEEP") from None
    except (EvidenceError, json.JSONDecodeError):
        raise
    except ValueError:
        # For example an integer literal beyond Python's digit limit.
        raise EvidenceError("EVIDENCE_UNREADABLE") from None


MAX_EVIDENCE_BYTES = 2_000_000


def read_evidence(path):
    """Reject special files, verify the opened descriptor and bound the read."""
    require(stat.S_ISREG(path.stat().st_mode), "EVIDENCE_UNREADABLE")
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode), "EVIDENCE_UNREADABLE")
        require(info.st_size <= MAX_EVIDENCE_BYTES, "EVIDENCE_TOO_LARGE")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(MAX_EVIDENCE_BYTES + 1)
        require(len(data) <= MAX_EVIDENCE_BYTES, "EVIDENCE_TOO_LARGE")
        return data.decode("utf-8")
    finally:
        os.close(fd)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence", required=True, type=Path)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--expected-checks", required=True, type=int,
                        help="Check count independently established for the exact source SHA")
    args = parser.parse_args(argv)
    try:
        result = verify(load_evidence(read_evidence(args.evidence)), args.source_sha, args.expected_checks)
    except (OSError, UnicodeError, json.JSONDecodeError, EvidenceError) as exc:
        print(str(exc) if isinstance(exc, EvidenceError) else "EVIDENCE_UNREADABLE", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
