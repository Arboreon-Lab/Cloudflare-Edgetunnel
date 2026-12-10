# Cloudflare-Edgetunnel setup

This project builds and deploys its own VLESS-over-WebSocket node, administration pages, and subscription generator using Cloudflare Pages and KV. The deployment wizard uses the pinned Cloudflare CLI `cf 1.0.0` to publish its asset manifest and Worker bundle. Historical attribution is recorded in [NOTICE.md](../NOTICE.md).

## Prerequisites

- Node.js 22.23+, 24.22+, or 26.12+ in the supported major versions, as declared by [package.json](../package.json).
- A domain already hosted on Cloudflare with an Active zone.
- A Cloudflare API token with the permissions listed in the main
  [setup instructions](../README.md#前置准备). Use resources you control.

## Quickstart

```sh
git clone https://github.com/Royo-Qiao/Cloudflare-Edgetunnel.git
cd Cloudflare-Edgetunnel
npm ci
npm start
```

Open `http://localhost:3000` and follow authentication, domain/UUID configuration,
deployment, IP selection and subscription generation. Starting the local web
server alone does not deploy a node or validate a proxy connection. After
deployment, check the Pages custom-domain status and test the subscription in
your client.

For the CLI, use the `--name=value` argument format:

```sh
CF_API_TOKEN=your-token node scripts/deploy-cli.mjs --zone=example.com --subdomain=cloudflare-edgetunnel
```

The CLI requires `--zone`. `--subdomain` defaults to `cloudflare-edgetunnel`.
Use `--uuid` to supply the desired UUID and `--optimize` to run IP selection.
With `--optimize`, `--rule` accepts `latency`, `speed`, `balanced`, `openai`,
`gemini`, `twitter`, or `google`.

## How is an IP selected?

Both entry points test TLS handshake latency with the node hostname as SNI.
Service and speed rules then probe their targets over the node. The wizard writes
up to 30 results to KV `ADD.txt` and disables random IPs. The subscription applies
the locally maintained node naming and Clash service groups.

## How do I preserve an existing subscription?

The CLI and wizard reuse the deployed UUID when it is available. Preserve both
the original hostname and UUID to keep an existing subscription URL. Resolve
any failed lookup before updating a live node.

Resource names use the subdomain label: `edt-pages-<label>` and `edt-kv-<label>`.
Changing the label selects different resources. Reusing the same label under a
different root domain in the same account must not be assumed to isolate resources.

## What if deployment reports a network error?

Confirm that the local machine can reach `api.cloudflare.com`. If the final
publish request fails with a network error, check the Pages dashboard for an
accepted deployment before retrying. See the
[troubleshooting notes](../README.md#常见踩坑) for details.

## Contributing and licensing

Use [CONTRIBUTING.md](../CONTRIBUTING.md) for the development entry point and
[SECURITY.md](../SECURITY.md) for sensitive reports. Do not include real API tokens,
UUID passwords or private subscription URLs in public issues.
