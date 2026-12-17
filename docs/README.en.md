# Cloudflare-Edgetunnel — Local Web Deployment & IP Optimization Wizard

<p align="center">
  <strong>Self-contained VLESS over WebSocket runtime · Official Cloudflare CLI <code>cf 1.0.0</code> · 320-IP 4D Optimization</strong>
</p>

<p align="center">
  <a href="release-notes-v2.0.0.md"><img src="https://img.shields.io/badge/release-v2.0.0-2563eb?style=flat-square" alt="Release v2.0.0"></a>
  <img src="https://img.shields.io/badge/Cloudflare%20CLI-cf%201.0.0-f38020?style=flat-square" alt="Cloudflare CLI cf 1.0.0">
  <img src="https://img.shields.io/badge/node-22.23%2B%20%7C%2024.22%2B%20%7C%2026.12%2B-339933?style=flat-square" alt="Node.js">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-111827?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="../README.md">简体中文</a> · <strong>English</strong> · <a href="release-notes-v2.0.0.md">v2.0.0 Release Notes</a>
</p>

Cloudflare-Edgetunnel builds and deploys an independently maintained VLESS-over-WebSocket node and subscription generator on Cloudflare Pages and KV. Everything is bundled directly from this repository—no upstream worker downloads, no redundant admin panel, and no external subscription converters.

> Open-source tooling; Cloudflare resource limits and platform rules apply, and you need your own domain.

## Live Demo (v2.0.0)

Follow all five steps from authentication to subscription import, including balanced node selection and exit IP checks. The measurements come from a live deployment. The domain, UUID, and subscription token are examples. The latency colors are specific to this demo.

<p align="center">
  <img src="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.webp?v=5ffe6933" width="840" alt="Cloudflare-Edgetunnel v2.0.0 Demo">
  <br>
  <a href="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.mp4?v=9b40e17d">Watch the full demo with sound · MP4 · 15 s</a>
</p>

> Want to preview the UI without touching Cloudflare? Start the app and visit `http://localhost:3000/?demo=1`.

---

## What Changed in v2.0.0 (vs. v1.0.0)

`v2.0.0` is an architectural rewrite focused on independence, performance, and real-world reliability:

| Area | v1.0.0 | v2.0.0 (Rewritten) |
|---|---|---|
| **Cloudflare CLI** | Depended on `wrangler 4.x` | Migrated to the latest official Cloudflare CLI **`cf 1.0.0`**; Wrangler removed completely with built-in content-hash asset upload, manifest generation, and Worker bundle direct upload |
| **Upstream & Core** | Fetched upstream `_worker.js` with legacy admin dashboard | **100% independent codebase** (detached from fork), legacy admin UI removed; backend source reduced by **23.7%**, Worker bundle size reduced by **42.8%**, repeated YAML export up to **165× faster** |
| **IP Optimization** | Single-dimension TLS handshake latency | **4-dimension Balanced ranking** (**Reachability → Stability → Download Speed → Latency**); scans all 320 candidate IPs with 4-round probing, max consecutive failure & under-load latency tracking, automatic 429/handshake retry, threshold guard, and **macOS physical NIC binding** so existing tunnels never skew results |
| **Routing Groups** | Single proxy group | Built-in **Google (incl. Gemini & YouTube), X (4-round homepage check), Telegram, GitHub, and Streaming** groups plus Auto/Manual selectors, region-aware naming, and multi-region coverage |
| **Import & Reuse** | Subscription URL only; re-optimization required re-deploy | Import via **Subscription URL, QR Code, or YAML file**; new **"Use Existing Node"** entry in Step 3 for re-optimization without redeploying; **zero background cron jobs or client hooks** |
| **Test Coverage** | No automated test suite | **54 automated tests** covering local `workerd` runtime, VLESS protocol, subscription generation, Mihomo validation, and responsive UI flows |

---

## Key Capabilities

### 1. Five-Step Local Web Wizard
`Authenticate → Configure Domain & UUID → Deploy / Use Existing Node → Optimize IPs → Import Subscription`
- Automatically provisions or reuses KV namespaces, Pages projects, custom domains, and DNS records.
- Step 3 includes **"Use Existing Node"** so you can inspect and re-optimize an already deployed node without triggering a new Pages release.
- Step 5 supports **Subscription URL** (for FlClash / Mihomo auto-refresh), **QR Code** (scan or save PNG), and **YAML snapshot download**.

### 2. Real-World 4D IP Optimization
Step 4 groups rules into **Performance** (`latency`, `speed`, `balanced`) and **Service** (`google`, `gemini`, `twitter`/X):
- **Balanced Mode** scans all 320 candidate IPs, retries initial TLS handshake failures at lower concurrency, probes all five services (**Google, X, Telegram, GitHub, Streaming**) across 4 consecutive rounds, measures download throughput via [OVHcloud Roubaix](https://proof.ovh.net/) while simultaneously probing under-load latency, and automatically backs off on HTTP 429 rate limits.
- **Strict Ordering**: `Reachable Services → Stability (longest consecutive failure streak → pass rate → under-load latency delta) → Download Mbps → Idle Median Latency`.
- **Safe Write Guard**: Only updates KV once every target service meets the minimum 5-distinct-IP 4-round + download threshold; otherwise preserves the existing subscription untouched.
- **Exit diagnostics** — Step 4 can check the current subscription without updating KV. Balanced mode also checks each entry with a valid download result. Three fresh connections through the node to [IPQuery](https://ipquery.io/docs) compare exit addresses and report estimated location, ASN, operator and network type. Results apply to this destination. They do not affect ranking or publication. Missing samples are reported separately, and raw exit addresses stay in memory.
- **Zero Background Intrusion**: On macOS, probes bind directly to your active physical Wi-Fi/Ethernet IPv4 interface without changing system proxy settings. No cron jobs or client hooks are installed—simply refresh in FlClash / Mihomo after manual optimization.

---

## Prerequisites

1. **Node.js**: `22.23+`, `24.22+`, or `26.12+` (required by `cf 1.0.0`, see [package.json](../package.json)).
2. **Active Cloudflare Domain**: A domain hosted on Cloudflare with an Active zone.
3. **Scoped Cloudflare API Token**:
   - **Account permissions**: `Workers Scripts → Edit`, `Workers KV Storage → Edit`, `Cloudflare Pages → Edit`
   - **Zone permissions** (scoped to your domain): `Zone → Read`, `DNS → Edit`
   - Create it either via the official CLI (`cf auth login` → `cf accounts tokens create`) or in the [Cloudflare Dashboard](https://dash.cloudflare.com/profile/api-tokens).

---

## Quickstart

### Option 1: Local Web Wizard (Recommended)

```bash
git clone https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel.git
cd Cloudflare-Edgetunnel
npm ci
npm start
```

Open `http://localhost:3000` (or `http://localhost:3000/?demo=1` for a zero-risk walkthrough).

### Option 2: Headless CLI Deployment

```bash
CF_API_TOKEN=your-token node scripts/deploy-cli.mjs \
  --zone=example.com \
  --subdomain=cloudflare-edgetunnel \
  --optimize \
  --rule=balanced
```

Flags use `--name=value` syntax:
- `--zone`: Root domain (required)
- `--subdomain`: Subdomain label (default: `cloudflare-edgetunnel`)
- `--uuid`: Custom UUID (auto-reuses deployed UUID or generates a new one if omitted)
- `--optimize`: Run IP optimization after deployment
- `--rule`: Rule for `--optimize`: `latency` (default), `speed`, `balanced`, `google`, `gemini`, `twitter`

---

## Upgrading from v1.0.0 to v2.0.0

- **Subscription URL Compatibility**: Redeploying on the same subdomain automatically reuses your existing UUID, keeping your subscription URL unchanged.
- **Node.js Version**: Upgrade Node.js to `22.23+`, `24.22+`, or `26.12+` for `cf 1.0.0`.
- **Breaking Changes**:
  - Removed the legacy web admin dashboard (`/<UUID>`), `wrangler`, BestCF online optimizer, Telegram notifications, and third-party subscription converters.
  - Removed the `ChatGPT` group and `-GPT` tag due to Cloudflare Workers outbound TCP restrictions; merged Gemini into the **Google** group and renamed Twitter to **X**.
- **Existing Deployments**: Use **"Use Existing Node"** in Step 3 to run v2.0.0 optimization against an active deployment without re-uploading Pages.

---

## Architecture

```text
Browser (localhost:3000)
    │  fetch /api/*
    ▼
Local Express Server ──► Cloudflare REST API (Zones / Pages / KV / DNS)
                        │
                        ├─► Local bundle (esbuild) → Content-hash asset upload → cf pages deployments create
                        │                                                       └─► VLESS + Multi-group Subscriptions
                        └─► Local Optimizer (Physical NIC → 320-IP 4D Probing → KV ADD.txt / ADD.services.json)
```

Resources are named by subdomain label: `edt-pages-<label>` and `edt-kv-<label>`. Preserving both hostname and UUID preserves existing subscription links.

---

## Outbound Policy & Troubleshooting

- **Cloudflare Outbound TCP**: Cloudflare Workers restricts outbound TCP to Cloudflare IP ranges, and Section 2.2.1 of the Self-Serve Agreement covers proxy usage. Review [Workers TCP Sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations) and [Cloudflare Terms](https://www.cloudflare.com/terms/). Optional self-hosted HTTPS egress is available via `npm run egress` (`EGRESS_URL` + `EGRESS_TOKEN`).
- **Pages Error `8000119`**: Indicates new publishes are blocked on that project while the previous deployment may remain online. Use **"Use Existing Node"** in Step 3 to verify and optimize the live deployment, and contact Cloudflare with the project name, timestamp, and code if you need publishing restored.
- **Network Errors (`fetch failed`)**: Verify connectivity to `api.cloudflare.com` and check the Pages dashboard before retrying.

---

## Development, Contributing & License

- Core protocol: `runtime/tunnel.mjs` · Subscriptions: `runtime/subscription.mjs` · Optimizer: `lib/filter-rules.mjs` & `lib/balanced-metrics.mjs`.
- Run `npm test` to execute all 54 automated tests in local `workerd`.
- See [CONTRIBUTING.md](../CONTRIBUTING.md), [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md), [SECURITY.md](../SECURITY.md), [LICENSE](../LICENSE), and [NOTICE.md](../NOTICE.md).
