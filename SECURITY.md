# Security Policy

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Report privately via GitHub's [private vulnerability reporting](https://github.com/Arboreon-Lab/Cloudflare-Edgetunnel/security/advisories/new) on this repository. This reaches the maintainer directly with no public disclosure. If you prefer, you may also contact the maintainer through their GitHub profile (https://github.com/Royo-Qiao) to coordinate another private channel.

Include these details in your report.

- the package version or local checkout affected, along with the wizard step, CLI flag, or endpoint
- reproduction steps and expected vs. actual behavior
- your assessment of the impact

You may request credit and an embargo period. We will acknowledge reports as soon as possible.

## Scope

Reports covering Cloudflare API token handling in `lib/deploy.mjs` and the local Express server (`server.mjs`) are of particular interest, including token leakage, SSRF, or credential exposure in the deploy flow.

The deployed `_worker.js` is built locally from the code in `runtime/`. Report vulnerabilities in the Worker through the same private channel.
