#!/usr/bin/env python3
"""Fail-closed integrity check for the AIS gap and report closure ledgers."""
import json
import math
import re
from collections import Counter
from pathlib import Path

# Assertions are the existing evidence contract; never silently skip them.
if not __debug__:
    raise SystemExit("CAP-01: optimized Python disables evidence validation")


def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("CAP-01: duplicate evidence key")
    return result


def finite_number(token):
    number = float(token)
    if not math.isfinite(number):
        raise ValueError("CAP-01: nonfinite number")
    return number


def load_document(path):
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_keys,
                      parse_float=finite_number, parse_constant=finite_number)


root = Path(__file__).resolve().parents[2]
ledger = load_document(root / "docs/remediation/coverage-closure-ledger.json")
catalog = load_document(root / "docs/audits/reporting-completion-20261104/catalog.json")
rows = ledger["findings"]
assert len(rows) == 38, "Expected 38 original findings"
assert len({row["id"] for row in rows}) == 38, "Duplicate finding ID"
assert Counter(row["priority"] for row in rows) == {"P1": 33, "P2": 5}
allowed = {"needs_current_sha_verification", "verified", "partial", "blocked", "deferred"}
for row in rows:
    assert row["status"] in allowed, f"Unknown status: {row['id']}"
    if row["status"] == "verified":
        assert row.get("accepted_sha") and len(row["accepted_sha"]) == 40, row["id"]
        assert str(row.get("acceptance_run") or "").startswith("https://github.com/"), row["id"]
        assert row["accepted_sha"] == ledger["source_revision"], row["id"]
    if row["status"] == "deferred":
        # A deferral is an owner scope decision, not acceptance: it must cite the
        # decision, carry no acceptance evidence, and keep the acceptance that
        # would promote the finding if it returns to scope.
        ref = row.get("decision_reference")
        assert isinstance(ref, dict), f"Deferred without decision_reference: {row['id']}"
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(ref.get("date") or "")), f"Deferral date: {row['id']}"
        assert re.fullmatch(
            r"https://github\.com/kafaat/ais-aviation-system/(issues|pull)/\d+#issuecomment-\d+",
            str(ref.get("source") or ""),
        ), f"Deferral source must be the decision comment: {row['id']}"
        assert str(ref.get("summary") or "").strip(), f"Deferral summary: {row['id']}"
        assert row.get("accepted_sha") is None and row.get("acceptance_run") is None, f"Deferred with acceptance: {row['id']}"
        assert row.get("remaining_acceptance"), f"Deferred without remaining_acceptance: {row['id']}"
report_rows = catalog["rows"]
assert all(type(row["id"]) is int for row in report_rows), "CAP-01: invalid catalog ID"
assert len(report_rows) == 99
assert len({row["id"] for row in report_rows}) == 99
counts = Counter(row["availability"] for row in report_rows)
assert counts == {"available": 36, "partial": 35, "blocked": 28}, counts
assert ledger["report_catalog"]["promotions_verified"] == 0, "Promotion requires separate evidence review"
# Product scope is a separate dimension (decision 2026-11-10): the catalog maps
# every report id to one of the declared values, and its tally matches that map.
scope_values = set(catalog["product_scope_values"])
assert scope_values == {"required", "planned", "optional", "out_of_scope", "unclassified"}, scope_values
scope = catalog["product_scope"]
assert set(scope) == {str(row["id"]) for row in report_rows}, "product_scope must name every report exactly once"
for report_id, value in scope.items():
    assert value in scope_values, f"Report {report_id} has no valid product_scope"
assert catalog["counts"]["product_scope"] == dict(Counter(scope.values()))
for row in report_rows:
    assert "product_scope" not in row, "product_scope lives in the catalog map, not on the row the source-truth test compares"
# CAP-01 source matrix must account for each unavailable definition exactly
# once. A matrix entry is an unmet obligation, not a promotion or receipt.
matrix = load_document(root / "docs/remediation/2026-12-04-report-source-matrix.json")
cap = next(row for row in rows if row["id"] == "CAP-01")
assert cap["status"] == matrix["status"] == "partial", "CAP-01: unexpected status"
assert cap.get("accepted_sha") is None and cap.get("acceptance_run") is None, "CAP-01: unearned acceptance"
assert type(matrix["availability_promotions"]) is int, "CAP-01: invalid promotion count"
assert type(ledger["report_catalog"]["promotions_verified"]) is int, "CAP-01: invalid verified count"
assert matrix["finding"] == "CAP-01" and matrix["availability_promotions"] == 0, "CAP-01: unexpected promotion"
# Numeric equality in Python would otherwise equate 26.0 and 26.
declared_counts = [matrix["required_nonavailable"], ledger["report_catalog"]["expected_total"]]
for document in (catalog, matrix):
    declared_counts.extend(document["counts"][key] for key in counts)
    declared_counts.extend(document["counts"]["product_scope"].values())
declared_counts.extend(ledger["report_catalog"][key] for key in counts)
assert all(type(value) is int for value in declared_counts), "CAP-01: invalid count type"
assert matrix["counts"] == catalog["counts"], "CAP-01: catalog counts drift"
assert {key: catalog["counts"][key] for key in counts} == dict(counts), "CAP-01: declared catalog counts drift from actual rows"
assert {key: ledger["report_catalog"][key] for key in counts} == dict(counts), "CAP-01: ledger counts drift from actual rows"
assert ledger["report_catalog"]["expected_total"] == len(report_rows), "CAP-01: ledger total drift"
open_reports = {row["id"]: row for row in report_rows if row["availability"] != "available"}
source_rows = matrix["rows"]
assert all(type(row["id"]) is int for row in source_rows), "CAP-01: invalid report ID"
assert len(source_rows) == len(open_reports) and {row["id"] for row in source_rows} == set(open_reports), "CAP-01: incomplete or duplicate source matrix"
required_nonavailable = sum(scope[str(i)] == "required" for i in open_reports)
assert matrix["required_nonavailable"] == required_nonavailable, "CAP-01: required count drift"
for row in source_rows:
    report = open_reports[row["id"]]
    assert (row["title"], row["availability"], row["product_scope"]) == (report["title"], report["availability"], scope[str(row["id"])]), "CAP-01: source row drift"
    assert row["promoted"] is False, "CAP-01: unearned row promotion"
    for key in ("remaining", "acceptance_criterion"):
        assert isinstance(row.get(key), str) and row[key].strip(), f"CAP-01: missing {key}"
# Both historical checks cover local implementation only.
progress = cap["local_source_progress"]
for record in (progress, cap["verification_followup"]):
    assert (type(record.get("availability_promotions")) is int
            and record["availability_promotions"] == 0
            and record.get("production_activation") == "not_performed"), "CAP-01: invalid local claim"
local_ids = progress["report_ids"]
implemented = set()
for row in source_rows:
    detail = row["implemented_in_this_change"]
    if detail is not None:
        assert isinstance(detail, str) and detail.strip(), "CAP-01: local progress mismatch"
        implemented.add(row["id"])
assert (progress["base_sha"] == matrix["base_sha"]
        and progress["date"] == matrix["date"]
        and isinstance(local_ids, list)
        and all(type(i) is int for i in local_ids)
        and len(local_ids) == len(implemented)
        and set(local_ids) == implemented), "CAP-01: local progress mismatch"
print(f"PASS: {len(open_reports)} CAP-01 source obligations, including {required_nonavailable} required; no availability promotion")
print(f"PASS: {len(rows)} distinct gaps, evidence guards, and {len(report_rows)} source-honest report classifications")
