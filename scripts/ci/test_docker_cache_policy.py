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

    def test_each_published_image_scan_is_independent_and_blocking(self):
        for name, build_id in (
            ("Scan Docker image for vulnerabilities", "build-push"),
            ("Scan migrator image for vulnerabilities", "build-migrator"),
            ("Scan auth service image for vulnerabilities", "build-auth"),
        ):
            with self.subTest(name=name):
                scan = step(self.publish, name)
                self.assertIn(f"!cancelled() && steps.{build_id}.outcome == 'success'", scan)
                self.assertIn('exit-code: "1"', scan)
                self.assertIn('severity: "CRITICAL,HIGH"', scan)
                self.assertNotIn("continue-on-error", scan)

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
