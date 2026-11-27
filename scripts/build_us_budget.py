#!/usr/bin/env python3
"""Build data/us_budget_<FY>.json from the U.S. Treasury Monthly Treasury Statement (MTS).

Source tables (Bureau of the Fiscal Service, Fiscal Data API):
  - MTS Table 5: Outlays of the U.S. Government, by agency / bureau / account
  - MTS Table 9: Summary of Receipts by Source and Outlays by Function

Federal FY<N> runs Oct 1 (N-1) .. Sep 30 N. The latest available statement in the
fiscal year carries the fiscal-year-to-date totals; each monthly statement supplies
the per-month series for every node. A year still in progress is built "so far".

Usage:  python3 scripts/build_us_budget.py 2025 2026   (uses cached data/raw/us/*.json,
                                                        downloads anything missing)
"""
import calendar
import json
import os
import sys
import datetime
import urllib.request
from collections import OrderedDict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "data", "raw", "us")
API = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/mts/"



def fiscal_months(fy):
    """(record_date, label) for each month of federal fiscal year `fy` (Oct..Sep)."""
    out = []
    for i in range(12):
        y, m = (fy - 1, 10 + i) if i < 3 else (fy, i - 2)
        out.append((f"{y}-{m:02d}-{calendar.monthrange(y, m)[1]:02d}",
                    f"{calendar.month_abbr[m]} {y}"))
    return out


def available_dates():
    url = f"{API}mts_table_5?fields=record_date&page[size]=10000"
    with urllib.request.urlopen(url.replace("[", "%5B").replace("]", "%5D"), timeout=60) as r:
        return {row["record_date"] for row in json.load(r)["data"]}


def fetch(table, date, fname):
    path = os.path.join(RAW, fname)
    if not os.path.exists(path):
        url = f"{API}{table}?filter=record_date:eq:{date}&page%5Bsize%5D=10000&sort=src_line_nbr"
        with urllib.request.urlopen(url, timeout=60) as r:
            data = r.read()
        os.makedirs(RAW, exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)
    with open(path) as f:
        return json.load(f)["data"]


def num(v):
    return None if v in (None, "null", "") else float(v)


def clean(name):
    return name.strip().rstrip(":").strip()


def build_tree(rows, amt_fields):
    """Turn MTS Table 5 rows into a nested tree keyed by name path.

    Header (S) and data (D) rows become nodes; total (T) rows are skipped and
    parent values are recomputed from children. Returns OrderedDict of top-level
    nodes: {name: {"amts": {...}, "children": OrderedDict}}.
    """
    by_id = {}
    top = OrderedDict()
    for r in sorted(rows, key=lambda r: int(r["src_line_nbr"])):
        if r["data_type_cd"] == "T":
            continue
        if clean(r["classification_desc"]) in ("Total Outlays",):
            continue
        node = {"amts": {k: num(r[k]) for k in amt_fields}, "children": OrderedDict()}
        pid = r["parent_id"]
        if pid in (None, "null"):
            siblings = top
        else:
            parent = by_id[pid]
            siblings = parent["children"]
            # A data row can carry its own amount *and* sub-lines (e.g. Peace Corps).
            # Move the own amount into a synthetic child so children sum to the parent.
            if not siblings and any(v is not None for v in parent["amts"].values()):
                siblings[parent["name"] + " (direct)"] = {
                    "amts": parent["amts"], "children": OrderedDict(), "name": parent["name"]}
                parent["amts"] = {k: None for k in parent["amts"]}
        name = clean(r["classification_desc"])
        node["name"] = name
        # Names are unique within a parent in practice; guard anyway.
        base, i = name, 2
        while name in siblings:
            name = f"{base} ({i})"
            i += 1
        siblings[name] = node
        by_id[r["classification_id"]] = node
    return top


def total(node, field):
    if node["children"]:
        return sum(total(c, field) for c in node["children"].values())
    return node["amts"][field] or 0.0


def build(fy, published_dates):
    months = [m for m in fiscal_months(fy) if m[0] in published_dates or
              os.path.exists(os.path.join(RAW, f"t5_{m[0]}.json"))]
    if not months:
        raise SystemExit(f"No MTS data published yet for FY{fy}")
    MONTH_ENDS = [d for d, _ in months]
    PERIOD_LABELS = [lbl for _, lbl in months]
    FINAL = MONTH_ENDS[-1]
    complete = len(months) == 12
    OUT = os.path.join(ROOT, "data", f"us_budget_{fy}.json")
    final_rows = fetch("mts_table_5", FINAL, f"t5_{FINAL}.json")
    fields = ["current_fytd_net_outly_amt", "prior_fytd_net_outly_amt"]
    tree = build_tree(final_rows, fields)

    # Per-month series, matched by name path.
    monthly = []
    for d in MONTH_ENDS:
        rows = fetch("mts_table_5", d, f"t5_{d}.json")
        monthly.append(build_tree(rows, ["current_month_net_outly_amt"]))

    def lookup(t, path):
        n = {"children": t}
        for p in path:
            n = n["children"].get(p)
            if n is None:
                return None
        return n

    def to_json(name, node, path):
        value = total(node, fields[0])
        prior = total(node, fields[1])
        series = []
        for m in monthly:
            mn = lookup(m, path)
            series.append(round(total(mn, "current_month_net_outly_amt")) if mn else 0)
        out = OrderedDict(name=name, value=round(value), prior=round(prior), series=series)
        if node["children"]:
            out["children"] = [to_json(k, v, path + [k]) for k, v in node["children"].items()]
            # Drop children that are empty in FY2025 (no value, no history).
            out["children"] = [c for c in out["children"] if c["value"] != 0 or c["prior"] != 0]
        return out

    children = [to_json(k, v, [k]) for k, v in tree.items()]
    children = [c for c in children if c["value"] != 0 or c["prior"] != 0]

    root_value = sum(c["value"] for c in children)
    root_prior = sum(c["prior"] for c in children)
    root_series = [sum(c["series"][i] for c in children) for i in range(len(MONTH_ENDS))]

    # Sanity check against the published Total Outlays line.
    published = next(num(r["current_fytd_net_outly_amt"]) for r in final_rows
                     if clean(r["classification_desc"]) == "Total Outlays")
    assert abs(root_value - published) < 1e3, (root_value, published)

    # Receipts and outlays-by-function from Table 9.
    t9 = fetch("mts_table_9", FINAL, f"t9_{FINAL}.json")
    receipts, functions, section = [], [], None
    for r in sorted(t9, key=lambda r: int(r["src_line_nbr"])):
        desc = clean(r["classification_desc"])
        if r["sequence_level_nbr"] == "1":
            section = desc
            continue
        if r["data_type_cd"] != "D":
            continue
        item = {"name": desc, "value": round(num(r["current_fytd_rcpt_outly_amt"]))}
        (receipts if section == "Receipts" else functions).append(item)
    total_receipts = sum(r["value"] for r in receipts)
    deficit = root_value - total_receipts

    doc = OrderedDict()
    span = f"{PERIOD_LABELS[0]} – {PERIOD_LABELS[-1]}"
    doc["id"] = f"us-budget-{fy}"
    doc["title"] = f"U.S. Federal Budget, FY{fy}" + ("" if complete else " (so far)")
    doc["subtitle"] = (f"Actual net outlays by agency, bureau and account, {span}"
                       + ("" if complete else f" ({len(months)} of 12 months)"))
    doc["totalLabel"] = "federal outlays"
    doc["unit"] = "USD"
    doc["levelNames"] = ["Total", "Agency", "Bureau / program", "Account", "Sub-account", "Line item"]
    doc["inflowLabel"] = "Funding sources"
    doc["periodLabels"] = PERIOD_LABELS
    doc["periodName"] = "Monthly net outlays"
    doc["periodNote"] = "Monthly figures are net; negative months reflect collections exceeding spending."
    doc["priorLabel"] = f"FY{fy - 1}" + ("" if complete else " same period")
    doc["source"] = OrderedDict(
        name=f"Monthly Treasury Statement of Receipts and Outlays of the U.S. Government, {PERIOD_LABELS[-1]} "
             "(Table 5: Outlays by Agency; Table 9: Receipts by Source and Outlays by Function)",
        publisher="U.S. Department of the Treasury, Bureau of the Fiscal Service",
        url="https://fiscaldata.treasury.gov/datasets/monthly-treasury-statement/",
        api="https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/mts/mts_table_5",
        apiLabel="Fiscal Data API",
        retrieved=datetime.date.today().isoformat(),
        notes=[
            "Figures are net outlays: gross spending minus offsetting collections and receipts. "
            "Some lines (proprietary receipts, intrabudgetary transactions, undistributed offsetting "
            "receipts) are negative; pie and Sankey views draw only positive items and list offsets "
            "separately in the details pane.",
            f"Monthly series come from the current-month columns of each FY{fy} statement.",
            f"FY{fy - 1} comparison values are the statement's prior-fiscal-year-to-date column"
            + ("." if complete else " (same months of the prior year)."),
        ],
    )
    doc["summary"] = [
        {"label": "Total outlays", "value": root_value},
        {"label": "Total receipts", "value": total_receipts},
        {"label": "Deficit", "value": deficit},
    ]
    doc["breakdowns"] = [
        {"title": "Receipts by source", "items": receipts},
        {"title": "Outlays by budget function", "items": functions},
    ]
    doc["root"] = OrderedDict(
        name=f"FY{fy} Federal Outlays",
        value=root_value, prior=root_prior, series=root_series,
        # Upstream flows into the root (drawn left of the root in the Sankey).
        inflows=receipts + [{"name": "Borrowing (deficit)", "value": round(deficit)}],
        children=children,
    )

    with open(OUT, "w") as f:
        json.dump(doc, f, separators=(",", ":"))

    def count(n):
        return 1 + sum(count(c) for c in n.get("children", []))

    def md(n, depth):
        return max([depth] + [md(c, depth + 1) for c in n.get("children", [])])

    print(f"wrote {OUT}: {count(doc['root'])} nodes, depth {md(doc['root'], 0)}, "
          f"outlays ${root_value/1e9:,.1f}B, receipts ${total_receipts/1e9:,.1f}B, "
          f"deficit ${deficit/1e9:,.1f}B, {os.path.getsize(OUT)/1024:.0f} KB")


if __name__ == "__main__":
    years = [int(a) for a in sys.argv[1:]] or [2025, 2026]
    dates = available_dates()
    for fy in years:
        build(fy, dates)
