"""Regression cases for the same-source acceptance evidence gate."""
import contextlib
import copy
import io
import json
import os
import subprocess
import sys
import stat
import tempfile
import unittest
from pathlib import Path
from uuid import UUID
from types import SimpleNamespace
from unittest.mock import patch

from railway_source_convergence import (
    ENVIRONMENT_ID,
    PROJECT_ID,
    SERVICES,
    EvidenceError,
    load_evidence,
    main,
    read_evidence,
    verify,
)

SHA = "a" * 40
EXPECTED = 172


def fixture():
    rows = {}
    for index, (name, service_id) in enumerate(SERVICES.items(), 1):
        rows[name] = {"id": str(UUID(int=index)), "serviceId": service_id,
                      "environmentId": ENVIRONMENT_ID, "meta": {"commitHash": SHA, "branch": "main"},
                      "status": "SUCCESS", "createdAt": "2026-12-21T18:00:00Z",
                      "updatedAt": "2026-12-21T18:01:00Z"}
    before = {"projectId": PROJECT_ID, "environmentId": ENVIRONMENT_ID,
              "observedAt": "2026-12-21T18:02:00Z", "latest": rows}
    after = copy.deepcopy(before)
    before["latest"]["ais-acceptance"]["status"] = "BUILDING"
    after["observedAt"] = "2026-12-21T18:06:00Z"
    after["latest"]["ais-acceptance"]["updatedAt"] = "2026-12-21T18:05:00Z"
    summary = {"runner": "railway-acceptance", "source": SHA, "environment": "production",
               "exitCode": 0, "failures": [], "cause": None,
               "acceptance": {"completed": True, "passed": 172, "skipped": 0,
                              "providerCalls": 0, "failedCheck": None,
                              "database": "real MySQL", "cache": "real Redis"},
               "login": {"passed": True, "sessionIssued": True, "sessionAccepted": True,
                         "registerStatus": 200, "loginStatus": 200, "logoutStatus": 200,
                         "error": None, "cleanup": "deleted (refresh_tokens=1, security_events=0, login_attempts=1, users=1)"},
               "gates": {"login": {"status": "passed", "reason": None}}, "cleanup": {"mysql": "dropped", "redis": "flushed"}}
    return {"before": before, "after": after, "run": {"deploymentId": rows["ais-acceptance"]["id"],
            "startedAt": "2026-12-21T18:03:00Z", "endedAt": "2026-12-21T18:04:00Z", "summary": summary}}


class ConvergenceTest(unittest.TestCase):
    def test_valid(self):
        receipt = verify(fixture(), SHA, EXPECTED)
        self.assertEqual(receipt["acceptancePassed"], 172)
        self.assertFalse(receipt["productionCertified"])

    def reject(self, path, value, code):
        evidence = fixture()
        parent = evidence
        for key in path[:-1]:
            parent = parent[key]
        parent[path[-1]] = value
        with self.assertRaisesRegex(EvidenceError, code):
            verify(evidence, SHA, EXPECTED)

    def test_nil_deployment_id_is_not_an_identity(self):
        evidence = fixture()
        for phase in ("before", "after"):
            evidence[phase]["latest"]["ais-auth"]["id"] = str(UUID(int=0))
        with self.assertRaisesRegex(EvidenceError, "INVALID_DEPLOYMENT_ID"):
            verify(evidence, SHA, EXPECTED)

    def test_old_auth_at_start(self):
        self.reject(("before", "latest", "ais-auth", "meta", "commitHash"), "b" * 40, "SOURCE_MISMATCH")

    def test_auth_queued(self):
        self.reject(("before", "latest", "ais-auth", "status"), "QUEUED", "SERVICE_NOT_SUCCESSFUL")

    def test_auth_replaced_during_run(self):
        self.reject(("after", "latest", "ais-auth", "id"), str(UUID(int=99)), "DEPLOYMENT_CHANGED")

    def test_auth_modified_during_run(self):
        self.reject(("after", "latest", "ais-auth", "updatedAt"), "2026-12-21T18:03:30Z", "DEPENDENCY_CHANGED")

    def test_wrong_scope(self):
        self.reject(("before", "environmentId"), "other", "WRONG_STAGING_SCOPE")

    def test_missing_service(self):
        self.reject(("before", "latest"), {}, "INCOMPLETE_SERVICE_SET")

    def test_late_before_snapshot(self):
        self.reject(("before", "observedAt"), "2026-12-21T18:04:00Z", "ACCEPTANCE_OUTSIDE_OBSERVATIONS")

    def test_old_acceptance(self):
        self.reject(("before", "latest", "ais-acceptance", "status"), "SUCCESS", "ACCEPTANCE_NOT_PENDING")

    def test_other_acceptance_deployment(self):
        self.reject(("run", "deploymentId"), str(UUID(int=99)), "WRONG_ACCEPTANCE_DEPLOYMENT")

    def test_provider_call(self):
        self.reject(("run", "summary", "acceptance", "providerCalls"), 1, "SUITE_FAILED")

    def test_skip(self):
        self.reject(("run", "summary", "acceptance", "skipped"), 1, "SUITE_FAILED")

    def test_cleanup_failed(self):
        self.reject(("run", "summary", "cleanup", "mysql"), "failed", "CLEANUP_FAILED")

    def test_login_gate_cannot_override_journey(self):
        path = ("run", "summary", "login")
        for field, value in [("passed", False), ("sessionIssued", False), ("sessionAccepted", 1),
                             ("registerStatus", 409), ("loginStatus", 401), ("logoutStatus", 500),
                             ("error", "refused"), ("cleanup", "deleted (users=0)"), ("cleanup", "failed: database unavailable")]:
            with self.subTest(field=field):
                self.reject(path + (field,), value, "LOGIN_FAILED")
        self.reject(path, None, "LOGIN_FAILED")
        self.reject(("run", "summary", "gates", "login", "reason"), "refused", "LOGIN_FAILED")

    def test_rejects_normalized_or_truncated_times(self):
        for value in ("2026-12-21T18:03:00+00:60", "2026-12-21T18:03:00.0000009Z",
                      "2026-12-21T18:03:00+00:00:30", "2026-12-21X18:03:00Z"):
            with self.subTest(value=value):
                self.reject(("run", "startedAt"), value, "INVALID_TIME")

    def test_login_failed(self):
        self.reject(("run", "summary", "gates", "login", "status"), "failed", "LOGIN_FAILED")

    def test_boolean_exit_is_not_zero(self):
        self.reject(("run", "summary", "exitCode"), False, "ACCEPTANCE_FAILED")

    def test_each_guarded_field_fails_closed(self):
        """Every acceptance condition must reject on its own, not only in combination."""
        acc = ("after", "latest", "ais-acceptance")
        cases = [
            (("before", "latest", "ais-web", "meta", "branch"), "feature", "SOURCE_MISMATCH"),
            (("run", "summary", "source"), "b" * 40, "WRONG_ACCEPTANCE_SOURCE"),
            (("run", "summary", "runner"), "other", "WRONG_ACCEPTANCE_SOURCE"),
            (("run", "summary", "environment"), "staging", "WRONG_ACCEPTANCE_SOURCE"),
            (("run", "summary", "exitCode"), 1, "ACCEPTANCE_FAILED"),
            (("run", "summary", "failures"), ["x"], "ACCEPTANCE_FAILED"),
            (("run", "summary", "cause"), "boom", "ACCEPTANCE_FAILED"),
            (("run", "summary", "acceptance", "passed"), 0, "SUITE_FAILED"),
            (("run", "summary", "acceptance", "completed"), "true", "SUITE_FAILED"),
            (("run", "summary", "acceptance", "failedCheck"), "login", "SUITE_FAILED"),
            (("run", "summary", "cleanup", "redis"), "kept", "CLEANUP_FAILED"),
            (("run", "endedAt"), "2026-12-21T18:06:30Z", "ACCEPTANCE_OUTSIDE_OBSERVATIONS"),
            (("run", "startedAt"), "2026-12-21T18:04:30Z", "ACCEPTANCE_OUTSIDE_OBSERVATIONS"),
            (("run", "startedAt"), "2026-12-21T18:03:00", "INVALID_TIME"),
            (acc + ("updatedAt",), "2026-12-21T18:03:30Z", "ACCEPTANCE_STATUS_PRECEDES_REPORT"),
            (acc + ("updatedAt",), "2026-12-21T18:07:00Z", "INCONSISTENT_DEPLOYMENT_TIME"),
            (("after", "projectId"), "other", "WRONG_STAGING_SCOPE"),
            (("after", "latest", "ais-web", "serviceId"), "other", "WRONG_DEPLOYMENT_SCOPE"),
            (("after", "latest", "ais-web", "id"), "not-a-uuid", "INVALID_DEPLOYMENT_ID"),
            (("after", "latest", "ais-web", "environmentId"), "other", "WRONG_DEPLOYMENT_SCOPE"),
            (("after", "latest", "ais-web", "createdAt"), "2026-12-21T18:01:30Z", "INCONSISTENT_DEPLOYMENT_TIME"),
        ]
        for path, value, code in cases:
            with self.subTest(path=path, value=value):
                self.reject(path, value, code)

    def test_duplicate_key_cannot_hide_a_failure(self):
        text = json.dumps(fixture()).replace('"exitCode": 0', '"exitCode": 1, "exitCode": 0')
        with self.assertRaisesRegex(EvidenceError, "DUPLICATE_EVIDENCE_KEY"):
            load_evidence(text)

    def test_deep_nesting_is_a_constant_error(self):
        with self.assertRaisesRegex(EvidenceError, "EVIDENCE_TOO_DEEP"):
            load_evidence("[" * 200_000)

    def run_cli(self, text, sha=SHA, expected=EXPECTED):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            path.write_text(text, encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = main(["--evidence", str(path), "--source-sha", sha, "--expected-checks", str(expected)])
        return code, out.getvalue(), err.getvalue()

    def test_cli_passes_valid_evidence(self):
        code, out, _ = self.run_cli(json.dumps(fixture()))
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["verdict"], "SOURCE_CONVERGENCE_EVIDENCE_PASS")

    def test_cli_rejects_with_constant_codes(self):
        dup = json.dumps(fixture()).replace('"exitCode": 0', '"exitCode": 1, "exitCode": 0')
        for text, code_text in [(dup, "DUPLICATE_EVIDENCE_KEY"), ("[" * 200_000, "EVIDENCE_TOO_DEEP"),
                                ("not json", "EVIDENCE_UNREADABLE"), ("{}", "INVALID_EVIDENCE_SHAPE"),
                                ('{"a": ' + "9" * 5000 + "}", "EVIDENCE_UNREADABLE")]:
            with self.subTest(code=code_text):
                code, out, err = self.run_cli(text)
                self.assertEqual(code, 1)
                self.assertEqual(out, "")
                self.assertEqual(err.strip(), code_text)

    def test_cli_rejects_nonregular_evidence_without_blocking(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            paths = [directory]
            if hasattr(os, "mkfifo"):
                fifo = directory / "fifo"
                os.mkfifo(fifo)
                link = directory / "link"
                link.symlink_to(fifo)
                paths.extend([fifo, link])
            if Path("/dev/null").exists():
                paths.append(Path("/dev/null"))
            for path in paths:
                with self.subTest(path=path):
                    result = subprocess.run(
                        [sys.executable, str(Path(__file__).with_name("railway_source_convergence.py")),
                         "--evidence", str(path), "--source-sha", SHA,
                         "--expected-checks", str(EXPECTED)],
                        capture_output=True, text=True, timeout=2,
                    )
                    self.assertEqual((result.returncode, result.stdout, result.stderr.strip()),
                                     (1, "", "EVIDENCE_UNREADABLE"))

    def test_special_path_is_rejected_before_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch("railway_source_convergence.os.open",
                       side_effect=AssertionError("special file opened")):
                with self.assertRaisesRegex(EvidenceError, "EVIDENCE_UNREADABLE"):
                    read_evidence(Path(tmp))

    def test_opened_descriptor_is_checked_after_path_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            path.write_text(json.dumps(fixture()), encoding="utf-8")
            # Substitute a directory descriptor after the regular path check.
            fd = os.open(tmp, os.O_RDONLY)
            with patch("railway_source_convergence.os.open", return_value=fd):
                with self.assertRaisesRegex(EvidenceError, "EVIDENCE_UNREADABLE"):
                    read_evidence(path)
            with self.assertRaises(OSError):
                os.fstat(fd)

    def test_cli_uses_expected_checks_argument(self):
        code, out, err = self.run_cli(json.dumps(fixture()), expected=EXPECTED + 1)
        self.assertEqual((code, out, err.strip()), (1, "", "SUITE_FAILED"))
        evidence = fixture()
        evidence["run"]["summary"]["acceptance"]["passed"] = EXPECTED + 1
        self.assertEqual(self.run_cli(json.dumps(evidence), expected=EXPECTED + 1)[0], 0)

    def test_cli_rejects_oversized_evidence(self):
        code, _, err = self.run_cli(" " * 2_000_001)
        self.assertEqual(code, 1)
        self.assertEqual(err.strip(), "EVIDENCE_TOO_LARGE")

    def test_cli_rejects_growth_after_descriptor_size_check(self):
        # The file becomes oversized between the descriptor check and read.
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            path.write_bytes(b" " * 2_000_001)
            out, err = io.StringIO(), io.StringIO()
            with (patch("railway_source_convergence.os.fstat",
                        return_value=SimpleNamespace(st_mode=stat.S_IFREG, st_size=1)),
                  contextlib.redirect_stdout(out), contextlib.redirect_stderr(err)):
                code = main(["--evidence", str(path), "--source-sha", SHA,
                             "--expected-checks", str(EXPECTED)])
            self.assertEqual((code, out.getvalue(), err.getvalue().strip()),
                             (1, "", "EVIDENCE_TOO_LARGE"))

    def test_requires_source_bound_check_count(self):
        self.reject(("run", "summary", "acceptance", "passed"), 1, "SUITE_FAILED")
        self.reject(("run", "summary", "acceptance", "passed"), 173, "SUITE_FAILED")
        for value in (0, -1, True, None):
            with self.subTest(value=value):
                with self.assertRaisesRegex(EvidenceError, "INVALID_EXPECTED_CHECKS"):
                    verify(fixture(), SHA, value)

    def test_live_services_must_be_proven(self):
        for field in ("database", "cache"):
            for value in (None, "not verified"):
                self.reject(("run", "summary", "acceptance", field), value, "LIVE_SERVICES_NOT_VERIFIED")

    def test_deployment_id_cannot_identify_two_services(self):
        evidence = fixture()
        for name in ("before", "after"):
            latest = evidence[name]["latest"]
            latest["ais-auth"]["id"] = latest["ais-web"]["id"]
        with self.assertRaisesRegex(EvidenceError, "DUPLICATE_DEPLOYMENT_ID"):
            verify(evidence, SHA, EXPECTED)

    def test_timing_must_prove_strict_order(self):
        self.reject(("run", "endedAt"), "2026-12-21T18:03:00Z", "ACCEPTANCE_OUTSIDE_OBSERVATIONS")
        self.reject(("before", "observedAt"), "2026-12-21T18:03:00Z", "ACCEPTANCE_OUTSIDE_OBSERVATIONS")
        evidence = fixture()
        evidence["after"]["observedAt"] = evidence["run"]["endedAt"]
        evidence["after"]["latest"]["ais-acceptance"]["updatedAt"] = evidence["run"]["endedAt"]
        with self.assertRaisesRegex(EvidenceError, "ACCEPTANCE_OUTSIDE_OBSERVATIONS"):
            verify(evidence, SHA, EXPECTED)

    def test_nonstandard_json_numbers_are_rejected(self):
        for token in ("NaN", "Infinity", "-Infinity"):
            code, out, err = self.run_cli('{"value":' + token + '}')
            self.assertEqual((code, out, err.strip()), (1, "", "INVALID_JSON_CONSTANT"))

    def test_overflowed_json_numbers_are_rejected_even_in_unused_fields(self):
        for token in ("1e309", "-1e309", "[0, {\"nested\": 1e999}]"):
            with self.subTest(token=token):
                evidence = json.dumps(fixture())[:-1] + ', "extra": ' + token + '}'
                code, out, err = self.run_cli(evidence)
                self.assertEqual((code, out, err.strip()), (1, "", "NONFINITE_EVIDENCE_NUMBER"))

    def test_finite_json_float_in_unused_field_is_allowed(self):
        evidence = json.dumps(fixture())[:-1] + ', "extra": 1.25}'
        code, out, err = self.run_cli(evidence)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(out)["verdict"], "SOURCE_CONVERGENCE_EVIDENCE_PASS")

    def test_null_git_object_cannot_establish_source(self):
        evidence = fixture()
        null_sha = "0" * 40
        for phase in ("before", "after"):
            for deployment in evidence[phase]["latest"].values():
                deployment["meta"]["commitHash"] = null_sha
        evidence["run"]["summary"]["source"] = null_sha
        with self.assertRaisesRegex(EvidenceError, "INVALID_SOURCE_SHA"):
            verify(evidence, null_sha, EXPECTED)

    def test_invalid_source(self):
        with self.assertRaisesRegex(EvidenceError, "INVALID_SOURCE_SHA"):
            verify(fixture(), "main", EXPECTED)


if __name__ == "__main__":
    unittest.main()
