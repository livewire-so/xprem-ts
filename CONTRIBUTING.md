# Contributing to xprem

Thank you for taking the time to contribute. This document explains how contributions work here, and — importantly — how this MIT-only distribution relates to the upstream commercial edition, so you never invest effort into something that can't be merged.

## Before you write code

For small fixes — typos, documentation improvements, obvious bug fixes — feel free to open a pull request directly.

For anything significant (a new feature, a behavior change, a refactor), **please open an issue first** and wait for a maintainer's go-ahead before writing code. This is not bureaucracy: it lets us tell you early if the idea conflicts with the roadmap, overlaps with upstream enterprise features that are out of scope here, or needs a different approach. A feature pull request opened without prior discussion may be closed with a pointer to this document, and nobody enjoys that outcome — least of all us.

We use AI ourselves, and AI-assisted contributions are welcome. Before you send one, read the [AI policy](./AI_POLICY.md). The short version: if you do not understand the code your AI produced, or the project it lands in, open an issue instead of a pull request. We read every line carefully, and we hate AI slop.

## License boundary of this distribution

This repository is the TypeScript port of the MIT-licensed parts of the
upstream xprem project, and everything in this distribution is
MIT-licensed (see [LICENSE.md](./LICENSE.md)). The upstream project also
has a commercial Enterprise Edition; those features are **not included
here**, are not part of this port's parity guarantee, and no commercial
license is granted by this repository.

Directories named `ee/` in this tree contain only clean-room stub
replacements written for this port. They deny or no-op the corresponding
enterprise capabilities (SSO, enterprise RBAC, audit export, API token
restrictions, branch protection, Observe telemetry, and similar)
instead of providing them, and configurations that would need those
capabilities to enforce are rejected rather than silently allowed. Do
not send pull requests that implement enterprise features, and do not
read, copy, or consult upstream Enterprise Edition source when working
anywhere in this repository -- stub work is written only from MIT-side
interface signatures and the community-mode behavior specification
(see `docs/porting/clean-room-provenance.md` and PORTING.md section 12).

A feature already released under MIT in this distribution will not be
moved behind a commercial license here.

If you are unsure which side of the line your idea falls on, ask in an
issue before building. We would much rather tell you in five minutes
than after three weekends of your work.

## Questions

Open an issue, or reach out at [contact@xprem.dev](mailto:contact@xprem.dev).
