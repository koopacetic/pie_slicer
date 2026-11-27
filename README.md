# Pie Slicer

Drill-down pie / Sankey explorer for hierarchical quantity data.

```bash
python3 -m http.server 8000   # then open http://localhost:8000
```

(The page loads JSON with `fetch`, so it must be served over HTTP, not opened as a file.)

## Controls

- **Pie**: click a slice to drill in, the center to go up.
- **Sankey**: click a node to re-center on it. The level buttons are, in order:
  expand downstream fully, add a downstream level, add an upstream level, expand upstream fully.
  Deeper downstream levels expand only the largest branches (≤44 nodes per column).
- **Jump dropdown**: every sub-item of the current node, largest first.
- **Carets**: the details pane collapses to a thin rail (desktop) or a bottom bar (mobile),
  and the chart grows to fill the space. On mobile (≤900px) a caret in the top bar hides
  the Source/View selectors. Both states are remembered per browser.
- **Back** button (or the browser's Back) undoes the last move. All state lives in the URL:
  `?src=us-2025&view=sankey&node=13.0&up=2&down=all`. `node` is a dot-separated path of
  child indexes from the root, where `o` means the folded "Other" group.

## Files

| Path | Purpose |
|---|---|
| `index.html`, `style.css`, `app.js` | The viewer (d3 v7 + d3-sankey from CDN) |
| `data/sources.json` | Source selector entries (`id`, `label`, `file`) |
| `data/us_budget_<FY>.json` | U.S. federal outlays by fiscal year, generated |
| `data/ca_budget_<YYYY-YY>.json` | California enacted budget by fiscal year, generated |
| `scripts/build_us_budget.py` | `python3 scripts/build_us_budget.py 2025 2026`: builds from the Treasury Monthly Treasury Statement; a year in progress is built "so far" |
| `scripts/build_ca_budget.py` | `python3 scripts/build_ca_budget.py 2025-26 2026-27`: builds from the CA Dept. of Finance eBudget API |
| `data/raw/us`, `data/raw/ca` | Cached API responses (delete to re-download) |

## Adding a dataset

Add an entry to `data/sources.json` and a JSON file shaped like:

```json
{
  "title": "...", "subtitle": "...",
  "levelNames": ["Total", "Level 1", "Level 2"],
  "periodLabels": ["Jan", "Feb"], "periodName": "Monthly values", "priorLabel": "2024",
  "source": { "name": "...", "publisher": "...", "url": "...", "retrieved": "YYYY-MM-DD", "notes": [] },
  "summary": [{ "label": "Total", "value": 0 }],
  "breakdowns": [{ "title": "...", "items": [{ "name": "...", "value": 0 }] }],
  "root": {
    "name": "...", "value": 0, "prior": 0, "series": [0, 0],
    "inflows": [{ "name": "...", "value": 0 }],
    "children": [ { "name": "...", "value": 0, "series": [0, 0], "children": [] } ]
  }
}
```

Depth is unlimited. Only `name`, `value` and `children` are required. `series` drives the
over-time chart in the details pane, `prior` the year-over-year comparison, and root
`inflows` the upstream column of the Sankey at the top level. Negative values are listed
as offsets in the details pane but not drawn.

## Budget data sources

U.S. Treasury, Bureau of the Fiscal Service: *Monthly Treasury Statement*, September 2025
(Table 5, outlays by agency/bureau/account; Table 9, receipts by source and outlays by
function), via https://fiscaldata.treasury.gov/datasets/monthly-treasury-statement/.
FY2025 totals: outlays $7,009.97B, receipts $5,234.62B, deficit $1,775.36B.

California Department of Finance, eBudget (https://ebudget.ca.gov), enacted Budget Detail for
2025-26 (Budget Act of 2025) and 2026-27 (Budget Act of 2026): agency → department → program,
all funds. 2025-26: $720.7B all funds ($321.1B state funds, $228.4B General Fund).
2026-27: $793.7B all funds ($251.5B General Fund).
