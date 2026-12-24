"""Regression cases for the same-source acceptance evidence gate."""
import copy
import unittest
from uuid import UUID

from railway_source_convergence import ENVIRONMENT_ID, PROJECT_ID, SERVICES, EvidenceError, verify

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

    def test_invalid_source(self):
        with self.assertRaisesRegex(EvidenceError, "INVALID_SOURCE_SHA"):
            verify(fixture(), "main")


if __name__ == "__main__":
    unittest.main()
