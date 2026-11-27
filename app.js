/* Pie Slicer — nested pie / Sankey explorer for hierarchical quantity data.
 *
 * Dataset JSON shape (any depth):
 * {
 *   title, subtitle, unit, levelNames[], periodLabels[], periodName, priorLabel,
 *   source: { name, publisher, url, api, retrieved, notes[] },
 *   summary: [{label, value}], breakdowns: [{title, items:[{name, value}]}],
 *   root: { name, value, prior?, series?[], inflows?[{name,value}], children?[ ...same shape ] }
 * }
 *
 * URL state: ?src=<source id>&view=pie|sankey&node=<path>&up=<n|all>&down=<n|all>
 *   path = dot-separated tokens from the root: a number is the index into the real
 *   node's `children`; "o" steps into that node's folded "Other" group.
 */
(() => {
  "use strict";

  const MAX_SLICES = 8;          // categorical slots; beyond this, fold the tail into "Other"
  const SERIES = ["--s1", "--s2", "--s3", "--s4", "--s5", "--s6", "--s7", "--s8"];
  const DARK_INK_ON = new Set(["--s4"]); // yellow takes dark label ink
  const SANKEY_COL_CAP = 44;     // max nodes per downstream Sankey column
  const SANKEY_MIN_SHARE = 0.004; // deeper levels only expand nodes ≥ this share of the focus

  const state = {
    sources: [],
    sourceId: null,
    data: null,     // dataset JSON
    root: null,     // decorated root node
    focus: null,    // node currently drilled into
    selected: null, // node shown in details (may be an inflow or a negative line)
    view: "pie",
    up: 1,          // Sankey upstream levels (Infinity = all)
    down: 1,        // Sankey downstream levels (Infinity = all)
    histN: 0,       // position in this app's history stack (0 = first entry)
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    chart: $("chart"), details: $("details"), breadcrumb: $("breadcrumb"), hint: $("hint"),
    subtitle: $("subtitle"), sourceSwitch: $("source-switch"), viewSwitch: $("view-switch"),
    tooltip: $("tooltip"), back: $("back-btn"), jump: $("jump"),
    depthCtl: $("depth-ctl"), depthReadout: $("depth-readout"), depthReset: $("depth-reset"),
    controlsToggle: $("controls-toggle"), detailsToggle: $("details-toggle"),
  };

  // ---------------------------------------------------------------- helpers
  function fmtMoney(v) {
    const a = Math.abs(v), s = v < 0 ? "−" : "";
    if (a >= 1e12) return `${s}$${(a / 1e12).toFixed(2)}T`;
    if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(a >= 1e11 ? 0 : 1)}B`;
    if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(a >= 1e8 ? 0 : 1)}M`;
    if (a >= 1e3) return `${s}$${(a / 1e3).toFixed(0)}K`;
    return `${s}$${a.toFixed(0)}`;
  }
  const fmtPct = (p) => (p == null || !isFinite(p) ? "—" : p >= 0.1 ? `${(p * 100).toFixed(0)}%` : p >= 0.001 ? `${(p * 100).toFixed(1)}%` : "<0.1%");
  const fmtPctPrecise = (p) => (p == null || !isFinite(p) ? "—" : `${(p * 100).toFixed(p < 0.01 ? 2 : 1)}%`);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const truncate = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + "…" : s);

  /** Attach parent/depth links to the raw tree. */
  function decorate(node, parent = null, depth = 0) {
    node.parent = parent;
    node.depth = depth;
    (node.children || []).forEach((c) => decorate(c, node, depth + 1));
    return node;
  }

  /** Positive children sorted by size, tail folded into a synthetic "Other" group. Cached per node. */
  function displayChildren(node) {
    if (node._display) return node._display;
    const pos = (node.children || []).filter((c) => c.value > 0).sort((a, b) => b.value - a.value);
    let out = pos;
    if (pos.length > MAX_SLICES) {
      const head = pos.slice(0, MAX_SLICES - 1);
      const tail = pos.slice(MAX_SLICES - 1);
      const n = tail[0].series ? tail[0].series.length : 0;
      out = head.concat([{
        name: `Other (${tail.length} smaller items)`,
        synthetic: true,
        value: d3.sum(tail, (d) => d.value),
        prior: d3.sum(tail, (d) => d.prior || 0),
        series: n ? d3.range(n).map((i) => d3.sum(tail, (d) => (d.series ? d.series[i] : 0))) : null,
        children: tail, // tail items keep their real parent; the group is a view-level wrapper
        parent: node,
        depth: node.depth + 1,
      }]);
    }
    out.forEach((c, i) => { c._color = c.synthetic ? "--other" : SERIES[i % SERIES.length]; });
    node._display = out;
    return out;
  }

  const hasDrill = (n) => displayChildren(n).length > 0;
  const negatives = (n) => (n.children || []).filter((c) => c.value <= 0).sort((a, b) => a.value - b.value);
  const positiveTotal = (n) => d3.sum(displayChildren(n), (d) => d.value);
  const parentOf = (n) => n._viaGroup || n.parent;
  const realOf = (n) => { while (n.synthetic) n = n.parent; return n; };
  /** The node the pie is centred on (a leaf shows its parent). */
  const pieCenter = (f) => (hasDrill(f) ? f : parentOf(f));

  /** Path from root to node, honouring synthetic groups that were drilled through. */
  function pathOf(node) {
    const out = [];
    for (let n = node; n; n = parentOf(n)) out.unshift(n);
    return out;
  }

  function levelName(node) {
    if (node.synthetic) return "Grouped smaller items";
    const names = state.data.levelNames || [];
    return names[node.depth] || `Level ${node.depth}`;
  }

  function maxUp(n) {
    let k = 0, cur = n;
    while (parentOf(cur)) { cur = parentOf(cur); k++; }
    return k + (cur.inflows && cur.inflows.length ? 1 : 0);
  }
  function maxDown(n) {
    if (n._height != null) return n._height;
    const kids = displayChildren(n);
    return (n._height = kids.length ? 1 + d3.max(kids, maxDown) : 0);
  }

  // ---------------------------------------------------------------- URL state & history
  const fmtDepth = (d) => (d === Infinity ? "all" : String(d));
  const parseDepth = (s) => (s === "all" ? Infinity : Math.max(1, parseInt(s, 10) || 1));

  function encodePath(node) {
    return pathOf(node).slice(1)
      .map((n) => (n.synthetic ? "o" : String(n.parent.children.indexOf(n))))
      .join(".");
  }

  function resolvePath(str) {
    let cur = state.root;
    if (!str) return cur;
    for (const tok of str.split(".")) {
      if (tok === "o") {
        const g = displayChildren(cur).find((c) => c.synthetic);
        if (!g) break;
        cur = g;
      } else {
        const n = (realOf(cur).children || [])[+tok];
        if (!n || n.value <= 0) break;
        n._viaGroup = cur.synthetic ? cur : null;
        cur = n;
      }
    }
    return cur;
  }

  function currentURL() {
    const p = new URLSearchParams();
    p.set("src", state.sourceId);
    if (state.view !== "pie") p.set("view", state.view);
    if (state.root && state.focus && state.focus !== state.root) p.set("node", encodePath(state.focus));
    if (state.up !== 1) p.set("up", fmtDepth(state.up));
    if (state.down !== 1) p.set("down", fmtDepth(state.down));
    return `?${p}`;
  }

  /** Render, then record the new state as a history entry (so Back undoes it). */
  function commit() {
    render();
    const url = currentURL();
    if (url !== location.search) {
      state.histN += 1;
      history.pushState({ n: state.histN }, "", url);
    }
    renderToolbar();
  }

  async function applyURL() {
    const p = new URLSearchParams(location.search);
    const src = state.sources.find((s) => s.id === p.get("src")) || state.sources[0];
    state.view = p.get("view") === "sankey" ? "sankey" : "pie";
    state.up = parseDepth(p.get("up"));
    state.down = parseDepth(p.get("down"));
    renderViewSwitch();
    if (src.id !== state.sourceId) await loadSource(src.id);
    if (state.root) {
      state.focus = state.selected = resolvePath(p.get("node"));
      render();
    }
    renderToolbar();
  }

  // ---------------------------------------------------------------- tooltip
  function showTip(evt, html) {
    el.tooltip.innerHTML = html;
    el.tooltip.hidden = false;
    const r = el.tooltip.getBoundingClientRect();
    let x = evt.clientX + 14, y = evt.clientY + 14;
    if (x + r.width > window.innerWidth - 8) x = evt.clientX - r.width - 14;
    if (y + r.height > window.innerHeight - 8) y = evt.clientY - r.height - 14;
    el.tooltip.style.left = `${Math.max(8, x)}px`;
    el.tooltip.style.top = `${Math.max(8, y)}px`;
  }
  const hideTip = () => { el.tooltip.hidden = true; };

  function nodeTip(n, parentValue, action = "Click to drill in") {
    const share = parentValue ? `<div class="t-sub">${fmtPctPrecise(n.value / parentValue)} of parent</div>` : "";
    const drill = action && n.children && n.children.length ? `<div class="t-sub">${action}</div>` : "";
    return `<div class="t-name">${esc(n.name)}</div><div class="t-val">${fmtMoney(n.value)}</div>${share}${drill}`;
  }

  // ---------------------------------------------------------------- navigation
  function navigate(node, { group } = {}) {
    if (group !== undefined) node._viaGroup = group;
    else if (node.parent && !displayChildren(node.parent).includes(node)) {
      // A folded item reached from outside its group (dropdown, details list): route via the group.
      node._viaGroup = displayChildren(node.parent).find((c) => c.synthetic && c.children.includes(node)) || null;
    } else node._viaGroup = null;
    state.focus = node;
    state.selected = node;
    commit();
  }

  // ---------------------------------------------------------------- render: shell
  function render() {
    renderBreadcrumb();
    renderChart();
    renderDetails();
    renderToolbar();
  }

  function renderBreadcrumb() {
    const bc = el.breadcrumb;
    bc.innerHTML = "";
    if (!state.focus) return;
    const path = pathOf(state.focus);
    path.forEach((n, i) => {
      if (i) bc.insertAdjacentHTML("beforeend", `<span class="sep" aria-hidden="true">›</span>`);
      if (i === path.length - 1) {
        bc.insertAdjacentHTML("beforeend", `<span class="current" aria-current="page">${esc(truncate(n.name, 48))}</span>`);
      } else {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = n.name;
        b.title = n.name;
        b.onclick = () => navigate(n, { group: n._viaGroup || null });
        bc.appendChild(b);
      }
    });
  }

  function renderToolbar() {
    el.back.disabled = state.histN <= 0;

    // Jump dropdown: every positive sub-item of the current pie centre, largest first.
    const sel = el.jump;
    const center = state.root && state.focus ? pieCenter(state.focus) : null;
    const items = center ? (center.children || []).filter((c) => c.value > 0).sort((a, b) => b.value - a.value) : [];
    sel.parentElement.hidden = !items.length;
    sel._items = items;
    sel._center = center;
    sel.innerHTML = `<option value="">Jump to sub-item of ${esc(truncate(center ? center.name : "", 36))} (${items.length}, by cost)…</option>`
      + items.map((c, i) => `<option value="${i}"${c === state.focus ? " selected" : ""}>${i + 1}. ${esc(truncate(c.name, 64))} — ${fmtMoney(c.value)}</option>`).join("");

    // Sankey level controls
    const showDepth = state.view === "sankey" && !!state.root;
    el.depthCtl.hidden = !showDepth;
    if (showDepth) {
      const mu = maxUp(state.focus), md = maxDown(state.focus);
      const eu = Math.min(state.up, mu), ed = Math.min(state.down, md);
      el.depthCtl.querySelector('[data-depth="up"]').disabled = eu >= mu;
      el.depthCtl.querySelector('[data-depth="up-all"]').disabled = state.up === Infinity || eu >= mu;
      el.depthCtl.querySelector('[data-depth="down"]').disabled = ed >= md;
      el.depthCtl.querySelector('[data-depth="down-all"]').disabled = state.down === Infinity || ed >= md;
      el.depthCtl.querySelector('[data-depth="up-all"]').setAttribute("aria-pressed", String(state.up === Infinity));
      el.depthCtl.querySelector('[data-depth="down-all"]').setAttribute("aria-pressed", String(state.down === Infinity));
      el.depthReadout.textContent = `Up ${state.up === Infinity ? "all" : eu} · Down ${state.down === Infinity ? "all" : ed}`;
      el.depthReset.disabled = state.up === 1 && state.down === 1;
    }
  }

  function renderChart() {
    hideTip();
    if (!state.root) return;
    el.chart.innerHTML = "";
    if (state.view === "pie") renderPie();
    else renderSankey();
  }

  function negHint(n) {
    const neg = negatives(n);
    return neg.length ? `${neg.length} negative/offset line${neg.length > 1 ? "s" : ""} (${fmtMoney(d3.sum(neg, (d) => d.value))}) not drawn — see details. ` : "";
  }

  // ---------------------------------------------------------------- render: pie
  function renderPie() {
    const focus = state.focus;
    const center = pieCenter(focus);
    const highlight = center === focus ? null : focus;
    const items = displayChildren(center);
    const total = positiveTotal(center);

    const wrap = document.createElement("div");
    wrap.className = "pie-wrap";
    el.chart.appendChild(wrap);

    const box = el.chart.getBoundingClientRect();
    const wide = box.width > 760;
    // Narrow layouts stack the legend below it, scrolling inside the chart area.
    // On the mobile split the chart area has a fixed height, so fit the donut to it as well.
    const size = Math.max(200, Math.min(wide ? box.width - 400 : box.width, wide ? box.height - 10 : Math.max(200, box.height - 8), 420, 560));
    const R = size / 2 - 4, r0 = R * 0.56;

    const svg = d3.select(wrap).append("svg")
      .attr("width", size).attr("height", size)
      .attr("viewBox", [-size / 2, -size / 2, size, size])
      .attr("role", "img")
      .attr("aria-label", `Pie chart of ${center.name}`);

    const pie = d3.pie().value((d) => d.value).sort(null).padAngle(0.004);
    const arc = d3.arc().innerRadius(r0).outerRadius(R).cornerRadius(3);
    const arcs = pie(items);

    const g = svg.append("g");
    const paths = g.selectAll("path").data(arcs).join("path")
      .attr("class", (d) => `slice${hasDrill(d.data) ? "" : " leaf"}${d.data === highlight ? " selected" : ""}`)
      .attr("fill", (d) => `var(${d.data._color})`)
      .attr("tabindex", 0)
      .attr("role", "button")
      .attr("aria-label", (d) => `${d.data.name}: ${fmtMoney(d.data.value)}, ${fmtPctPrecise(d.data.value / total)}`)
      .on("click", (e, d) => clickSlice(d.data, center))
      .on("keydown", (e, d) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); clickSlice(d.data, center); } })
      .on("mouseenter", (e, d) => hoverSlice(d.data, true))
      .on("mousemove", (e, d) => showTip(e, nodeTip(d.data, total)))
      .on("mouseleave", (e, d) => { hoverSlice(d.data, false); hideTip(); });

    paths.transition().duration(550).ease(d3.easeCubicOut)
      .attrTween("d", (d) => {
        const i = d3.interpolate({ startAngle: 0, endAngle: 0 }, d);
        return (t) => arc(i(t));
      });

    const labelArc = d3.arc().innerRadius((r0 + R) / 2).outerRadius((r0 + R) / 2);
    g.selectAll("text").data(arcs.filter((d) => d.endAngle - d.startAngle > 0.32 && !d.data.synthetic)).join("text")
      .attr("class", "slice-label")
      .attr("transform", (d) => `translate(${labelArc.centroid(d)})`)
      .attr("text-anchor", "middle").attr("dy", "0.35em")
      .attr("fill", (d) => (DARK_INK_ON.has(d.data._color) ? "#0b0b0b" : "#ffffff"))
      .attr("opacity", 0)
      .text((d) => fmtPct(d.data.value / total))
      .transition().delay(400).duration(250).attr("opacity", 1);

    // Center: name + value; click to go up
    const up = parentOf(center);
    const c = svg.append("g");
    c.append("circle").attr("r", r0 - 4).attr("class", `center-hit${up ? "" : " root"}`)
      .on("click", () => up && navigate(up, { group: up._viaGroup || null }));
    const lines = wrapText(center.name, 22, 3);
    const nameY = -12 - (lines.length - 1) * 8;
    c.append("text").attr("class", "center-name").attr("text-anchor", "middle")
      .selectAll("tspan").data(lines).join("tspan")
      .attr("x", 0).attr("y", (d, i) => nameY + i * 16 - 10).text((d) => d);
    c.append("text").attr("class", "center-value").attr("text-anchor", "middle").attr("y", nameY + (lines.length - 1) * 16 + 20)
      .text(fmtMoney(center.value));
    if (up) c.append("text").attr("class", "center-hint").attr("text-anchor", "middle").attr("y", nameY + (lines.length - 1) * 16 + 40).text("↑ click center to go up");
    c.selectAll("text").attr("pointer-events", "none");

    // Legend (doubles as the accessible table)
    const legend = d3.select(wrap).append("ul").attr("class", "legend").attr("aria-label", "Slices");
    legend.selectAll("li").data(items).join("li").append("button")
      .attr("type", "button")
      .attr("class", "row-btn")
      .on("click", (e, d) => clickSlice(d, center))
      .on("mouseenter", (e, d) => hoverSlice(d, true))
      .on("mouseleave", (e, d) => hoverSlice(d, false))
      .html((d) => `<span class="swatch" style="background:var(${d._color})"></span>
        <span class="row-name" title="${esc(d.name)}">${esc(d.name)}</span>
        <span class="row-val">${fmtMoney(d.value)}</span>
        <span class="row-pct">${fmtPct(d.value / total)}</span>`);

    function hoverSlice(d, on) {
      wrap.classList.toggle("has-hover", on);
      paths.classed("hover", (a) => on && a.data === d);
      legend.selectAll(".row-btn").classed("hover", (a) => on && a === d);
    }

    el.hint.textContent = negHint(center) + "Click a slice to drill in; click the center to go up.";
  }

  function clickSlice(d, center) {
    // Leaves become the focus too; the pie stays on their parent with the leaf outlined.
    navigate(d, { group: center.synthetic ? center : null });
  }

  function wrapText(s, width, maxLines) {
    const words = s.split(/\s+/), lines = [];
    let line = "";
    for (const w of words) {
      if ((line + " " + w).trim().length > width && line) { lines.push(line); line = w; }
      else line = (line + " " + w).trim();
    }
    if (line) lines.push(line);
    if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = truncate(lines[maxLines - 1] + "…", width); }
    return lines;
  }

  // ---------------------------------------------------------------- render: sankey
  function renderSankey() {
    const focus = state.focus;
    const up = Math.min(state.up, maxUp(focus));
    const down = Math.min(state.down, maxDown(focus));
    const recs = [], links = [], colNames = [];
    let seq = 0;
    const add = (ref, role, color, extra = {}) => {
      const key = `n${seq++}`;
      recs.push({ key, ref, role, color, name: ref.name, ...extra });
      return key;
    };
    const link = (source, target, value, color) => links.push({ source, target, value, color });

    const focusKey = add(focus, "focus", "--neutral-node");

    // ---- upstream: chain of ancestors, each with its other children folded into "Rest of …"
    const chain = [];
    let top = focus, withInflows = false;
    for (let k = 0; k < up; k++) {
      const p = parentOf(top);
      if (p) { chain.push(p); top = p; }
      else { withInflows = !!(top.inflows && top.inflows.length); break; }
    }
    let childKey = focusKey, child = focus;
    for (const a of chain) {
      const ak = add(a, "ancestor", "--neutral-node");
      link(ak, childKey, child.value, "--neutral-node");
      const sibs = displayChildren(a)
        .flatMap((c) => (c.synthetic && c.children.includes(child) ? c.children : [c]))
        .filter((c) => c !== child && c.value > 0);
      const sv = d3.sum(sibs, (s) => s.value);
      if (sv > 0) {
        const rk = add({ name: `Rest of ${truncate(a.name, 28)} (${sibs.length})`, value: sv, _goTo: a }, "rest", "--other");
        link(ak, rk, sv, "--other");
      }
      childKey = ak;
      child = a;
    }
    if (withInflows) {
      top.inflows.filter((f) => f.value > 0).forEach((f) => {
        const color = /borrow|deficit/i.test(f.name) ? "--s8" : "--neutral-node";
        link(add(f, "inflow", color), childKey, f.value, color);
      });
      colNames.push(state.data.inflowLabel || "Inflows");
    }
    chain.slice().reverse().forEach((a) => colNames.push(levelName(a)));
    colNames.push(levelName(focus));

    // ---- downstream: level by level; deeper levels expand only the biggest nodes (column cap)
    let frontier = [{ node: focus, key: focusKey, color: null }];
    for (let lvl = 1; lvl <= down; lvl++) {
      const cands = frontier.filter((f) => hasDrill(f.node));
      let expand = new Set(cands);
      if (lvl > 1) {
        expand = new Set();
        let count = 0;
        for (const f of cands.slice().sort((a, b) => b.node.value - a.node.value)) {
          const n = displayChildren(f.node).length;
          if (f.node.value < focus.value * SANKEY_MIN_SHARE || count + n > SANKEY_COL_CAP) continue;
          expand.add(f);
          count += n;
        }
      }
      const next = [];
      for (const f of frontier) {            // keep positional order so links don't cross
        if (!expand.has(f)) continue;
        for (const c of displayChildren(f.node)) {
          const color = f.color || c._color;  // deeper levels inherit their branch colour
          const k = add(c, "desc", color, { via: f.node.synthetic ? f.node : null, graphParent: f.node });
          link(f.key, k, c.value, color);
          next.push({ node: c, key: k, color });
        }
      }
      if (!next.length) break;
      const named = next.find((n) => !n.node.synthetic);
      colNames.push(levelName((named || next[0]).node));
      frontier = next;
    }

    // ---- layout
    const box = el.chart.getBoundingClientRect();
    const W = Math.max(320, box.width), H = Math.max(box.width < 640 ? 240 : 380, box.height - 4);
    const ncols = colNames.length;
    const narrow = W < 640;
    const labelRoom = narrow ? 100 : Math.min(220, W * (ncols > 3 ? 0.16 : 0.22));
    const m = { top: 26, bottom: 8, left: ncols > 1 ? labelRoom : 10, right: labelRoom };

    const layout = (pad) => d3.sankey()
      .nodeId((d) => d.key).nodeWidth(12).nodePadding(pad)
      .nodeAlign(d3.sankeyLeft).nodeSort(null)
      .extent([[m.left, m.top], [W - m.right, H - m.bottom]])({ nodes: recs.map((d) => ({ ...d })), links: links.map((d) => ({ ...d })) });
    let graph = layout(narrow ? 8 : 12);
    const perCol = d3.max(d3.rollups(graph.nodes, (v) => v.length, (d) => d.layer), (d) => d[1]);
    const pad = Math.max(1, Math.min(narrow ? 8 : 12, ((H - m.top - m.bottom) * 0.3) / perCol));
    graph = layout(pad);

    const svg = d3.select(el.chart).append("svg").attr("width", W).attr("height", H)
      .attr("role", "img").attr("aria-label", `Sankey diagram centred on ${focus.name}`);

    const lastLayer = d3.max(graph.nodes, (d) => d.layer);
    const colX = d3.range(lastLayer + 1).map((l) => graph.nodes.find((n) => n.layer === l));
    svg.append("g").selectAll("text").data(colX).join("text")
      .attr("class", "col-head")
      .attr("x", (n, i) => (lastLayer === 0 ? n.x0 : i === 0 ? n.x0 : i === lastLayer ? n.x1 : (n.x0 + n.x1) / 2))
      .attr("text-anchor", (n, i) => (lastLayer === 0 || i === 0 ? "start" : i === lastLayer ? "end" : "middle"))
      .attr("y", 12)
      .text((n, i) => truncate(colNames[i] || "", 26));

    const focusNode = graph.nodes.find((n) => n.role === "focus");
    const linkSel = svg.append("g").selectAll("path").data(graph.links).join("path")
      .attr("class", "sankey-link")
      .attr("d", d3.sankeyLinkHorizontal())
      .attr("stroke", (d) => `var(${d.color})`)
      .attr("stroke-width", (d) => Math.max(1, d.width))
      .on("mousemove", (e, d) => showTip(e, `<div class="t-name">${esc(d.source.name)} → ${esc(d.target.name)}</div><div class="t-val">${fmtMoney(d.value)}</div>`))
      .on("mouseleave", hideTip)
      .on("click", (e, d) => clickSankey(d.target === focusNode ? d.source : d.target));

    linkSel.attr("stroke-dasharray", function () { const l = this.getTotalLength(); return `${l} ${l}`; })
      .attr("stroke-dashoffset", function () { return this.getTotalLength(); })
      .transition().duration(600).ease(d3.easeCubicOut).attr("stroke-dashoffset", 0)
      .on("end", function () { d3.select(this).attr("stroke-dasharray", null); });

    const nodeSel = svg.append("g").selectAll("g").data(graph.nodes).join("g")
      .attr("class", (d) => `sankey-node ${d.role}`)
      .attr("tabindex", 0).attr("role", "button")
      .attr("aria-label", (d) => `${d.name}: ${fmtMoney(d.ref.value)}`)
      .on("click", (e, d) => clickSankey(d))
      .on("keydown", (e, d) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); clickSankey(d); } })
      .on("mousemove", (e, d) => {
        const inLink = d.targetLinks[0];
        const pv = inLink && d.role !== "inflow" ? inLink.source.ref.value : (d.role === "inflow" ? focusNode.ref.value : null);
        const action = d.role === "ancestor" || d.role === "rest" ? "Click to zoom out" : d.role === "desc" ? "Click to re-center" : null;
        let tip = nodeTip(d.ref, d.role === "focus" ? null : pv, action);
        if (d.role === "rest") tip += `<div class="t-sub">Click to zoom out</div>`;
        showTip(e, tip);
        linkSel.classed("hover", (l) => l.source === d || l.target === d);
      })
      .on("mouseleave", () => { hideTip(); linkSel.classed("hover", false); });

    nodeSel.append("rect")
      .attr("x", (d) => d.x0).attr("y", (d) => d.y0)
      .attr("width", (d) => d.x1 - d.x0).attr("height", (d) => Math.max(1, d.y1 - d.y0))
      .attr("rx", 2)
      .attr("fill", (d) => `var(${d.color})`);
    nodeSel.append("rect") // wider invisible hit target
      .attr("x", (d) => d.x0 - 6).attr("y", (d) => d.y0 - 2)
      .attr("width", (d) => d.x1 - d.x0 + 12).attr("height", (d) => Math.max(10, d.y1 - d.y0 + 4))
      .attr("fill", "transparent");

    // Labels: first column to the left of nodes, everything else to the right.
    const gap = lastLayer > 0 ? (W - m.left - m.right) / lastLayer : W;
    const charsFor = (layer) => Math.floor(((layer === lastLayer || (layer === 0 && lastLayer > 0)) ? labelRoom - 8 : gap - 28) / 6.6);
    nodeSel.append("text")
      .attr("y", (d) => (d.y0 + d.y1) / 2).attr("dy", "0.35em")
      .each(function (d) {
        const t = d3.select(this);
        const left = d.layer === 0 && lastLayer > 0;
        t.attr("x", left ? d.x0 - 6 : d.x1 + 6).attr("text-anchor", left ? "end" : "start");
        const room = Math.max(6, charsFor(d.layer) + (d.role === "focus" ? 8 : 0));
        const val = fmtMoney(d.ref.value);
        if (room >= 18) {
          t.append("tspan").text(truncate(d.name, room - val.length - 2));
          t.append("tspan").attr("class", "v").text(`  ${val}`);
        } else t.append("tspan").text(truncate(d.name, room));
      });
    // Hide labels that would collide with the one above in the same column.
    d3.groups(graph.nodes, (d) => d.layer).forEach(([, col]) => {
      let last = -Infinity;
      col.slice().sort((a, b) => a.y0 - b.y0).forEach((d) => {
        const mid = (d.y0 + d.y1) / 2;
        d._hideLabel = d.role !== "focus" && mid - last < 13;
        if (!d._hideLabel) last = mid;
      });
    });
    nodeSel.select("text").attr("display", (d) => (d._hideLabel ? "none" : null));

    el.hint.textContent = negHint(focus)
      + "Click a node to re-center on it. Arrows above add upstream/downstream levels"
      + (down > 1 ? "; deeper levels show only the largest branches." : ".");
  }

  function clickSankey(d) {
    hideTip();
    switch (d.role) {
      case "desc": navigate(d.ref, { group: d.via || null }); break;
      case "ancestor": navigate(d.ref, { group: d.ref._viaGroup || null }); break;
      case "rest": navigate(d.ref._goTo, { group: d.ref._goTo._viaGroup || null }); break;
      case "inflow": state.selected = d.ref; renderDetails(); break;
      case "focus": state.selected = state.focus; renderDetails(); break;
    }
  }

  function changeDepth(kind) {
    const f = state.focus;
    const eu = Math.min(state.up, maxUp(f)), ed = Math.min(state.down, maxDown(f));
    if (kind === "up") state.up = eu + 1;
    if (kind === "down") state.down = ed + 1;
    if (kind === "up-all") state.up = Infinity;
    if (kind === "down-all") state.down = Infinity;
    if (kind === "reset") state.up = state.down = 1;
    commit();
  }

  // ---------------------------------------------------------------- render: details pane
  function renderDetails() {
    const d = state.data, sel = state.selected;
    if (!d || !sel) return;
    const rootVal = state.root.value;
    let html = "";

    if (sel.parent === undefined) {
      // Inflow (funding source) — no hierarchy, just context.
      const inflowTotal = d3.sum(state.root.inflows, (f) => f.value);
      html += `<div class="kicker">${esc(d.inflowLabel || "Inflow")}</div>
        <h2>${esc(sel.name)}</h2>
        <div class="hero">${fmtMoney(sel.value)}</div>
        <div class="hero-sub">Flows into ${esc(state.root.name)}</div>
        <div class="stats">
          <div class="stat"><div class="label">Share of all funding</div><div class="value">${fmtPctPrecise(sel.value / inflowTotal)}</div></div>
          <div class="stat"><div class="label">Relative to ${esc(d.totalLabel || "total")}</div><div class="value">${fmtPctPrecise(sel.value / rootVal)}</div></div>
        </div>
        <p class="note muted">Click the center node to return to its details.</p>`;
      html += sourceBlock(d);
      el.details.innerHTML = html;
      return;
    }

    const node = sel;
    const par = parentOf(node);
    const path = pathOf(node).slice(0, -1).map((n) => n.name).join(" › ");
    html += `<div class="kicker">${esc(levelName(node))}</div>
      <h2>${esc(node.name)}</h2>
      <div class="path">${esc(path || d.subtitle || "")}</div>
      <div class="hero">${fmtMoney(node.value)}</div>
      <div class="hero-sub">${node.value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })} net</div>`;

    const stats = [];
    if (!node.parent) {
      (d.summary || []).slice(1).forEach((s) => stats.push([s.label, fmtMoney(s.value)]));
    } else {
      stats.push(["Share of parent", fmtPctPrecise(node.value / par.value)]);
      stats.push([`Share of ${d.totalLabel || "total"}`, fmtPctPrecise(node.value / rootVal)]);
    }
    if (node.prior != null && node.prior !== 0) {
      const ch = (node.value - node.prior) / Math.abs(node.prior);
      stats.push([d.priorLabel || "Prior period", fmtMoney(node.prior)]);
      stats.push([`Change vs ${d.priorLabel || "prior"}`, `<span class="delta">${ch >= 0 ? "▲" : "▼"} ${fmtPctPrecise(Math.abs(ch))}</span>`]);
    }
    const kids = node.children || [];
    if (kids.length) stats.push(["Sub-items", `${kids.length}`]);
    html += `<div class="stats">${stats.map(([l, v]) => `<div class="stat"><div class="label">${esc(l)}</div><div class="value">${v}</div></div>`).join("")}</div>`;

    if (node.facts && node.facts.length) {
      const ftot = d3.sum(node.facts, (f) => Math.max(0, f.value));
      html += `<div class="section"><h3>By fund type</h3><ul class="comp-list">${node.facts.map((f) => `<li class="${f.value <= 0 ? "neg" : ""}">
        <div class="row-btn" style="cursor:default"><span class="row-name">${esc(f.label)}</span><span class="row-val">${fmtMoney(f.value)}</span><span class="row-pct">${f.value > 0 ? fmtPct(f.value / ftot) : ""}</span></div>
        ${f.value > 0 ? `<div class="share-bar"><span style="width:${Math.max(0.5, (f.value / ftot) * 100)}%"></span></div>` : ""}</li>`).join("")}</ul></div>`;
    }

    if (node.series && node.series.some((v) => v !== 0)) {
      html += `<div class="section"><h3>${esc(d.periodName || "Over time")}</h3>${barsSvg(node.series, d.periodLabels || [])}
        ${d.periodNote ? `<p class="note">${esc(d.periodNote)}</p>` : ""}</div>`;
    }

    if (kids.length) {
      const pos = kids.filter((c) => c.value > 0).sort((a, b) => b.value - a.value);
      const neg = kids.filter((c) => c.value <= 0).sort((a, b) => a.value - b.value);
      const posTotal = d3.sum(pos, (c) => c.value);
      const row = (c, share) => `<li class="${c.value <= 0 ? "neg" : ""}">
          <button type="button" class="row-btn" data-idx="${kids.indexOf(c)}">
            <span class="row-name" title="${esc(c.name)}">${esc(c.name)}</span>
            <span class="row-val">${fmtMoney(c.value)}</span>
            <span class="row-pct">${share == null ? "" : fmtPct(share)}</span>
          </button>
          ${share != null ? `<div class="share-bar"><span style="width:${Math.max(0.5, share * 100)}%"></span></div>` : ""}
        </li>`;
      html += `<div class="section"><h3>Composition (${pos.length} item${pos.length === 1 ? "" : "s"})</h3>
        <ul class="comp-list">${pos.map((c) => row(c, c.value / posTotal)).join("")}</ul>`;
      if (neg.length) {
        html += `<h3 style="margin-top:14px">Offsets &amp; negative lines</h3>
          <ul class="comp-list">${neg.map((c) => row(c, null)).join("")}</ul>
          <p class="note">These reduce the net total (${fmtMoney(posTotal)} gross positive → ${fmtMoney(node.value)} net) and are not drawn in the charts.</p>`;
      }
      html += `</div>`;
    }

    if (!node.parent && d.breakdowns) {
      d.breakdowns.forEach((b) => {
        const tot = d3.sum(b.items.filter((i) => i.value > 0), (i) => i.value);
        html += `<div class="section"><h3>${esc(b.title)}</h3><ul class="comp-list">${b.items.slice().sort((a, c) => c.value - a.value).map((i) => `<li class="${i.value <= 0 ? "neg" : ""}">
          <div class="row-btn" style="cursor:default"><span class="row-name" title="${esc(i.name)}">${esc(i.name)}</span><span class="row-val">${fmtMoney(i.value)}</span><span class="row-pct">${i.value > 0 ? fmtPct(i.value / tot) : ""}</span></div></li>`).join("")}</ul></div>`;
      });
    }

    html += sourceBlock(d);
    el.details.innerHTML = html;

    el.details.querySelectorAll(".comp-list button[data-idx]").forEach((b) => {
      const c = kids[+b.dataset.idx];
      b.onclick = () => {
        if (c.value > 0) navigate(c);
        else { state.selected = c; c._viaGroup = null; renderDetails(); } // offsets: details only
      };
    });
    el.details.querySelectorAll(".bars-svg g[data-i]").forEach((g) => {
      const i = +g.dataset.i;
      g.addEventListener("mousemove", (e) => showTip(e, `<div class="t-name">${esc((d.periodLabels || [])[i] || `Period ${i + 1}`)}</div><div class="t-val">${fmtMoney(node.series[i])}</div>`));
      g.addEventListener("mouseleave", hideTip);
    });
  }

  function barsSvg(series, labels) {
    const W = 360, H = 130, mt = 8, mb = 20, ml = 44;
    const max = Math.max(0, d3.max(series)), min = Math.min(0, d3.min(series));
    const y = d3.scaleLinear().domain([min, max]).nice(3).range([H - mb, mt]);
    const x = d3.scaleBand().domain(d3.range(series.length)).range([ml, W]).paddingInner(0.25);
    const ticks = y.ticks(3);
    let s = `<svg class="bars-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart of monthly values">`;
    ticks.forEach((t) => {
      s += `<line class="${t === 0 ? "base" : "grid"}" x1="${ml}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/>
            <text x="${ml - 6}" y="${y(t)}" dy="0.32em" text-anchor="end">${fmtMoney(t)}</text>`;
    });
    if (!ticks.includes(0)) s += `<line class="base" x1="${ml}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>`;
    series.forEach((v, i) => {
      const h = Math.max(1, Math.abs(y(v) - y(0)));
      const bw = x.bandwidth();
      s += `<g data-i="${i}"><rect class="hit" x="${x(i) - 2}" y="${mt}" width="${bw + 4}" height="${H - mb - mt}"/>
            <rect class="bar${v < 0 ? " neg" : ""}" x="${x(i)}" y="${v < 0 ? y(0) : y(v)}" width="${bw}" height="${h}" rx="2"/></g>`;
      if (i % 2 === 0 || series.length <= 6) {
        s += `<text x="${x(i) + bw / 2}" y="${H - 6}" text-anchor="middle">${esc((labels[i] || "").split(" ")[0])}</text>`;
      }
    });
    return s + `</svg>`;
  }

  function sourceBlock(d) {
    const s = d.source || {};
    return `<div class="source">
      <div class="kicker">Source</div>
      <div><strong>${esc(s.publisher || "")}</strong></div>
      <div>${esc(s.name || "")}</div>
      ${s.url ? `<div><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.url)}</a></div>` : ""}
      ${s.retrieved ? `<div class="muted">Retrieved ${esc(s.retrieved)}${s.api ? ` via the <a href="${esc(s.api)}" target="_blank" rel="noopener">${esc(s.apiLabel || "API")}</a>` : ""}</div>` : ""}
      ${s.notes && s.notes.length ? `<details><summary>Methodology notes</summary><ul>${s.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></details>` : ""}
    </div>`;
  }

  // ---------------------------------------------------------------- sources & controls
  function renderSourceSwitch() {
    el.sourceSwitch.innerHTML = "";
    state.sources.forEach((s) => {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "radio");
      b.textContent = s.label;
      b.setAttribute("aria-checked", String(s.id === state.sourceId));
      b.onclick = async () => {
        if (s.id === state.sourceId) return;
        await loadSource(s.id);
        if (state.root) { state.focus = state.selected = state.root; }
        commit();
      };
      el.sourceSwitch.appendChild(b);
    });
  }

  function renderViewSwitch() {
    el.viewSwitch.querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-checked", String(b.dataset.view === state.view));
      b.onclick = () => {
        if (state.view === b.dataset.view) return;
        state.view = b.dataset.view;
        renderViewSwitch();
        commit();
      };
    });
  }

  /** Fetch a dataset and make it current (focus at its root). Does not touch history. */
  async function loadSource(id) {
    state.sourceId = id;
    renderSourceSwitch();
    state.data = state.root = state.focus = state.selected = null;
    const src = state.sources.find((s) => s.id === id);
    if (!src || !src.file) {
      el.breadcrumb.innerHTML = "";
      el.hint.textContent = "";
      el.chart.innerHTML = `<div class="empty"><div><h2>No data file</h2><p>Check this source's entry in <code>data/sources.json</code>.</p></div></div>`;
      el.details.innerHTML = "";
      return;
    }
    el.chart.innerHTML = `<div class="empty">Loading…</div>`;
    try {
      const res = await fetch(src.file);
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const data = await res.json();
      state.data = data;
      state.root = decorate(data.root);
      state.focus = state.selected = state.root;
      el.subtitle.textContent = data.title + (data.subtitle ? ` — ${data.subtitle}` : "");
    } catch (err) {
      el.chart.innerHTML = `<div class="empty"><div><h2>Couldn’t load ${esc(src.label)}</h2><p>${esc(err.message)}<br>Serve this folder over HTTP (e.g. <code>python3 -m http.server</code>) rather than opening the file directly.</p></div></div>`;
    }
  }

  async function init() {
    setupCollapse();
    renderViewSwitch();
    try {
      const res = await fetch("data/sources.json");
      state.sources = await res.json();
    } catch {
      state.sources = [{ id: "us-2025", label: "US FY2025", file: "data/us_budget_2025.json" }];
    }

    // History: each move pushes an entry; Back (browser or in-app) restores from the URL.
    state.histN = (history.state && history.state.n) || 0;
    await applyURL();
    history.replaceState({ n: state.histN }, "", currentURL());
    window.addEventListener("popstate", (e) => {
      state.histN = (e.state && e.state.n) || 0;
      applyURL();
    });
    el.back.onclick = () => history.back();
    el.jump.onchange = () => {
      const c = el.jump._items[+el.jump.value];
      if (!c || el.jump.value === "") return;
      navigate(c, el.jump._center.synthetic ? { group: el.jump._center } : {});
    };
    el.depthCtl.querySelectorAll("button[data-depth]").forEach((b) => { b.onclick = () => changeDepth(b.dataset.depth); });
    el.depthReset.onclick = () => changeDepth("reset");

    let t, lastW = 0, lastH = 0;
    const rerender = () => { clearTimeout(t); t = setTimeout(() => state.root && renderChart(), 120); };
    // The chart's box is sized by the layout, not by its content, so height changes are safe to follow.
    new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width), h = Math.round(entry.contentRect.height);
      if (w !== lastW || Math.abs(h - lastH) > 2) { lastW = w; lastH = h; rerender(); }
    }).observe(el.chart);
    window.addEventListener("resize", rerender);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", rerender);
  }

  // Collapsible top-bar controls (mobile) and details pane; state is a per-viewer convenience.
  function setupCollapse() {
    const store = {
      get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
      set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage unavailable */ } },
    };
    const wire = (btn, cls, key, what) => {
      const apply = (collapsed) => {
        document.body.classList.toggle(cls, collapsed);
        btn.setAttribute("aria-expanded", String(!collapsed));
        btn.title = `${collapsed ? "Show" : "Hide"} ${what}`;
        btn.setAttribute("aria-label", btn.title);
      };
      apply(store.get(key) === "1");
      btn.onclick = () => {
        const collapsed = !document.body.classList.contains(cls);
        apply(collapsed);
        store.set(key, collapsed ? "1" : "0");
      };
    };
    wire(el.controlsToggle, "controls-collapsed", "pie-slicer:controls-collapsed", "controls");
    wire(el.detailsToggle, "details-collapsed", "pie-slicer:details-collapsed", "details");
  }

  init();
})();
