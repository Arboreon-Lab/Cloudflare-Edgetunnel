# Contributing to Cloudflare-Edgetunnel

Thanks for taking the time to contribute.

## Development Setup

Use Node.js 22.23+, 24.22+, or 26.12+ within the supported major versions in `package.json`. The project pins the Cloudflare CLI to `cf 1.0.0`.

To test the published package without cloning, run `npx --yes @arboreon-lab/edgetunnel@latest`. For local development, clone the repository and start the dev server.

```bash
git clone https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel.git
cd Cloudflare-Edgetunnel
npm ci
npm run dev
```

`npm run dev` starts the local server with auto-reload on file changes. Open `http://localhost:3000`.

## Project Layout

- `server.mjs` — local Express server exposing the Web wizard (`/api/*`)
- `web/` — wizard frontend
- `runtime/` — node protocol, outbound connections, and subscription formats
- `lib/` — Cloudflare API helpers, config, IP optimization, and deploy logic
- `scripts/deploy-cli.mjs` — headless CLI deployment

## Reporting Issues

Include these details in your report.

- package version (such as `@arboreon-lab/edgetunnel@2.1.0`) or local commit
- reproduction steps and expected vs. actual behavior
- Node.js version, npm version, and OS
- the wizard step or CLI flags where things went wrong

Do **not** open public issues for security vulnerabilities. Report privately via [SECURITY.md](SECURITY.md) using GitHub private vulnerability reporting.

## Pull Requests

1. Create your branch from `main`.
2. Keep changes focused on one concern per PR.
3. Update `README.md` and the English README in `docs` if behavior, flags, or commands change.
4. Verify `npm run dev` starts cleanly before submitting.
5. By participating, you agree to the [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

By contributing, you agree that your contributions will be licensed under the MIT License. See [NOTICE.md](NOTICE.md) for historical provenance.
