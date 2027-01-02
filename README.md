<p align="center">
  <img src=".github/img/cover.png" alt="xprem" />
</p>

<h3 align="center">xprem: Self-hosted OTA updates for Expo & React Native apps</h3>

<p align="center">
  <sub>Formerly known as <b>Expo Open OTA</b> (expo-open-ota)
</p>

<p>
  xprem sends over-the-air (OTA) updates to Expo and React Native apps. It speaks the official <a href="https://docs.expo.dev/technical-specs/expo-updates-1/">Expo Updates protocol</a>, so any app running <a href="https://docs.expo.dev/versions/latest/sdk/updates/">expo-updates</a> can talk to it. It is an open-source alternative to EAS Update, on your own servers.<br/><br/>
  The server also handles branch and channel mapping, progressive rollouts and rollbacks. (Expo Observe telemetry ingestion is an upstream Enterprise feature and is not included in this distribution; see the note below.)
  <br/>
  <br/>
</p>

> **Independent community port.** xprem-ts is an independent community TypeScript port of the open-source xprem server. It is not affiliated with, endorsed by, or sponsored by Mercure Technologies, and it is not an official xprem edition. The name "xprem" is used only to identify the upstream project this port tracks. For the upstream project, see [mercuretechnologies/xprem](https://github.com/mercuretechnologies/xprem).

<p align="center">
  <a href="https://github.com/mercuretechnologies/xprem/releases"><img src="https://img.shields.io/github/v/release/mercuretechnologies/xprem?label=release" alt="Latest release" /></a>
  <a href="https://www.npmjs.com/package/eoas"><img src="https://img.shields.io/npm/v/eoas?label=eoas%20CLI" alt="eoas on npm" /></a>
  <a href="https://github.com/mercuretechnologies/xprem/actions"><img src="https://img.shields.io/github/actions/workflow/status/mercuretechnologies/xprem/push.yml?label=CI" alt="CI status" /></a>
  <a href="./LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License" /></a>
</p>

<p align="center">
  <a href="https://mercure-technologies.gitbook.io/xprem">Documentation</a> · <a href="https://mercure-technologies.gitbook.io/xprem/quickstart">Quick start</a> · <a href="https://xprem.dev">Website</a> · <a href="https://discord.gg/TSJgqPyGr4">Discord</a> · <a href="https://github.com/mercuretechnologies/xprem/issues">Issues</a> · <a href="mailto:contact@xprem.dev">Contact</a>
</p>

<p align="center">
  <a href="https://cursor.com/en/install-mcp?name=xprem-docs&config=eyJ1cmwiOiJodHRwczovL21lcmN1cmUtdGVjaG5vbG9naWVzLmdpdGJvb2suaW8veHByZW0vfmdpdGJvb2svbWNwIn0%3D"><img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="Install the docs MCP server in Cursor" height="28" /></a>
  <a href="https://insiders.vscode.dev/redirect/mcp/install?name=xprem-docs&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmercure-technologies.gitbook.io%2Fxprem%2F~gitbook%2Fmcp%22%7D"><img src="https://img.shields.io/badge/VS_Code-Install_docs_MCP-0098FF?logo=githubcopilot&logoColor=white" alt="Install the docs MCP server in VS Code" height="28" /></a>
</p>

<p align="center">
  <img src=".github/img/branches-rollout.png" alt="The xprem dashboard showing a production branch with a progressive rollout in progress at 25% and per-update health" />
</p>

> xprem has served OTA updates in production since early 2025, to apps totaling more than a million monthly active users.
>
> **This repository is the TypeScript port of xprem.** The server runs on Node.js 24 (Bun is also exercised in CI) with the same environment variables, HTTP surface, and Postgres schema as the Go implementation it tracks. Upstream Enterprise features (Observe telemetry, SSO, enterprise RBAC, audit export, API token restrictions, branch protection) are not included in this distribution: the corresponding routes and tools are clean-room stubs that refuse explicitly or no-op instead of providing those capabilities, and restricted configurations that cannot be enforced are rejected rather than silently allowed. Because the runtime is now TypeScript instead of a Go binary, the same server can also be deployed to JavaScript edge environments — Cloudflare Workers, Vercel, and Supabase Edge Functions (Deno) — in addition to Node.js and Bun, which widens the range of deployment targets beyond what the original Go server could run on. The Expo Updates protocol, the eoas CLI surface, and the Postgres schema are unchanged, so existing apps and databases keep working as they are. The eoas CLI and control-center are not part of this repository: use the upstream npm packages (`eoas`, `@xprem/control-center`) at the version matching the tracked upstream release (see [docs/porting/version-compatibility.md](docs/porting/version-compatibility.md)). Hosted/edge runtimes boot in emulator/conformance CI but have not been verified on real hosting yet, and no public release has been published yet; see [docs/porting](docs/porting/) for the parity record and remaining gates.

## Features

- **Publish, roll back, republish** OTA updates from the [eoas](https://www.npmjs.com/package/eoas) CLI, in CI or from the dashboard
- **Channels & Branches mapping**: Build your apps with different release channels (e.g. production/staging) and point them to specific branches.
- **Progressive rollouts**: Serve an update to a percentage of your users' fleet and update it progressively / roll it back.
- **A/B testing**: one channel can serve two branches at once, with devices split deterministically between them
- **Multi-app**: one server can host multiple applications
- **Observability**: Prometheus metrics at `/metrics` (opt in with `PROMETHEUS_ENABLED=true`). expo-observe/ClickHouse telemetry ingestion is an Enterprise feature and is not included in this distribution.
- **End-to-end code signing**: the server signs every manifest with a private key you own; the matching certificate ships inside the app, and expo-updates refuses any update that does not verify against it: a compromised bucket or CDN cannot push code into your app.
- **Signing key rotation**: an app can hold several signing keys, so a new build ships with a new certificate while older builds keep receiving updates signed with theirs.
- **MCP server**: Your xprem server comes with an MCP server at `/mcp` that allows agents to operate branches, channels and rollouts over OAuth, with admin/member roles (Enterprise/Observe MCP tools are not included in this distribution)
- **Deployment**: Docker image (Node 24) or Helm chart on Node.js/Bun, or the edge entrypoints for Cloudflare Workers, Vercel, and Supabase Edge Functions; a stateless mode runs without any database. There is no single-binary build in the TypeScript port.

## Storage and delivery

Your updates stay in your own infrastructure. xprem uploads every bundle and its assets to your bucket, and devices download them from your CDN.

Most providers are already supported. If yours is missing, feel free to open an issue.

| | |
|---|---|
| **Storage** | <img src=".github/img/logos/aws-s3.svg" height="16" alt="" /> AWS S3 &nbsp;·&nbsp; <img src=".github/img/logos/google-cloud.svg" height="14" alt="" /> Google Cloud Storage &nbsp;·&nbsp; <img src=".github/img/logos/azure.svg" height="14" alt="" /> Azure Blob Storage &nbsp;·&nbsp; <img src=".github/img/logos/cloudflare.svg" height="14" alt="" /> Cloudflare R2 &nbsp;·&nbsp; <img src=".github/img/logos/minio.svg" height="14" alt="" /> MinIO &nbsp;·&nbsp; <img src=".github/img/logos/digital-ocean.svg" height="14" alt="" /> DigitalOcean Spaces &nbsp;·&nbsp; <img src=".github/img/logos/supabase.svg" height="14" alt="" /> Supabase Storage &nbsp;·&nbsp; any S3-compatible storage &nbsp;·&nbsp; local file system |
| **Delivery** | <img src=".github/img/logos/aws-cloudfront.svg" height="16" alt="" /> CloudFront &nbsp;·&nbsp; custom CDN domain &nbsp;·&nbsp; <img src=".github/img/logos/aws-s3.svg" height="16" alt="" /> S3 presigned URLs &nbsp;·&nbsp; <img src=".github/img/logos/google-cloud.svg" height="14" alt="" /> GCS signed URLs &nbsp;·&nbsp; <img src=".github/img/logos/azure.svg" height="14" alt="" /> Azure SAS URLs &nbsp;·&nbsp; direct serving |
| **Cache** | <img src=".github/img/logos/redis.svg" height="14" alt="" /> Redis &nbsp;·&nbsp; in-memory |
| **Key store** | <img src=".github/img/logos/aws-secrets-manager.svg" height="16" alt="" /> AWS Secrets Manager &nbsp;·&nbsp; <img src=".github/img/logos/google-cloud.svg" height="14" alt="" /> Google Secret Manager &nbsp;·&nbsp; environment variables &nbsp;·&nbsp; local key files &nbsp;·&nbsp; sealed in the database |

## Deployment

On Node.js, xprem is one process (`node cmd/api/main.ts`, port 3000, `/hc` liveness and `/ready` readiness), deployed as a single instance or as many replicas as you need. The TypeScript port additionally ships entrypoints for Bun (`cmd/api/bun.ts`) and for edge runtimes — Cloudflare Workers (`cmd/api/workers.ts`), Vercel (`cmd/api/vercel.ts`), and Supabase Edge Functions (`cmd/api/supabase-edge.ts`) — so the server can run in environments the original Go binary could not target. All entrypoints share the same configuration, protocol surface, and Postgres database, and the dashboard is embedded into every entrypoint at build time (`npm run build:dashboard`), so `/dashboard` serves identically on all of them; see [platform/README.md](platform/README.md) for the per-runtime notes and [docs/deployment/](docs/deployment/) for step-by-step deployment guides per platform (Node.js/Bun/Docker/Helm, Cloudflare Workers, Vercel, Supabase Edge Functions). The project ships a Docker image and a Helm chart to keep the deployment simple, plus `npx eoas server:init` (the upstream CLI), a utility that sets up the environment for your configuration. Note: upstream `server:init` does not emit the port-only `SINGLE_TENANT_DASHBOARD` variable; if you use single-tenant dashboard mode, add `SINGLE_TENANT_DASHBOARD=true` to the generated environment manually. Server, image, and chart share one version taken from the git tag; the version policy and upstream-pin correspondence are recorded in [docs/porting/version-compatibility.md](docs/porting/version-compatibility.md).

## Benchmark

We want to ship an update server that is fast and cheap to run. The numbers below were measured on the Go implementation against the traffic of a fleet of one million monthly active users, on a single vCPU and a small database, with telemetry enabled. They have not been re-measured on the TypeScript server yet; the hosted load gate that re-runs [test/load/loadtest.js](test/load/loadtest.js) against this server is still pending, so do not read them as TypeScript performance claims:

| | |
|---|---|
| **Server** | EC2 `c6g.medium` · 1 vCPU (Graviton2) · 2 GiB RAM |
| **Database** | RDS PostgreSQL `db.t4g.small` · 2 vCPU · 2 GiB RAM |
| **Storage** | Google Cloud Storage |
| **Enabled** | Code signing · device telemetry |

| Phase | Rate | Mean | p95 | p99 | Errors |
|---|---|---|---|---|---|
| Real fleet traffic | 230 req/s | 1.46 ms | 1.58 ms | 2.35 ms | 0 |
| Capacity probe | 650 req/s | 1.02 ms | 1.39 ms | 2.28 ms | 0 |
| Full-fleet rollout | 938 req/s | 3.15 ms | 20.5 ms | 55.2 ms | 0 |

The method and the raw numbers are committed in [test/load/results](test/load/results/). Feel free to challenge them.


### Ask the docs from your AI assistant

The documentation is exposed as an MCP server, so your AI tools can answer questions about xprem with the docs as their source:

```
https://mercure-technologies.gitbook.io/xprem/~gitbook/mcp
```

Use the install buttons at the top of this page for Cursor and VS Code. For Claude Code:

```bash
claude mcp add --transport http xprem-docs https://mercure-technologies.gitbook.io/xprem/~gitbook/mcp
```

Any other MCP-compatible client (ChatGPT connectors included) can be pointed at the same URL.

## Why choose xprem

xprem was originally built to run in production for apps with hundreds of thousands of monthly active users, under strong security and performance constraints.
The upstream server is production-ready and actively maintained; this TypeScript port tracks it and is not yet published as a public release. Feel free to contact us at [contact@xprem.dev](mailto:contact@xprem.dev) if you want to know more.

- **No per-user pricing.**

- **You own the data.**

- **Runs on a private or offline network.**

- **You control the scaling.**

- **No intermediary in the path.**

- **No vendor dependency.**


## Contributing

Contributions are welcome! For anything beyond a small fix, please open an issue before writing code. This distribution is MIT-only and does not include the upstream commercial edition's features; the boundary is documented in [CONTRIBUTING.md](./CONTRIBUTING.md).

## Disclaimer

xprem is **not officially supported or affiliated with [Expo](https://expo.dev/)**. This is an independent open-source project.

## License

This distribution is MIT-licensed (see [LICENSE](./LICENSE.md)), including the clean-room stubs at `ee/` paths. Upstream Enterprise Edition features are not included and no commercial license is granted here. Third-party material keeps its own license (see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)).

## Contact

[contact@xprem.dev](mailto:contact@xprem.dev)
