"use strict";

const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { version: appVersion } = require("./package.json");

const DEFAULT_DELAY_MS = clampDelay(process.env.ORIGIN_DELAY_MS, 450);
const MAX_DELAY_MS = 3000;
const APP_INSTANCE = process.env.APP_INSTANCE || os.hostname();
const ALLOWED_REGIONS = ["us-east-1", "ap-south-1", "eu-west-1"];

const REGION_CATALOG = {
  "us-east-1": [
    { sku: "ec2-t3-small", label: "General purpose compute", zone: "N. Virginia", unitPriceUsd: "0.0208/hr" },
    { sku: "ebs-gp3-100", label: "SSD block volume 100 GB", zone: "N. Virginia", unitPriceUsd: "0.0800/GB-mo" },
    { sku: "alb-l7-std", label: "Application load balancer", zone: "N. Virginia", unitPriceUsd: "0.0225/hr" },
  ],
  "ap-south-1": [
    { sku: "ec2-t3-small", label: "General purpose compute", zone: "Mumbai", unitPriceUsd: "0.0224/hr" },
    { sku: "ebs-gp3-100", label: "SSD block volume 100 GB", zone: "Mumbai", unitPriceUsd: "0.0912/GB-mo" },
    { sku: "alb-l7-std", label: "Application load balancer", zone: "Mumbai", unitPriceUsd: "0.0243/hr" },
  ],
  "eu-west-1": [
    { sku: "ec2-t3-small", label: "General purpose compute", zone: "Ireland", unitPriceUsd: "0.0228/hr" },
    { sku: "ebs-gp3-100", label: "SSD block volume 100 GB", zone: "Ireland", unitPriceUsd: "0.0880/GB-mo" },
    { sku: "alb-l7-std", label: "Application load balancer", zone: "Ireland", unitPriceUsd: "0.0252/hr" },
  ],
};

function clampDelay(raw, fallback) {
  const num = Number(raw);
  if (raw === undefined || raw === "" || !Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(MAX_DELAY_MS, Math.trunc(num)));
}

function parseDelayQuery(raw, fallback) {
  if (raw === undefined || raw === "") return { ok: true, value: fallback };
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    return { ok: false, message: "Query parameter delay must be a whole number between 0 and 3000." };
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DELAY_MS) {
    return { ok: false, message: "Query parameter delay must be between 0 and 3000 ms." };
  }
  return { ok: true, value };
}

function parseRegion(req) {
  const raw = req.query.region ?? req.get("x-demo-region") ?? "us-east-1";
  if (typeof raw !== "string") return { ok: false, message: "Region must be one of: " + ALLOWED_REGIONS.join(", ") + "." };
  const value = raw.trim().toLowerCase();
  if (!ALLOWED_REGIONS.includes(value)) {
    return { ok: false, message: "Unsupported region. Allowed values: " + ALLOWED_REGIONS.join(", ") + "." };
  }
  return { ok: true, value };
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortId() {
  return crypto.randomBytes(4).toString("hex");
}

function createApp(options = {}) {
  const defaultDelayMs = options.defaultDelayMs ?? DEFAULT_DELAY_MS;
  const instance = options.instance ?? APP_INSTANCE;
  const app = express();

  app.disable("x-powered-by");
  // Let Express generate ETags only on /api/cache/etag so Nginx caching demos stay explicit.
  app.set("etag", false);
  app.set("trust proxy", 1);

  app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "same-origin");
    next();
  });

  const startedAt = new Date().toISOString();
  const state = {
    totalOriginHits: 0,
    hitsByRoute: {
      public: 0,
      short: 0,
      "no-store": 0,
      etag: 0,
      vary: 0,
    },
    etagVersion: 1,
    lastEtagUpdatedAt: startedAt,
  };

  function detectProxyHeaders(req) {
    const names = ["x-forwarded-for", "x-forwarded-proto", "x-real-ip", "via", "x-nginx-proxy"];
    return names.filter((name) => Boolean(req.get(name)));
  }

  function recordHit(routeKey, delayMs) {
    state.totalOriginHits += 1;
    state.hitsByRoute[routeKey] += 1;
    const reqId = shortId();
    const generatedAt = new Date().toISOString();
    return { reqId, generatedAt, delayMs };
  }

  function setOriginHeaders(res, meta) {
    res.set("X-Origin-Request-Id", meta.reqId);
    res.set("X-Origin-Generated-At", meta.generatedAt);
    res.set("X-Origin-Delay-Ms", String(meta.delayMs));
    res.set("X-Origin-Instance", instance);
  }

  function handleNoStore(res) {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");
  }

  app.get("/health", (req, res) => {
    handleNoStore(res);
    res.json({
      status: "ok",
      service: "nginx-cache-lab",
      version: appVersion,
      instance,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.get("/api/stats", (req, res) => {
    handleNoStore(res);
    res.json({
      instance,
      version: appVersion,
      startedAt,
      defaultDelayMs,
      totalOriginHits: state.totalOriginHits,
      hitsByRoute: { ...state.hitsByRoute },
      etagVersion: state.etagVersion,
      lastEtagUpdatedAt: state.lastEtagUpdatedAt,
      proxyHeadersSeen: detectProxyHeaders(req),
      allowedRegions: ALLOWED_REGIONS,
    });
  });

  app.post("/api/stats/reset", (req, res) => {
    handleNoStore(res);
    state.totalOriginHits = 0;
    for (const key of Object.keys(state.hitsByRoute)) state.hitsByRoute[key] = 0;
    state.etagVersion = 1;
    state.lastEtagUpdatedAt = new Date().toISOString();
    res.json({
      reset: true,
      totalOriginHits: 0,
      hitsByRoute: { ...state.hitsByRoute },
      etagVersion: state.etagVersion,
    });
  });

  app.get("/api/cache/public", async (req, res) => {
    const parsed = parseDelayQuery(req.query.delay, defaultDelayMs);
    if (!parsed.ok) return res.status(400).json({ error: "invalid_delay", message: parsed.message });

    await sleep(parsed.value);
    const meta = recordHit("public", parsed.value);
    res.set("Cache-Control", "public, max-age=60, s-maxage=60");
    setOriginHeaders(res, meta);
    return res.json({
      endpoint: "/api/cache/public",
      cachePolicy: "public, max-age=60, s-maxage=60",
      originRequestId: meta.reqId,
      generatedAt: meta.generatedAt,
      originDelayMs: meta.delayMs,
      instance,
      note: "Static fixture catalog for demonstrating Nginx proxy_cache reuse over 60 seconds.",
      items: REGION_CATALOG["us-east-1"],
    });
  });

  app.get("/api/cache/short", async (req, res) => {
    const parsed = parseDelayQuery(req.query.delay, defaultDelayMs);
    if (!parsed.ok) return res.status(400).json({ error: "invalid_delay", message: parsed.message });

    await sleep(parsed.value);
    const meta = recordHit("short", parsed.value);
    res.set("Cache-Control", "public, max-age=10, s-maxage=10");
    setOriginHeaders(res, meta);
    return res.json({
      endpoint: "/api/cache/short",
      cachePolicy: "public, max-age=10, s-maxage=10",
      originRequestId: meta.reqId,
      generatedAt: meta.generatedAt,
      originDelayMs: meta.delayMs,
      instance,
      ttlSeconds: 10,
      note: "Short TTL response for watching MISS, HIT, and EXPIRED transitions.",
      snapshotSeq: state.hitsByRoute.short,
    });
  });

  app.get("/api/cache/no-store", async (req, res) => {
    const parsed = parseDelayQuery(req.query.delay, defaultDelayMs);
    if (!parsed.ok) return res.status(400).json({ error: "invalid_delay", message: parsed.message });

    await sleep(parsed.value);
    const meta = recordHit("no-store", parsed.value);
    handleNoStore(res);
    setOriginHeaders(res, meta);
    return res.json({
      endpoint: "/api/cache/no-store",
      cachePolicy: "no-store, no-cache, must-revalidate",
      originRequestId: meta.reqId,
      generatedAt: meta.generatedAt,
      originDelayMs: meta.delayMs,
      instance,
      note: "Always bypasses shared caches. Every request returns a fresh origin ID.",
      nonce: crypto.randomUUID(),
    });
  });

  app.get("/api/cache/etag", async (req, res) => {
    const parsed = parseDelayQuery(req.query.delay, defaultDelayMs);
    if (!parsed.ok) return res.status(400).json({ error: "invalid_delay", message: parsed.message });

    const digest = crypto
      .createHash("sha256")
      .update(`etag-demo:v${state.etagVersion}:${state.lastEtagUpdatedAt}`)
      .digest("hex")
      .slice(0, 16);
    const etag = `"v${state.etagVersion}-${digest}"`;
    const ifNoneMatch = req.get("if-none-match");

    res.set("Cache-Control", "public, max-age=0, must-revalidate");
    res.set("ETag", etag);

    if (ifNoneMatch && ifNoneMatch.split(",").some((tag) => tag.trim() === etag || tag.trim() === "*")) {
      const meta = recordHit("etag", 0);
      setOriginHeaders(res, meta);
      return res.status(304).end();
    }

    await sleep(parsed.value);
    const meta = recordHit("etag", parsed.value);
    setOriginHeaders(res, meta);
    return res.json({
      endpoint: "/api/cache/etag",
      cachePolicy: "public, max-age=0, must-revalidate",
      etag,
      etagVersion: state.etagVersion,
      lastEtagUpdatedAt: state.lastEtagUpdatedAt,
      originRequestId: meta.reqId,
      generatedAt: meta.generatedAt,
      originDelayMs: meta.delayMs,
      instance,
      note: "Send If-None-Match to verify 304 Not Modified, or bump the ETag version to force 200 OK.",
    });
  });

  app.post("/api/cache/etag/bump", (req, res) => {
    handleNoStore(res);
    state.etagVersion += 1;
    state.lastEtagUpdatedAt = new Date().toISOString();
    res.json({
      etagVersion: state.etagVersion,
      lastEtagUpdatedAt: state.lastEtagUpdatedAt,
    });
  });

  app.get("/api/cache/vary", async (req, res) => {
    const parsedDelay = parseDelayQuery(req.query.delay, defaultDelayMs);
    if (!parsedDelay.ok) return res.status(400).json({ error: "invalid_delay", message: parsedDelay.message });

    const parsedRegion = parseRegion(req);
    if (!parsedRegion.ok) return res.status(400).json({ error: "invalid_region", message: parsedRegion.message });

    await sleep(parsedDelay.value);
    const meta = recordHit("vary", parsedDelay.value);
    res.set("Cache-Control", "public, max-age=60, s-maxage=60");
    res.set("Vary", "X-Demo-Region");
    res.set("X-Demo-Region", parsedRegion.value);
    setOriginHeaders(res, meta);
    return res.json({
      endpoint: "/api/cache/vary",
      cachePolicy: "public, max-age=60, s-maxage=60",
      varyHeader: "X-Demo-Region",
      region: parsedRegion.value,
      originRequestId: meta.reqId,
      generatedAt: meta.generatedAt,
      originDelayMs: meta.delayMs,
      instance,
      note: "Illustrative AWS region reference rows keyed by the X-Demo-Region header.",
      items: REGION_CATALOG[parsedRegion.value],
    });
  });

  app.use("/api", (req, res) => {
    handleNoStore(res);
    res.status(404).json({ error: "not_found", message: `Unknown API route: ${req.method} ${req.originalUrl}` });
  });

  app.use(
    express.static(path.join(__dirname, "public"), {
      maxAge: 0,
      etag: true,
    })
  );

  // SPA/index fallback for unexpected GET paths outside /api.
  app.use((req, res, next) => {
    if (req.method !== "GET") return next();
    res.sendFile(path.join(__dirname, "public", "index.html"));
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    handleNoStore(res);
    return res.status(500).json({ error: "internal_error", message: "Unexpected server error." });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "0.0.0.0";
  const app = createApp();
  const server = app.listen(port, host, () => {
    console.log(`Nginx Cache Lab origin listening on http://${host}:${port} (default delay ${DEFAULT_DELAY_MS} ms, instance ${APP_INSTANCE})`);
  });
  server.on("error", (err) => {
    console.error(`Failed to bind http://${host}:${port}: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { createApp };
