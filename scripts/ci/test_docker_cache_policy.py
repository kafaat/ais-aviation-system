"""Guard the publishing and no-push validation image security contract."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]


def step(workflow, name):
    match = re.search(
        r"^      - name: " + re.escape(name) + r"\n([\s\S]*?)(?=^      - name: |^  # ===|\Z)",
        workflow,
        re.MULTILINE,
    )
    if match is None:
        raise AssertionError(f"Missing workflow step: {name}")
    return match.group(1)


class DockerCachePolicy(unittest.TestCase):
    def setUp(self):
        self.publish = (ROOT / ".github/workflows/ci-cd.yml").read_text()
        self.validate = (ROOT / ".github/workflows/docker-image-validation.yml").read_text()
        self.smoke = (ROOT / "scripts/ci/docker-image-smoke.sh").read_text()

    def test_version_proposals_use_pr_checks_without_a_duplicate_push(self):
        triggers = self.publish.split("\non:\n", 1)[1].split("\nenv:", 1)[0]
        push = triggers.split("  push:\n", 1)[1].split("  pull_request:\n", 1)[0]
        self.assertIn('branches: [main, develop, "release/**", "!release/v[0-9]*"]', push)
        self.assertIn('tags:\n      - "v*"', push)
        self.assertIn("  pull_request:\n    branches: [main, develop]", triggers)
        self.assertIn("  workflow_dispatch:\n", triggers)

    def test_release_branch_push_cannot_publish_images(self):
        # Inspect the publishing job itself, not a guard in a different job.
        docker = self.publish.split("\n  docker:\n", 1)[1]
        docker = re.split(r"^  [\w-]+:", docker, maxsplit=1, flags=re.MULTILINE)[0]
        self.assertEqual(
            re.findall(r"^    if: (.+)$", docker, re.MULTILINE),
            ["(github.event_name == 'push' && !startsWith(github.ref, 'refs/heads/release/'))"
             " || needs.release-deployment.outputs.requested == 'true'"],
        )
        self.assertIn("needs: [build, release-deployment]", docker)
        for name in ("Build and push Docker image", "Build and push auth service image",
                     "Build and push migrator image (for database migrations)"):
            self.assertIn("push: true", step(docker, name))

    def test_publishing_refreshes_os_security_packages(self):
        for name, cache_policy in (
            ("Build and push Docker image", "no-cache-filters: base"),
            ("Build and push migrator image (for database migrations)", "no-cache-filters: base"),
            ("Build and push auth service image", "no-cache: true"),
        ):
            with self.subTest(name=name):
                build = step(self.publish, name)
                self.assertIn("pull: true", build)
                self.assertIn(cache_policy, build)

    def test_each_published_image_scan_is_unconditional_and_blocking(self):
        for name in (
            "Scan Docker image for vulnerabilities",
            "Scan migrator image for vulnerabilities",
            "Scan auth service image for vulnerabilities",
        ):
            with self.subTest(name=name):
                scan = step(self.publish, name)
                self.assertIn('exit-code: "1"', scan)
                self.assertIn('severity: "CRITICAL,HIGH"', scan)
                self.assertNotRegex(scan, r"(?m)^ {8}(?:continue-on-error|if):")

    def test_no_push_validation_uses_same_refresh_policy(self):
        self.assertIn("docker buildx build --load --pull --no-cache-filter base", self.smoke)
        self.assertIn("docker build --pull --no-cache", step(self.validate, "Build auth service image (no push)"))
        for target in ("runtime", "migrator", "auth service"):
            scan = step(self.validate, f"Reject high or critical vulnerabilities in the {target} image")
            self.assertIn('exit-code: "1"', scan)
            self.assertIn('severity: "CRITICAL,HIGH"', scan)
            self.assertNotIn("continue-on-error", scan)


if __name__ == "__main__":
    unittest.main()
