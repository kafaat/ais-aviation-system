"""Regression cases for the same-source acceptance evidence gate."""
import contextlib
import copy
import io
import json
import tempfile
import unittest
from pathlib import Path
from uuid import UUID

from railway_source_convergence import (
    ENVIRONMENT_ID,
    PROJECT_ID,
    SERVICES,
    EvidenceError,
    load_evidence,
    main,
    verify,
)

SHA = "a" * 40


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
                              "providerCalls": 0, "failedCheck": None},
               "gates": {"login": {"status": "passed"}}, "cleanup": {"mysql": "dropped", "redis": "flushed"}}
    return {"before": before, "after": after, "run": {"deploymentId": rows["ais-acceptance"]["id"],
            "startedAt": "2026-12-21T18:03:00Z", "endedAt": "2026-12-21T18:04:00Z", "summary": summary}}


class ConvergenceTest(unittest.TestCase):
    def test_valid(self):
        receipt = verify(fixture(), SHA)
        self.assertEqual(receipt["acceptancePassed"], 172)
        self.assertFalse(receipt["productionCertified"])

    def reject(self, path, value, code):
        evidence = fixture()
        parent = evidence
        for key in path[:-1]:
            parent = parent[key]
        parent[path[-1]] = value
        with self.assertRaisesRegex(EvidenceError, code):
            verify(evidence, SHA)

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

    def test_one_deployment_cannot_witness_two_services(self):
        evidence = fixture()
        for moment in ("before", "after"):
            rows = evidence[moment]["latest"]
            rows["ais-auth"]["id"] = rows["ais-acceptance"]["id"]
        with self.assertRaisesRegex(EvidenceError, "DUPLICATE_DEPLOYMENT_ID"):
            verify(evidence, SHA)

    def test_nonfinite_json_is_not_a_valid_evidence_document(self):
        for literal in ("NaN", "Infinity", "-Infinity"):
            with self.subTest(literal=literal):
                text = json.dumps(fixture())[:-1] + ', "extra": ' + literal + '}'
                code, out, err = self.run_cli(text)
                self.assertEqual((code, out, err.strip()), (1, "", "NONFINITE_EVIDENCE_NUMBER"))

    def test_duplicate_key_cannot_hide_a_failure(self):
        text = json.dumps(fixture()).replace('"exitCode": 0', '"exitCode": 1, "exitCode": 0')
        with self.assertRaisesRegex(EvidenceError, "DUPLICATE_EVIDENCE_KEY"):
            load_evidence(text)

    def test_deep_nesting_is_a_constant_error(self):
        with self.assertRaisesRegex(EvidenceError, "EVIDENCE_TOO_DEEP"):
            load_evidence("[" * 200_000)

    def run_cli(self, text, sha=SHA):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            path.write_text(text, encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = main(["--evidence", str(path), "--source-sha", sha])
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

    def test_cli_rejects_oversized_evidence(self):
        code, _, err = self.run_cli(" " * 2_000_001)
        self.assertEqual(code, 1)
        self.assertEqual(err.strip(), "EVIDENCE_TOO_LARGE")

    def test_invalid_source(self):
        with self.assertRaisesRegex(EvidenceError, "INVALID_SOURCE_SHA"):
            verify(fixture(), "main")


if __name__ == "__main__":
    unittest.main()
