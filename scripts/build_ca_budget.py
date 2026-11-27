#!/usr/bin/env python3
"""Build data/ca_budget_<YYYY-YY>.json from the California Department of Finance eBudget site.

Source: https://ebudget.ca.gov — the enacted State Budget (Budget Act) detail, read from the
JSON API behind the site's Budget Detail pages:

  api/<type>/e/<year>/statistics/revised               agencies, with fund-type totals
  api/<type>/e/<year>/org/deptIndex                    departments -> agency
  api/<type>/e/<year>/statistics/revised/department/X  department totals by fund type
  api/<type>/e/<year>/orgProgram/X                     program lines (prior/current/budget year)
  api/publication/e/<year>/sankey/history-json         General Fund revenues & expenditures
  api/budget/e/<year>/sankey/current-json              (same, for the live budget year)

<type> is "budget" for the current budget year and "publication" for archived years.
Amounts in the API are thousands of dollars (sankey: millions); output is whole dollars.
California's fiscal year runs July 1 – June 30; the "Budget Act of 2025" is FY 2025-26.

Usage:  python3 scripts/build_ca_budget.py 2025-26 2026-27
"""
import datetime
import json
import os
import sys
import time
import urllib.error
import urllib.request
from collections import OrderedDict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "data", "raw", "ca")
BASE = "https://ebudget.ca.gov/"
UA = {"User-Agent": "pie-slicer-data-build/1.0"}


def get(path, cache_name):
    """GET an eBudget API path (cached on disk). Returns parsed JSON or None on 404."""
    fp = os.path.join(RAW, cache_name)
    if os.path.exists(fp):
        with open(fp) as f:
            return json.load(f)
    try:
        req = urllib.request.Request(BASE + path, headers=UA)
        with urllib.request.urlopen(req, timeout=60) as r:
            data = json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            data = None
        else:
            raise
    os.makedirs(RAW, exist_ok=True)
    with open(fp, "w") as f:
        json.dump(data, f)
    time.sleep(0.15)  # be polite
    return data


def api_type(year):
    # Archived years are served under /publication/; the live budget year only under /budget/
    # (its /publication/ appInfo carries a placeholder date of 9999).
    pub = get("api/publication/e/%s/appInfo" % year, f"{year}_appinfo_publication.json")
    if pub and "9999" not in pub.get("publicationDate", "9999"):
        return "publication", pub
    return "budget", get("api/budget/e/%s/appInfo" % year, f"{year}_appinfo_budget.json")


def k(v):
    """thousands -> dollars"""
    return round((v or 0) * 1000)


def pretty(index_name):
    """'Aging, California Department of' -> 'California Department of Aging'"""
    head, _, tail = index_name.partition(", ")
    return f"{tail} {head}".strip() if tail else index_name


def prev_year(year):
    a = int(year[:4]) - 1
    return f"{a}-{str(a + 1)[2:]}"


def fund_facts(s):
    gf, sp, bd = k(s.get("generalFundTotal")), k(s.get("specialFundTotal")), k(s.get("bondFundTotal"))
    total = k(s.get("allBudgetYearDols"))
    return [
        {"label": "General Fund", "value": gf},
        {"label": "Special funds", "value": sp},
        {"label": "Bond funds", "value": bd},
        {"label": "Federal & other funds", "value": total - gf - sp - bd},
    ]


def build(year):
    typ, info = api_type(year)
    api = f"api/{typ}/e/{year}"
    tag = f"{year}_{typ}"
    agencies = (get(f"{api}/statistics/revised", f"{tag}_statistics.json")
                or get(f"{api}/statistics", f"{tag}_statistics_plain.json"))
    depts = get(f"{api}/org/deptIndex", f"{tag}_deptIndex.json")

    # Department -> agency. The index files education departments under "6000" while agency
    # totals split K-12 (6010) and Higher Education (6013); the department statistics carry the
    # display agency (webAgencyCd). Live years lack those statistics, so fall back to any other
    # cached year's mapping, then to a code-range rule (6440+ = higher education).
    agency_codes = {a["orgCd"] for a in agencies}
    known = {}
    for fn in sorted(os.listdir(RAW)):
        if "_dept_" in fn:
            with open(os.path.join(RAW, fn)) as f:
                rows = json.load(f) or []
            if rows and rows[0].get("webAgencyCd"):
                known[fn.rsplit("_", 1)[1][:-5]] = rows[0]["webAgencyCd"]
    older = set()
    for fn in os.listdir(RAW):
        if fn.endswith("_statistics.json") and not fn.startswith(year):
            with open(os.path.join(RAW, fn)) as f:
                older |= {a["orgCd"] for a in (json.load(f) or [])}
    new_agencies = agency_codes - older if older else set()
    dept_stats = {}
    for d in depts:
        st = get(f"{api}/statistics/revised/department/{d['orgCd']}", f"{tag}_dept_{d['orgCd']}.json")
        st = st[0] if st else None
        dept_stats[d["orgCd"]] = st
        idx = d["orgAgencyCd"]
        prev = known.get(d["orgCd"])
        if st and st.get("webAgencyCd"):
            ag = st["webAgencyCd"]
        elif idx in new_agencies:          # moved into an agency created this year
            ag = idx
        elif prev in agency_codes:
            ag = prev
        else:
            ag = idx
        if ag not in agency_codes and d["orgAgencyCd"] == "6000":
            ag = "6013" if d["orgCd"] >= "6440" else "6010"
        d["_agency"] = ag

    children = []
    for a in sorted(agencies, key=lambda a: -(a["allBudgetYearDols"] or 0)):
        if a.get("displayOnWebFlg") == "N":
            continue
        a_total = k(a["allBudgetYearDols"])
        dept_nodes = []
        for d in [d for d in depts if d["_agency"] == a["orgCd"]]:
            st = dept_stats[d["orgCd"]]
            prog = get(f"{api}/orgProgram/{d['orgCd']}", f"{tag}_prog_{d['orgCd']}.json") or {"lines": [], "totals": []}
            progs = [OrderedDict(name=p["programTitl"].strip(), value=k(p["byDols"]), prior=k(p["cyDols"]))
                     for p in prog["lines"] if p["byDols"] or p["cyDols"]]
            if st and st.get("allBudgetYearDols"):
                d_total, facts, name = k(st["allBudgetYearDols"]), fund_facts(st), st.get("legalTitl")
            else:
                # Live budget year: no department fund split; use the program schedule's grand total.
                tot = next((t for t in prog.get("totals", []) if t["programTitl"].startswith("Totals, Positions and All")), None)
                d_total, facts, name = k(tot["byDols"]) if tot else sum(p["value"] for p in progs), None, None
            if not d_total:
                continue
            node = OrderedDict(name=name or pretty(d["webIndexName"]), value=d_total,
                               prior=sum(p["prior"] for p in progs), code=d["orgCd"])
            if facts:
                node["facts"] = facts
            if progs:
                gap = d_total - sum(p["value"] for p in progs)
                if abs(gap) > 1000:  # infrastructure / capital outlay is reported outside program lines
                    progs.append(OrderedDict(name="Infrastructure & other (not in program detail)",
                                             value=gap, prior=0))
                node["children"] = [p for p in progs if p["value"] or p["prior"]]
            dept_nodes.append(node)
        gap = a_total - sum(d["value"] for d in dept_nodes)
        if abs(gap) > 1000 or not dept_nodes:
            dept_nodes.append(OrderedDict(name="Other / agency-level (not itemized)" if dept_nodes else a["legalTitl"],
                                          value=gap if dept_nodes else a_total, prior=0))
        children.append(OrderedDict(name=a["legalTitl"].strip(), value=a_total,
                                    prior=sum(d.get("prior", 0) for d in dept_nodes),
                                    facts=fund_facts(a), code=a["orgCd"],
                                    children=sorted(dept_nodes, key=lambda d: -d["value"])))

    total = sum(c["value"] for c in children)
    gf = sum(k(a["generalFundTotal"]) for a in agencies if a.get("displayOnWebFlg") != "N")
    sp = sum(k(a["specialFundTotal"]) for a in agencies if a.get("displayOnWebFlg") != "N")
    bd = sum(k(a["bondFundTotal"]) for a in agencies if a.get("displayOnWebFlg") != "N")
    fed = total - gf - sp - bd

    # General Fund revenues by source (millions)
    gf_lines = None
    if typ == "budget":
        cur = get(f"api/budget/e/{year}/sankey/current-json", f"{year}_sankey_current.json")
        if cur and cur.get("lineTypes"):
            gf_lines = cur["lineTypes"]
    if gf_lines is None:
        nxt = f"{int(year[:4]) + 1}-{str(int(year[:4]) + 2)[2:]}"
        for y in (year, nxt):
            hist = get(f"api/publication/e/{y}/sankey/history-json", f"{y}_sankey_history.json") or []
            row = next((h for h in hist if h["budgetYear"] == year), None)
            if row:
                gf_lines = row["lineTypes"]
                break
    revenues, gf_exp_areas, transfers = [], [], []
    for lt in gf_lines or []:
        items = [{"name": l["title"], "value": round(l["value"] * 1e6)} for l in lt["lines"]]
        if lt["lineTypeShort"] == "Revenues":
            revenues = sorted(items, key=lambda i: -i["value"])
        elif lt["lineTypeShort"] == "Expenditures":
            gf_exp_areas = sorted(items, key=lambda i: -i["value"])
        else:
            transfers = items
    gf_rev = sum(r["value"] for r in revenues)

    inflows = [{"name": f"GF: {r['name']}", "value": r["value"]} for r in revenues]
    if gf - gf_rev > 0:
        inflows.append({"name": "GF: reserves, transfers & carry-over", "value": gf - gf_rev})
    inflows += [{"name": "Special funds", "value": sp},
                {"name": "Bond funds", "value": bd},
                {"name": "Federal & other funds", "value": fed}]

    enacted = info.get("publicationDate", "")
    doc = OrderedDict()
    doc["id"] = f"ca-budget-{year}"
    doc["title"] = f"California State Budget, {year}"
    doc["subtitle"] = (f"Enacted budget (Budget Act of {year[:4]}), all funds, by agency, department and program "
                       f"— fiscal year July 1 {year[:4]} – June 30 {int(year[:4]) + 1}")
    doc["unit"] = "USD"
    doc["levelNames"] = ["Total", "Agency / program area", "Department", "Program"]
    doc["inflowLabel"] = "Funding sources"
    doc["totalLabel"] = "state spending"
    doc["priorLabel"] = f"{prev_year(year)} est."
    doc["source"] = OrderedDict(
        name=f"California State Budget {year}, Enacted Budget Detail ({enacted})",
        publisher="California Department of Finance (eBudget)",
        url=f"https://ebudget.ca.gov/{typ}/e/{year}/BudgetDetail",
        api=f"https://ebudget.ca.gov/{api}/statistics/revised",
        apiLabel="eBudget API",
        retrieved=datetime.date.today().isoformat(),
        notes=[
            "Amounts are enacted budget-year appropriations/expenditures (a plan, not year-to-date actuals), "
            "all funds: General Fund, special funds, bond funds, and federal & other funds.",
            f"Comparison values are the {prev_year(year)} current-year estimates shown in the same budget.",
            "Department amounts that are not broken out by program (mostly capital outlay) appear as "
            "'Infrastructure & other'.",
            "General Fund revenue figures come from the eBudget summary charts (rounded to $1M).",
        ],
    )
    doc["summary"] = [
        {"label": "Total spending (all funds)", "value": total},
        {"label": "State funds (headline budget)", "value": gf + sp + bd},
        {"label": "General Fund", "value": gf},
        {"label": "Federal & other funds", "value": fed},
    ]
    doc["breakdowns"] = [b for b in [
        {"title": "General Fund revenues by source", "items": revenues},
        {"title": "General Fund expenditures by area", "items": gf_exp_areas},
        {"title": "Spending by fund type", "items": [
            {"name": "General Fund", "value": gf}, {"name": "Special funds", "value": sp},
            {"name": "Bond funds", "value": bd}, {"name": "Federal & other funds", "value": fed}]},
        {"title": "General Fund transfers", "items": transfers},
    ] if b["items"]]
    doc["root"] = OrderedDict(
        name=f"California {year} Spending",
        value=total, prior=sum(c["prior"] for c in children),
        facts=[{"label": "General Fund", "value": gf}, {"label": "Special funds", "value": sp},
               {"label": "Bond funds", "value": bd}, {"label": "Federal & other funds", "value": fed}],
        inflows=inflows, children=children,
    )

    out = os.path.join(ROOT, "data", f"ca_budget_{year}.json")
    with open(out, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    n = 1 + sum(1 + len(c.get("children", [])) + sum(len(d.get("children", [])) for d in c.get("children", []))
                for c in children)
    print(f"wrote {out}: {n} nodes, total ${total / 1e9:,.1f}B (GF ${gf / 1e9:,.1f}B, "
          f"federal/other ${fed / 1e9:,.1f}B), GF revenue ${gf_rev / 1e9:,.1f}B, "
          f"{os.path.getsize(out) / 1024:.0f} KB")


if __name__ == "__main__":
    for y in sys.argv[1:] or ["2025-26", "2026-27"]:
        build(y)
