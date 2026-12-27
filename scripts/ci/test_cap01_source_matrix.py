"""CAP-01 source matrix must remain a one-to-one map of unaccepted reports."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
GUARD = Path('scripts/ci/check_gap_closure_ledger.py')
CATALOG = Path('docs/audits/reporting-completion-20261104/catalog.json')
LEDGER = Path('docs/remediation/coverage-closure-ledger.json')
MATRIX = Path('docs/remediation/2026-12-04-report-source-matrix.json')


class Cap01MatrixTest(unittest.TestCase):
    def run_guard(self, mutate=lambda _: None, *, optimized=False, edit_docs=None):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for path in (GUARD, CATALOG, LEDGER, MATRIX):
                dest = root / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / path, dest)
            matrix = json.loads((root / MATRIX).read_text())
            mutate(matrix)
            (root / MATRIX).write_text(json.dumps(matrix))
            if edit_docs:
                edit_docs(root)
            command = [sys.executable] + (["-O"] if optimized else []) + [str(root / GUARD)]
            return subprocess.run(command, capture_output=True, text=True, timeout=10)

    def test_duplicate_keys_cannot_mask_promotion(self):
        def edit_docs(root):
            path = root / MATRIX
            path.write_text(path.read_text().replace(
                '"availability_promotions": 0', '"availability_promotions": 1, "availability_promotions": 0', 1))
        result = self.run_guard(edit_docs=edit_docs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CAP-01", result.stderr)

    def test_exact_matrix_passes(self):
        self.assertEqual(self.run_guard().returncode, 0)

    def test_optimized_python_cannot_skip_evidence_checks(self):
        result = self.run_guard(optimized=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CAP-01", result.stderr)

    def test_cross_document_count_drift_is_refused(self):
        def edit_docs(root):
            for path in (CATALOG, MATRIX):
                document = json.loads((root / path).read_text())
                document["counts"]["partial"] = 34
                (root / path).write_text(json.dumps(document))
        result = self.run_guard(edit_docs=edit_docs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CAP-01", result.stderr)

    def test_ledger_count_drift_is_refused(self):
        def edit_docs(root):
            ledger = json.loads((root / LEDGER).read_text())
            ledger["report_catalog"]["blocked"] = 27
            (root / LEDGER).write_text(json.dumps(ledger))
        result = self.run_guard(edit_docs=edit_docs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CAP-01", result.stderr)

    def test_unearned_ledger_acceptance_is_refused(self):
        def edit_docs(root):
            ledger = json.loads((root / LEDGER).read_text())
            cap = next(row for row in ledger["findings"] if row["id"] == "CAP-01")
            cap["accepted_sha"] = ledger["source_revision"]
            (root / LEDGER).write_text(json.dumps(ledger))
        result = self.run_guard(edit_docs=edit_docs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CAP-01", result.stderr)

    def test_mutated_matrices_fail_closed(self):
        cases = {
            'boolean-promotion-count': lambda m: m.update(availability_promotions=False),
            'boolean-id': lambda m: m['rows'][0].update(id=True),
            'missing': lambda m: m['rows'].pop(),
            'duplicate': lambda m: m['rows'].append(m['rows'][0]),
            'scope': lambda m: m['rows'][0].update(product_scope='optional'),
            'status': lambda m: m['rows'][0].update(availability='available'),
            'title': lambda m: m['rows'][0].update(title='different'),
            'source': lambda m: m['rows'][0].update(remaining=' '),
            'criterion': lambda m: m['rows'][0].update(acceptance_criterion=''),
            'promotion': lambda m: m['rows'][0].update(promoted=True),
            'count': lambda m: m.update(required_nonavailable=25),
            'total': lambda m: m['counts'].update(partial=34),
        }
        for name, mutation in cases.items():
            with self.subTest(name=name):
                result = self.run_guard(mutation)
                self.assertNotEqual(result.returncode, 0, name)
                self.assertIn('CAP-01', result.stderr)


if __name__ == '__main__':
    unittest.main()
