# Nginx Cache Lab

Developer-side Express origin web app for demonstrating and verifying Nginx proxy caching on AWS. This repository contains application code only; Nginx configuration, AWS provisioning, TLS, and deployment scripts belong in your DevOps layer.

## Prerequisites

- Node.js 20 or later
- npm

## Run locally

```bash
npm install
npm start
```

The server listens on `http://0.0.0.0:3000` by default. Open `http://localhost:3000` to use the Cache Lab UI.

## Run tests

```bash
npm test
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `0.0.0.0` | Network interface to bind |
| `ORIGIN_DELAY_MS` | `450` | Default simulated origin delay in ms (clamped `0` to `3000`) |
| `APP_INSTANCE` | OS hostname | Reported in `X-Origin-Instance` to identify upstream nodes |

## API and caching header contract

Every `/api/cache/*` endpoint accepts an optional `?delay=<0..3000>` integer query parameter. Express default ETags are disabled so only `/api/cache/etag` emits an `ETag`.

| Method & path | Origin `Cache-Control` | Purpose |
| --- | --- | --- |
| `GET /health` | `no-store, no-cache, must-revalidate` | Fast liveness check for load balancers and Nginx upstreams |
| `GET /api/cache/public` | `public, max-age=60, s-maxage=60` | Slow cacheable catalog fixture (60 s TTL) |
| `GET /api/cache/short` | `public, max-age=10, s-maxage=10` | Short TTL response for testing `MISS` → `HIT` → `EXPIRED` |
| `GET /api/cache/no-store` | `no-store, no-cache, must-revalidate` | Uncacheable response; always reaches origin with a new ID and nonce |
| `GET /api/cache/etag` | `public, max-age=0, must-revalidate` | Emits strong `ETag`; returns `304 Not Modified` on matching `If-None-Match` |
| `POST /api/cache/etag/bump` | `no-store, no-cache, must-revalidate` | Increments the ETag version so cached validators become stale (`200 OK`) |
| `GET /api/cache/vary` | `public, max-age=60, s-maxage=60` | Sets `Vary: X-Demo-Region` (`us-east-1`, `ap-south-1`, `eu-west-1`) |
| `GET /api/stats` | `no-store, no-cache, must-revalidate` | Returns real in-memory origin hit counts, ETag version, and seen proxy headers |
| `POST /api/stats/reset` | `no-store, no-cache, must-revalidate` | Resets origin counters and ETag version back to `1` |

### Origin response headers emitted by Express

- `X-Origin-Request-Id`: unique 8-char hex ID per origin execution (unchanged across cache hits)
- `X-Origin-Generated-At`: ISO-8601 UTC timestamp when Express generated the payload
- `X-Origin-Delay-Ms`: simulated delay actually applied on the origin
- `X-Origin-Instance`: instance identifier (`APP_INSTANCE` or hostname)

### Proxy headers read by the UI (never faked by the app)

The Express app never sets `X-Cache-Status`. When you place Nginx in front of this app, expose these headers so the UI and `curl -i` can display real caching state:

- `X-Cache-Status` (for example `$upstream_cache_status`: `MISS`, `HIT`, `EXPIRED`, `BYPASS`, `REVALIDATED`, `STALE`)
- `Age` and `Via` (optional; highlighted in the Headers inspector when present)
- `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Real-IP` (used by `GET /api/stats` to distinguish direct origin vs proxied traffic)

Note: in multi-instance AWS deployments, `GET /api/stats` tracks hits in memory per Node.js process.
