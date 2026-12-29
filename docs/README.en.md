# Cloudflare-Edgetunnel

[简体中文](../README.md) · **English** · [Contributing](../CONTRIBUTING.md) · [Code of Conduct](../CODE_OF_CONDUCT.md) · [Security](../SECURITY.md) · [MIT License](../LICENSE) · [Notice](../NOTICE.md)

```sh
npx --yes @arboreon-lab/edgetunnel@latest
```

Launch the local web deployment and IP optimization wizard with one command. The published npm package is `@arboreon-lab/edgetunnel@2.1.0` (`latest=2.1.0`). No Git, repository clone, global install, or separate `cf` installation is required.

Requires Node.js `22.23+`, `24.22+`, or `26.12+` (see [package.json](../package.json), `24.22+` recommended) and npm. Cold-start browser launch has been verified on macOS with Node `24.24.0` and npm `11.17.0`. The first run downloads dependencies. `--yes` accepts only npm's install prompt, while you still approve Cloudflare authorization yourself. Keep the terminal open and press `Ctrl+C` to stop the server.

## Demo Video (v2.0.0)

This recording is from v2.0.0, and the current interface reflects 2.1.0. Measurements come from a live deployment, while the domain, UUID, and subscription token are example values. Latency colors apply only to this demo.

<p align="center">
  <img src="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.webp?v=5ffe6933" width="840" alt="Cloudflare-Edgetunnel v2.0.0 Demo">
  <br>
  <a href="https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/releases/download/v2.0.0/demo-v2.0.0.mp4?v=9b40e17d">Watch the full demo with sound · MP4 · 15 s</a>
</p>

## Workflow

The wizard runs in five steps covering authentication, domain and UUID setup, deployment or node reuse, manual IP optimization, and subscription import.

### Auto-Launch and First-Time Authorization

The local server listens only on loopback, trying `http://127.0.0.1:3000/` first and picking a free port if needed before opening your default browser. If the browser does not open, copy the URL printed in the terminal. Starting the wizard does not deploy resources or modify DNS.

In Step 1, choose **连接 Cloudflare** to authorize via your [local `cf` OAuth profile](https://developers.cloudflare.com/cf/get-started/). An existing local login proceeds directly to domain selection.

### Account Permissions and Tokens

To provide a token manually, expand **手动输入 Token** in Step 1. When creating a [scoped API token](https://dash.cloudflare.com/profile/api-tokens), grant account-level Pages Edit and Workers KV Storage Edit plus zone-level Zone Read and DNS Edit for the target domain. The initial check verifies read visibility only, and write permissions are verified during deployment.

Eligible [token administrators](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/) with sufficient scope may explicitly request a two-hour session token in Step 2 for this wizard session. Standard login does not create a token. Disconnecting clears the local session and attempts to revoke that temporary token without signing out of `cf`. Closing the browser tab alone does not immediately revoke the token.

### Domain Selection and Deployment

You need an Active domain hosted on Cloudflare (see the [Cloudflare full setup guide](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/)). Select the domain and confirm the subdomain label and UUID in Step 2.

The wizard creates or reuses `edt-pages-<label>` and `edt-kv-<label>` and configures the custom domain and DNS records. Redeploying on the same subdomain reuses the existing UUID and keeps the subscription URL unchanged. Using a different subdomain label maps to separate Pages and KV resources, so verify resource ownership before reusing a label across root domains.

After publishing, the wizard waits up to seven minutes for the custom domain to go live and the HTTPS subscription to match the deployment. On timeout, select **Recheck** (重新检测) to inspect live status without redeploying.

### Reusing an Existing Node

If a deployment is already live, you only want to re-optimize IPs, or Pages returns error `8000119`, select **Use Existing Node** in Step 3. The wizard verifies the live custom domain and subscription and moves directly to optimization and import without re-uploading Pages.

### Manual IP Optimization

No background cron jobs or client hooks are installed. Run optimization manually in Step 4 and refresh in FlClash or Mihomo (manually or via client auto-refresh). On macOS, manual probes bind directly to the active physical Wi-Fi or wired Ethernet IPv4 interface to reduce interference from local proxies or TUN setups.

Rules cover performance ranking (`latency` default, `speed`, `balanced`) and service filtering (`google`, including Gemini web check). The CLI also retains standalone `gemini`. Single-service rules require at least 5 distinct IPs passing 4 consecutive rounds before writing.

`balanced` scans all 320 candidate Cloudflare IPs, retries initial TLS handshake failures at lower concurrency, and probes four services for 4 consecutive rounds each. Candidates passing 4 rounds for any service run download throughput and under-load latency probes via [OVHcloud Roubaix](https://proof.ovh.net/). On `HTTP 429`, a countdown appears before resuming downloads one at a time. You can stop during the wait, and persistent throttling keeps the previous subscription intact. Results are ranked strictly by reachable service count, stability (longest consecutive failure streak, pass rate, under-load latency delta), download speed, and idle median latency. KV (`ADD.txt` and `ADD.services.json`) is updated only when all four services each reach at least 5 distinct qualifying IPs, preserving multi-region representatives named `地区-优化[序号][-Gemini]` (such as `香港-优化2-Gemini`).

After writing, the wizard checks live sync for up to two minutes (including all four service groups in balanced mode). Select **Recheck** (重新检测) to re-read without re-running tests or writing KV. Legacy profiles without service groups are verified by IP set.

### Three Import Methods

Step 5 provides three import options, with Clash/Mihomo, sing-box, and base64 VLESS profiles generated locally by the node.

- **Subscription URL** for FlClash or Mihomo refresh.
- **QR Code** to scan or save as PNG.
- **YAML Snapshot** to download a point-in-time file after re-checking online sync. If an older deployment still returns a retired X group via URL or QR code, downloading YAML from the current wizard removes retired groups and their rules. Download a fresh copy after updates.

## Routing Groups and Probing Boundaries

Subscriptions include **4 service groups** (**Google** including Gemini and YouTube, **Telegram**, **GitHub**, and **Streaming**) plus **2 general groups** (**Auto** and **Manual**).

Probing and exit checks have explicit boundaries, and entry TLS reachability does not confirm reachability to every target site.

- **Google** checks basic connectivity plus the Gemini web entry.
- **Telegram** checks the web entry.
- **GitHub** checks a public repository HTTPS Git endpoint.
- **Streaming** checks the Netflix public entry, while account status and catalog region still require client verification.
- **Exit Diagnostics** runs read-only against deduplicated entries in the current subscription in Step 4, and also runs after download tests in balanced mode (even if a service falls below the write threshold). Three fresh connections per entry to [IPQuery](https://ipquery.io/docs) report estimated location, ASN, operator, and network type. Three identical valid results report a consistent IP, multiple addresses report varying IPs, and other cases report insufficient samples. Unknown types display as unknown. Raw exit addresses stay in memory only, sampling stops on rate limits, and results do not affect ranking, thresholds, KV, or subscriptions. Different destinations may route differently, so exit data applies to this test endpoint only.

## Subscription-Only Mode and Policy Limits

For subscription-only verification, set `EDGETUNNEL_SUBSCRIPTION_ONLY_HOST` to an isolated full hostname for the wizard or CLI. This mode restricts the deployment target and disables WebSocket forwarding so you can verify Pages, KV, DNS, TLS latency ranking, and client imports.

Cloudflare restricts Workers outbound TCP connections to Cloudflare IP ranges (see [Workers TCP Sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations)), and Section 2.2.1 of the Self-Serve Subscription Agreement places restrictions on proxy services (see [Cloudflare Terms](https://www.cloudflare.com/terms/)). Use your own domain, test in a compliant isolated environment, and follow Cloudflare's terms and account limits.

## Advanced Usage

### Launch Options

- Pass `--port 3100` to pick a port, or `--port 0` to let the OS choose one.
- Pass `--no-open` to start the local server without launching a browser.
- Pass `--version` to print the installed version.
- If the browser authorization page cannot open, run `npx --yes cf@1.0.0 auth login` and reconnect.

### Headless Deployment from Source

The command below assumes a source checkout with `npm ci` completed. The CLI checks `CF_API_TOKEN` or `CLOUDFLARE_API_TOKEN` from the job environment first, then falls back to local `cf` OAuth. Authorize cloud jobs separately and keep credentials out of shell history and Git.

```sh
node scripts/deploy-cli.mjs \
  --zone=example.com \
  --subdomain=cloudflare-edgetunnel \
  --optimize \
  --rule=balanced
```

Flags use `--name=value` syntax.

- `--zone` sets the root domain (required).
- `--subdomain` sets the subdomain label (defaults to `cloudflare-edgetunnel`).
- `--uuid` sets a custom UUID (reuses the deployed UUID or generates a new one when omitted).
- `--optimize` runs IP optimization after deployment.
- `--rule` selects the optimization rule (`latency` default, `speed`, `balanced`, `google`, or `gemini`).

### Optional Self-Hosted Egress

To configure an optional self-hosted HTTPS egress, run `npm run egress` on your own host with a strong `EGRESS_TOKEN` of at least 32 characters (listens on `127.0.0.1:18791` by default, configurable via `EGRESS_PORT` behind your own HTTPS reverse proxy forwarding WebSocket), then set `EGRESS_URL` and `EGRESS_TOKEN` (Secret) in Pages production environment variables and redeploy.

### Troubleshooting

- Pages error `8000119` means new publishes are blocked on that project while an earlier deployment may remain online. Use **Use Existing Node** in Step 3 to verify and optimize the live deployment, and contact Cloudflare with the project name, timestamp, and error code if publishing needs to be restored.
- On `fetch failed` or `UND_ERR_CONNECT_TIMEOUT`, check connectivity to `api.cloudflare.com` and inspect the Pages dashboard before retrying.

## Development, Contributing, and License

Protocol handling lives in `runtime/tunnel.mjs` (VLESS over WebSocket with early data and UDP/53 DNS), subscription generation in `runtime/subscription.mjs`, and optimization in `lib/filter-rules.mjs` and `lib/balanced-metrics.mjs`. Run `npm test` for automated tests covering local `workerd`, VLESS, domain readiness, rate-limit recovery, and subscription exports.

See [CONTRIBUTING.md](../CONTRIBUTING.md), [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md), [SECURITY.md](../SECURITY.md), [LICENSE](../LICENSE), and [NOTICE.md](../NOTICE.md).
