"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("./server");

let server;
let baseUrl;

before(async () => {
  const app = createApp({ defaultDelayMs: 10, instance: "test-origin" });
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

describe("Nginx Cache Lab origin API", () => {
  it("serves /health without caching", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") || "", /no-store/);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.instance, "test-origin");
  });

  it("sets public 60s cache headers without faking X-Cache-Status", async () => {
    const res = await fetch(`${baseUrl}/api/cache/public?delay=5`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-cache-status"), null);
    assert.equal(res.headers.get("cache-control"), "public, max-age=60, s-maxage=60");
    assert.ok(res.headers.get("x-origin-request-id"));
    assert.equal(res.headers.get("x-origin-instance"), "test-origin");
    const body = await res.json();
    assert.equal(body.originDelayMs, 5);
    assert.equal(body.items.length, 3);
  });

  it("sets short 10s TTL cache headers", async () => {
    const res = await fetch(`${baseUrl}/api/cache/short?delay=0`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=10, s-maxage=10");
  });

  it("marks /api/cache/no-store uncacheable and produces fresh request IDs", async () => {
    const r1 = await fetch(`${baseUrl}/api/cache/no-store?delay=0`);
    const r2 = await fetch(`${baseUrl}/api/cache/no-store?delay=0`);
    assert.match(r1.headers.get("cache-control") || "", /no-store/);
    assert.notEqual(r1.headers.get("x-origin-request-id"), r2.headers.get("x-origin-request-id"));
  });

  it("supports conditional ETag 304 and version bump invalidation", async () => {
    const first = await fetch(`${baseUrl}/api/cache/etag?delay=0`);
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag);

    const conditional = await fetch(`${baseUrl}/api/cache/etag?delay=0`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(conditional.status, 304);

    const bump = await fetch(`${baseUrl}/api/cache/etag/bump`, { method: "POST" });
    assert.equal(bump.status, 200);

    const afterBump = await fetch(`${baseUrl}/api/cache/etag?delay=0`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(afterBump.status, 200);
    assert.notEqual(afterBump.headers.get("etag"), etag);
  });

  it("varies response by X-Demo-Region and rejects invalid inputs", async () => {
    const ap = await fetch(`${baseUrl}/api/cache/vary?delay=0`, {
      headers: { "X-Demo-Region": "ap-south-1" },
    });
    assert.equal(ap.status, 200);
    assert.equal(ap.headers.get("vary"), "X-Demo-Region");
    const apBody = await ap.json();
    assert.equal(apBody.region, "ap-south-1");

    const badDelay = await fetch(`${baseUrl}/api/cache/public?delay=99999`);
    assert.equal(badDelay.status, 400);

    const badRegion = await fetch(`${baseUrl}/api/cache/vary?region=mars-1`);
    assert.equal(badRegion.status, 400);

    const missing = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(missing.status, 404);
  });

  it("tracks and resets origin hits accurately", async () => {
    const beforeReset = await (await fetch(`${baseUrl}/api/stats`)).json();
    assert.ok(beforeReset.totalOriginHits >= 5);

    const reset = await (await fetch(`${baseUrl}/api/stats/reset`, { method: "POST" })).json();
    assert.equal(reset.totalOriginHits, 0);
    assert.equal(reset.etagVersion, 1);

    await fetch(`${baseUrl}/api/cache/public?delay=0`);
    const afterOne = await (await fetch(`${baseUrl}/api/stats`)).json();
    assert.equal(afterOne.totalOriginHits, 1);
    assert.equal(afterOne.hitsByRoute.public, 1);
  });
});
