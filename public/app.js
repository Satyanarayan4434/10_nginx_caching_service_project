"use strict";

const ENDPOINTS = [
  { key: "public", label: "Public cached", path: "/api/cache/public", policy: "public, max-age=60" },
  { key: "short", label: "Short TTL", path: "/api/cache/short", policy: "public, max-age=10" },
  { key: "no-store", label: "Uncacheable", path: "/api/cache/no-store", policy: "no-store" },
  { key: "etag", label: "Conditional ETag", path: "/api/cache/etag", policy: "max-age=0, must-revalidate" },
  { key: "vary", label: "Vary by region", path: "/api/cache/vary", policy: "Vary: X-Demo-Region" },
];

const HIGHLIGHT_HEADERS = new Set([
  "x-cache-status",
  "age",
  "via",
  "cache-control",
  "etag",
  "vary",
  "x-origin-request-id",
  "x-origin-generated-at",
  "x-origin-delay-ms",
  "x-origin-instance",
  "x-demo-region",
]);

const MAX_TRAIL = 25;

const state = {
  clientSends: 0,
  sequence: 0,
  selectedEntryId: null,
  lastEtag: null,
  lastByRoute: {},
  originHitsByRoute: {},
  totalOriginHits: 0,
  etagVersion: 1,
  proxyState: "direct",
  trail: [],
  busy: false,
  resetArmed: false,
  resetTimer: null,
  lastFailedKey: null,
};

const els = {
  form: document.getElementById("request-form"),
  routeRadios: Array.from(document.querySelectorAll('input[name="endpoint"]')),
  regionSelect: document.getElementById("region-select"),
  delayInput: document.getElementById("delay-input"),
  delayHelp: document.getElementById("delay-help"),
  bypassCheck: document.getElementById("bypass-check"),
  sendBtn: document.getElementById("send-btn"),
  burstBtn: document.getElementById("burst-btn"),
  bumpEtagBtn: document.getElementById("bump-etag-btn"),
  resetBtn: document.getElementById("reset-btn"),
  formStatus: document.getElementById("form-status"),
  proxyChip: document.getElementById("proxy-chip"),
  proxyNotice: document.getElementById("proxy-notice"),
  originInstance: document.getElementById("origin-instance"),
  etagVersionReadout: document.getElementById("etag-version-readout"),
  prevLatency: document.getElementById("prev-latency"),
  latencyValue: document.getElementById("latency-value"),
  readingCaption: document.getElementById("reading-caption"),
  cacheChip: document.getElementById("cache-chip"),
  cacheNote: document.getElementById("cache-note"),
  errorBanner: document.getElementById("error-banner"),
  errorMessage: document.getElementById("error-message"),
  retryBtn: document.getElementById("retry-btn"),
  metricStatus: document.getElementById("metric-status"),
  metricOriginId: document.getElementById("metric-origin-id"),
  metricGenerated: document.getElementById("metric-generated"),
  metricOriginHits: document.getElementById("metric-origin-hits"),
  metricClientSends: document.getElementById("metric-client-sends"),
  tabs: Array.from(document.querySelectorAll('[role="tab"]')),
  panels: Array.from(document.querySelectorAll('[role="tabpanel"]')),
  headersEmpty: document.getElementById("headers-empty"),
  headersTableWrap: document.getElementById("headers-table-wrap"),
  headersTbody: document.getElementById("headers-tbody"),
  bodyLabel: document.getElementById("body-label"),
  jsonPre: document.getElementById("json-pre"),
  copyJsonBtn: document.getElementById("copy-json-btn"),
  curlPre: document.getElementById("curl-pre"),
  copyCurlBtn: document.getElementById("copy-curl-btn"),
  summaryTbody: document.getElementById("summary-tbody"),
  trailEmpty: document.getElementById("trail-empty"),
  trailList: document.getElementById("trail-list"),
  clearLogBtn: document.getElementById("clear-log-btn"),
};

function getSelectedKey() {
  const checked = els.routeRadios.find((r) => r.checked);
  return checked ? checked.value : "public";
}

function getEndpointMeta(key) {
  return ENDPOINTS.find((e) => e.key === key) || ENDPOINTS[0];
}

function validateDelay() {
  const raw = els.delayInput.value.trim();
  if (!/^\d+$/.test(raw)) {
    els.delayInput.setAttribute("aria-invalid", "true");
    els.delayHelp.textContent = "Enter a whole number between 0 and 3000 ms.";
    els.delayHelp.classList.add("field-help--error");
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 3000) {
    els.delayInput.setAttribute("aria-invalid", "true");
    els.delayHelp.textContent = "Delay must stay between 0 and 3000 ms.";
    els.delayHelp.classList.add("field-help--error");
    return null;
  }
  els.delayInput.removeAttribute("aria-invalid");
  els.delayHelp.textContent = "0 to 3000 ms.";
  els.delayHelp.classList.remove("field-help--error");
  return value;
}

function formatTime(iso) {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(11, 19) + "Z";
}

function classifyCacheStatus(entry) {
  if (!entry) return { text: "Awaiting request", cls: "chip--neutral", note: "Pick an endpoint and press Send request." };
  if (entry.status === 304) return { text: "304 revalidated", cls: "chip--cool", note: "Conditional ETag matched. Origin skipped sending a body." };
  const raw = entry.cacheStatus;
  if (!raw) return { text: "direct origin", cls: "chip--neutral", note: "No X-Cache-Status header returned by Nginx yet." };
  const upper = raw.toUpperCase();
  if (upper === "HIT" || upper === "STALE") return { text: upper, cls: "chip--ok", note: "Served from Nginx proxy cache without invoking Express." };
  if (upper === "MISS" || upper === "EXPIRED") return { text: upper, cls: "chip--bad", note: "Forwarded to the Express origin and eligible for caching." };
  if (upper === "BYPASS" || upper === "REVALIDATED" || upper === "UPDATING") {
    return { text: upper, cls: "chip--accent", note: "Proxy bypassed cache or revalidated with the origin." };
  }
  return { text: upper, cls: "chip--cool", note: "Reported by upstream X-Cache-Status header." };
}

function setBusy(isBusy, label) {
  state.busy = isBusy;
  els.sendBtn.disabled = isBusy;
  els.burstBtn.disabled = isBusy;
  els.bumpEtagBtn.disabled = isBusy;
  els.resetBtn.disabled = isBusy;
  els.sendBtn.setAttribute("aria-busy", String(isBusy));
  els.sendBtn.textContent = isBusy ? label || "Sending..." : "Send request";
  els.latencyValue.classList.toggle("is-loading", isBusy);
  renderSummary();
}

function updateCurlPreview() {
  const key = getSelectedKey();
  const meta = getEndpointMeta(key);
  const rawDelay = els.delayInput.value.trim();
  const delay = /^\d+$/.test(rawDelay) ? rawDelay : "450";
  const parts = [`curl -i`];
  let url = `${window.location.origin}${meta.path}?delay=${delay}`;
  if (key === "vary") {
    parts.push(`-H "X-Demo-Region: ${els.regionSelect.value}"`);
  }
  if (els.bypassCheck.checked) {
    parts.push(`-H "Cache-Control: no-cache"`);
  }
  if (key === "etag" && state.lastEtag) {
    parts.push(`-H 'If-None-Match: ${state.lastEtag}'`);
  }
  parts.push(`"${url}"`);
  els.curlPre.textContent = parts.join(" \\\n  ");
}

function syncControls() {
  const isVary = getSelectedKey() === "vary";
  els.regionSelect.disabled = !isVary;
  updateCurlPreview();
}

function renderProxyState() {
  if (state.proxyState === "cache") {
    els.proxyChip.textContent = "Nginx cache header detected";
    els.proxyChip.className = "chip chip--cool";
    els.proxyNotice.hidden = true;
  } else if (state.proxyState === "proxy") {
    els.proxyChip.textContent = "Proxy detected, no cache header";
    els.proxyChip.className = "chip chip--accent";
    els.proxyNotice.hidden = false;
  } else {
    els.proxyChip.textContent = "Direct origin";
    els.proxyChip.className = "chip chip--neutral";
    els.proxyNotice.hidden = false;
  }
}

async function fetchStats() {
  try {
    const res = await fetch("/api/stats", { cache: "no-store" });
    if (!res.ok) return;
    if (res.headers.get("x-cache-status")) {
      state.proxyState = "cache";
    }
    const data = await res.json();
    if (state.proxyState === "direct" && (res.headers.get("via") || (Array.isArray(data.proxyHeadersSeen) && data.proxyHeadersSeen.length > 0))) {
      state.proxyState = "proxy";
    }
    state.totalOriginHits = data.totalOriginHits;
    state.originHitsByRoute = data.hitsByRoute || {};
    state.etagVersion = data.etagVersion;
    els.originInstance.textContent = data.instance || "origin";
    els.etagVersionReadout.textContent = `v${data.etagVersion}`;
    els.metricOriginHits.textContent = String(data.totalOriginHits);
    renderProxyState();
    renderSummary();
  } catch {
    els.originInstance.textContent = "unreachable";
  }
}

function buildHeadersRows(headersList) {
  els.headersTbody.textContent = "";
  const sorted = [...headersList].sort((a, b) => {
    const ah = HIGHLIGHT_HEADERS.has(a[0].toLowerCase()) ? 0 : 1;
    const bh = HIGHLIGHT_HEADERS.has(b[0].toLowerCase()) ? 0 : 1;
    if (ah !== bh) return ah - bh;
    return a[0].localeCompare(b[0]);
  });
  for (const [name, value] of sorted) {
    const tr = document.createElement("tr");
    if (HIGHLIGHT_HEADERS.has(name.toLowerCase())) tr.className = "is-proxy-header";
    const tdName = document.createElement("td");
    tdName.className = "measured";
    tdName.textContent = name;
    const tdVal = document.createElement("td");
    tdVal.className = "measured";
    tdVal.textContent = value;
    tr.append(tdName, tdVal);
    els.headersTbody.appendChild(tr);
  }
}

function renderInspector(entry) {
  if (!entry) {
    els.prevLatency.hidden = true;
    els.latencyValue.textContent = "-- ms";
    els.readingCaption.textContent = "Round-trip latency measured in the browser.";
    els.cacheChip.textContent = "Awaiting request";
    els.cacheChip.className = "chip chip--neutral";
    els.cacheNote.textContent = "Pick an endpoint and press Send request.";
    els.metricStatus.textContent = "--";
    els.metricOriginId.textContent = "--";
    els.metricGenerated.textContent = "--";
    els.headersEmpty.hidden = false;
    els.headersTableWrap.hidden = true;
    els.bodyLabel.textContent = "Captured payload";
    els.jsonPre.textContent = "No response captured yet.";
    els.copyJsonBtn.disabled = true;
    return;
  }

  if (typeof entry.previousLatencyMs === "number") {
    els.prevLatency.hidden = false;
    els.prevLatency.textContent = `${entry.previousLatencyMs} ms`;
  } else {
    els.prevLatency.hidden = true;
  }

  els.latencyValue.textContent = `${entry.latencyMs} ms`;
  els.readingCaption.textContent = `${entry.method} ${entry.urlPath}${entry.reusedOriginId ? " (same origin ID reused)" : ""}`;
  const badge = classifyCacheStatus(entry);
  els.cacheChip.textContent = badge.text;
  els.cacheChip.className = `chip ${badge.cls}`;
  els.cacheNote.textContent = badge.note;

  els.metricStatus.textContent = `${entry.status} ${entry.statusText}`.trim();
  els.metricOriginId.textContent = entry.originRequestId || "--";
  els.metricGenerated.textContent = formatTime(entry.generatedAt);
  els.metricClientSends.textContent = String(state.clientSends);

  els.headersEmpty.hidden = true;
  els.headersTableWrap.hidden = false;
  buildHeadersRows(entry.headers);

  els.bodyLabel.textContent = entry.status === 304 ? "304 Not Modified (no body returned)" : `Captured payload for #${String(entry.seq).padStart(2, "0")}`;
  if (entry.bodyText) {
    els.jsonPre.textContent = entry.bodyText;
    els.copyJsonBtn.disabled = false;
  } else {
    els.jsonPre.textContent = "Empty response body.";
    els.copyJsonBtn.disabled = true;
  }
}

function renderSummary() {
  els.summaryTbody.textContent = "";
  for (const ep of ENDPOINTS) {
    const last = state.lastByRoute[ep.key];
    const tr = document.createElement("tr");

    const tdName = document.createElement("td");
    tdName.dataset.label = "Endpoint";
    tdName.textContent = ep.label;
    const pathSpan = document.createElement("span");
    pathSpan.className = "row-sub measured";
    pathSpan.textContent = ep.path;
    tdName.appendChild(pathSpan);

    const tdPolicy = document.createElement("td");
    tdPolicy.dataset.label = "Cache-Control";
    tdPolicy.className = "measured";
    tdPolicy.textContent = ep.policy;

    const tdStatus = document.createElement("td");
    tdStatus.dataset.label = "Latest status";
    tdStatus.className = "measured";
    tdStatus.textContent = last ? `${last.status}` : "Not sent";

    const tdCache = document.createElement("td");
    tdCache.dataset.label = "X-Cache-Status";
    if (last) {
      const badge = classifyCacheStatus(last);
      const chip = document.createElement("span");
      chip.className = `chip ${badge.cls}`;
      chip.textContent = badge.text;
      tdCache.appendChild(chip);
    } else {
      tdCache.textContent = "--";
    }

    const tdLatency = document.createElement("td");
    tdLatency.dataset.label = "Latency";
    tdLatency.className = "measured";
    tdLatency.textContent = last ? `${last.latencyMs} ms` : "--";

    const tdHits = document.createElement("td");
    tdHits.dataset.label = "Origin hits";
    tdHits.className = "measured";
    tdHits.textContent = String(state.originHitsByRoute[ep.key] || 0);

    const tdAction = document.createElement("td");
    tdAction.dataset.label = "Action";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn--small";
    btn.textContent = "Run";
    btn.disabled = state.busy;
    btn.setAttribute("aria-label", `Run ${ep.label}`);
    btn.addEventListener("click", () => {
      const radio = els.routeRadios.find((r) => r.value === ep.key);
      if (radio) radio.checked = true;
      syncControls();
      runRequest(ep.key);
    });
    tdAction.appendChild(btn);

    tr.append(tdName, tdPolicy, tdStatus, tdCache, tdLatency, tdHits, tdAction);
    els.summaryTbody.appendChild(tr);
  }
}

function renderTrail() {
  els.trailList.textContent = "";
  const hasItems = state.trail.length > 0;
  els.trailEmpty.hidden = hasItems;
  els.trailList.hidden = !hasItems;
  els.clearLogBtn.disabled = !hasItems;

  for (const entry of state.trail) {
    const li = document.createElement("li");
    li.className = "trail-item";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "trail-btn";
    btn.setAttribute("aria-pressed", String(entry.id === state.selectedEntryId));
    btn.addEventListener("click", () => {
      state.selectedEntryId = entry.id;
      renderInspector(entry);
      renderTrail();
    });

    const seq = document.createElement("span");
    seq.className = "trail-seq measured";
    seq.textContent = `#${String(entry.seq).padStart(2, "0")}`;

    const route = document.createElement("span");
    route.className = "trail-route measured";
    route.textContent = `${entry.method} ${entry.urlPath}`;

    const badge = classifyCacheStatus(entry);
    const chip = document.createElement("span");
    chip.className = `chip ${badge.cls}`;
    chip.textContent = badge.text;

    const status = document.createElement("span");
    status.className = "trail-status measured";
    status.textContent = `${entry.status} ${entry.status === 304 ? "NM" : entry.status < 400 ? "OK" : "ERR"}`;

    const latency = document.createElement("span");
    latency.className = "trail-latency measured";
    latency.textContent = `${entry.latencyMs} ms`;

    const idWrap = document.createElement("span");
    idWrap.className = "trail-id measured";
    idWrap.textContent = entry.originRequestId || "--";
    if (entry.reusedOriginId) {
      const reused = document.createElement("span");
      reused.className = "trail-reuse";
      reused.textContent = "reused";
      idWrap.appendChild(reused);
    }

    const time = document.createElement("span");
    time.className = "trail-time measured";
    time.textContent = formatTime(entry.capturedAt);

    btn.append(seq, route, chip, status, latency, idWrap, time);
    li.appendChild(btn);
    els.trailList.appendChild(li);
  }
}

async function runRequest(key, { keepBusy = false } = {}) {
  const delay = validateDelay();
  if (delay === null) {
    els.delayInput.focus();
    return;
  }

  const meta = getEndpointMeta(key);
  const urlPath = `${meta.path}?delay=${delay}`;
  const reqHeaders = {};
  if (key === "vary") reqHeaders["X-Demo-Region"] = els.regionSelect.value;
  if (els.bypassCheck.checked) reqHeaders["Cache-Control"] = "no-cache";
  if (key === "etag" && state.lastEtag) reqHeaders["If-None-Match"] = state.lastEtag;

  els.errorBanner.hidden = true;
  if (!keepBusy) {
    setBusy(true, "Sending...");
    els.formStatus.textContent = "";
  }

  const prev = state.lastByRoute[key];
  const started = performance.now();

  try {
    const res = await fetch(urlPath, {
      method: "GET",
      headers: reqHeaders,
      cache: "no-store",
    });
    const latencyMs = Math.round(performance.now() - started);
    const headersList = Array.from(res.headers.entries());
    const cacheStatus = res.headers.get("x-cache-status");
    const originRequestId = res.headers.get("x-origin-request-id");
    const generatedAt = res.headers.get("x-origin-generated-at");
    const etag = res.headers.get("etag");

    if (cacheStatus) state.proxyState = "cache";
    else if (state.proxyState === "direct" && res.headers.get("via")) state.proxyState = "proxy";
    if (key === "etag" && etag) state.lastEtag = etag;

    let bodyText = "";
    if (res.status !== 304) {
      const rawText = await res.text();
      try {
        bodyText = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        bodyText = rawText;
      }
    }

    state.clientSends += 1;
    state.sequence += 1;
    const entry = {
      id: `${state.sequence}-${Date.now()}`,
      seq: state.sequence,
      key,
      method: "GET",
      urlPath,
      status: res.status,
      statusText: res.statusText || "",
      latencyMs,
      previousLatencyMs: prev ? prev.latencyMs : null,
      cacheStatus,
      originRequestId,
      reusedOriginId: Boolean(prev && originRequestId && prev.originRequestId === originRequestId && key !== "etag"),
      generatedAt,
      capturedAt: new Date().toISOString(),
      headers: headersList,
      bodyText,
    };

    state.lastByRoute[key] = entry;
    state.selectedEntryId = entry.id;
    state.trail.unshift(entry);
    if (state.trail.length > MAX_TRAIL) state.trail.pop();
    state.lastFailedKey = null;

    if (!res.ok && res.status !== 304) {
      els.errorMessage.textContent = `Origin returned ${res.status} for ${meta.path}. Check the Response JSON tab for details.`;
      els.errorBanner.hidden = false;
      state.lastFailedKey = key;
    }

    renderInspector(entry);
    renderTrail();
    updateCurlPreview();
    await fetchStats();
  } catch (err) {
    state.lastFailedKey = key;
    els.errorMessage.textContent = `Request to ${meta.path} failed (${err && err.message ? err.message : "network error"}). Confirm the Express server is running and retry.`;
    els.errorBanner.hidden = false;
    els.formStatus.textContent = "Request failed.";
  } finally {
    if (!keepBusy) setBusy(false);
  }
}

async function runBurst() {
  const key = getSelectedKey();
  const delay = validateDelay();
  if (delay === null) {
    els.delayInput.focus();
    return;
  }
  setBusy(true, "Burst 1/2...");
  els.formStatus.textContent = "Sending first request.";
  await runRequest(key, { keepBusy: true });
  els.sendBtn.textContent = "Burst 2/2...";
  els.formStatus.textContent = "Sending second request to compare.";
  await runRequest(key, { keepBusy: true });
  setBusy(false);
  els.formStatus.textContent = "Two consecutive requests recorded.";
}

async function bumpEtag() {
  setBusy(true, "Bumping...");
  try {
    const res = await fetch("/api/cache/etag/bump", { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.etagVersion = data.etagVersion;
    els.etagVersionReadout.textContent = `v${data.etagVersion}`;
    els.formStatus.textContent = `ETag bumped to v${data.etagVersion}. Next ETag request returns 200 OK.`;
  } catch {
    els.formStatus.textContent = "Could not bump ETag version. Check the server and try again.";
  } finally {
    setBusy(false);
  }
}

async function handleReset() {
  if (!state.resetArmed) {
    state.resetArmed = true;
    els.resetBtn.textContent = "Confirm reset";
    els.formStatus.textContent = "Click Confirm reset within 5 seconds to zero origin counters.";
    clearTimeout(state.resetTimer);
    state.resetTimer = setTimeout(() => {
      state.resetArmed = false;
      els.resetBtn.textContent = "Reset origin count";
    }, 5000);
    return;
  }

  clearTimeout(state.resetTimer);
  state.resetArmed = false;
  els.resetBtn.textContent = "Reset origin count";
  setBusy(true, "Resetting...");

  try {
    const res = await fetch("/api/stats/reset", { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.clientSends = 0;
    state.sequence = 0;
    state.lastEtag = null;
    state.lastByRoute = {};
    state.trail = [];
    state.selectedEntryId = null;
    els.metricClientSends.textContent = "0";
    els.errorBanner.hidden = true;
    renderInspector(null);
    renderTrail();
    await fetchStats();
    updateCurlPreview();
    els.formStatus.textContent = "Origin counters and session trail reset.";
  } catch {
    els.formStatus.textContent = "Reset failed. Check that the Express server is reachable.";
  } finally {
    setBusy(false);
  }
}

async function copyText(text, btn, defaultLabel) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Copied";
    setTimeout(() => {
      btn.textContent = defaultLabel;
    }, 1800);
  } catch {
    btn.textContent = "Copy blocked";
    setTimeout(() => {
      btn.textContent = defaultLabel;
    }, 1800);
  }
}

function activateTab(nextTab) {
  for (const tab of els.tabs) {
    const selected = tab === nextTab;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(tab.getAttribute("aria-controls"));
    if (panel) panel.hidden = !selected;
  }
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  runRequest(getSelectedKey());
});
els.routeRadios.forEach((radio) => radio.addEventListener("change", syncControls));
els.regionSelect.addEventListener("change", updateCurlPreview);
els.delayInput.addEventListener("input", () => {
  validateDelay();
  updateCurlPreview();
});
els.bypassCheck.addEventListener("change", updateCurlPreview);
els.burstBtn.addEventListener("click", runBurst);
els.bumpEtagBtn.addEventListener("click", bumpEtag);
els.resetBtn.addEventListener("click", handleReset);
els.retryBtn.addEventListener("click", () => runRequest(state.lastFailedKey || getSelectedKey()));
els.copyJsonBtn.addEventListener("click", () => copyText(els.jsonPre.textContent, els.copyJsonBtn, "Copy JSON"));
els.copyCurlBtn.addEventListener("click", () => copyText(els.curlPre.textContent, els.copyCurlBtn, "Copy command"));
els.clearLogBtn.addEventListener("click", () => {
  state.trail = [];
  state.selectedEntryId = null;
  renderTrail();
  renderInspector(null);
  els.formStatus.textContent = "Session trail cleared. Origin counters remain unchanged.";
});

els.tabs.forEach((tab, index) => {
  tab.addEventListener("click", () => activateTab(tab));
  tab.addEventListener("keydown", (event) => {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % els.tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + els.tabs.length) % els.tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = els.tabs.length - 1;
    else return;
    event.preventDefault();
    activateTab(els.tabs[next]);
    els.tabs[next].focus();
  });
});

syncControls();
renderSummary();
fetchStats();
