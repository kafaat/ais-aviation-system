"""Check availability-critical fields in the committed background manifests.

No cluster or provider is contacted. HTTP behavior is covered separately by
auth-service/test_http_contract.py using the real ASGI stack and isolated DB.
"""
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]


def deployment(name):
    for document in (ROOT / "k8s/base/background.yaml").read_text().split("---"):
        if re.search(r"^kind: Deployment$", document, re.M) and re.search(
            rf"^  name: {re.escape(name)}$", document, re.M
        ):
            return document
    raise AssertionError(f"Missing deployment {name}")


def field_block(document, name):
    """Extract a named container field and its nested lines by indentation."""
    match = re.search(rf"^          {re.escape(name)}:\n((?:            .*\n|\n)+)", document, re.M)
    if not match:
        raise AssertionError(f"Missing container field {name}")
    return match.group(1)


class BackgroundRuntimeContractTest(unittest.TestCase):
    def test_auth_restart_probes_are_process_only_and_readiness_stays_database_backed(self):
        manifest = deployment("ais-auth")
        for name in ("startupProbe", "livenessProbe"):
            with self.subTest(probe=name):
                probe = field_block(manifest, name)
                self.assertIn("path: /auth/live", probe)
                self.assertNotIn("/auth/health", probe)
                self.assertRegex(probe, r"timeoutSeconds: [1-9][0-9]*")
                self.assertRegex(probe, r"failureThreshold: [1-9][0-9]*")
        readiness = field_block(manifest, "readinessProbe")
        self.assertIn("path: /auth/health", readiness)
        self.assertNotIn("/auth/live", readiness)

    def test_background_services_have_bounded_cpu_and_memory_budgets(self):
        for name in ("ais-worker", "ais-auth"):
            with self.subTest(service=name):
                resources = field_block(deployment(name), "resources")
                for kind in ("requests", "limits"):
                    block = re.search(
                        rf"^            {kind}:\n((?:              .*\n)+)", resources, re.M
                    )
                    self.assertIsNotNone(block, f"{name} missing {kind}")
                    self.assertRegex(block.group(1), r'cpu: "[1-9][0-9]*m?"')
                    self.assertRegex(block.group(1), r'memory: "[1-9][0-9]*(?:Mi|Gi)"')

    def test_single_worker_ownership_is_preserved(self):
        # Additional workers need independent concurrency/ownership acceptance.
        self.assertRegex(deployment("ais-worker"), re.compile(r"^  replicas: 1$", re.M))

    def test_api_does_not_claim_a_sleep_is_a_database_readiness_check(self):
        manifest = (ROOT / "k8s/base/deployment.yaml").read_text()
        self.assertNotIn("name: wait-for-db", manifest)
        self.assertIn("path: /api/trpc/health.ready", manifest)


if __name__ == "__main__":
    unittest.main()
