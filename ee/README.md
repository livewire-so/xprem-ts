# ee clean-room stubs

clean-room stub

This directory contains clean-room stubs only. No ee implementation
is included, and ee functionality is excluded from the parity
guarantee. The TypeScript server does not import these paths; the
community fallbacks below are the specified behavior.

| Package | Community fallback |
| --- | --- |
| `apikeyrestrictions` | community fallback is fail-closed: unsupported API key restrictions are denied, never silently unenforced |
| `audit` | community fallback is no-op: no audit writes or exports |
| `branchprotection` | community fallback is fail-closed: unsupported branch protection is denied, never silently unenforced |
| `geoip` | community fallback is fail-closed: requests governed by unavailable location rules are denied |
| `identity` | community fallback is fail-closed: unsupported identity features are denied, never silently unenforced |
| `licensing` | community fallback reports community status: no license checks or entitlements |
| `mcptools` | inactive: ee MCP tools are not registered |
| `observe` | community fallback is ack-and-drop: ingest is acknowledged and dropped, with no observe storage or queries |
| `rbac` | community fallback is fail-closed: unsupported permission features are denied, never silently unenforced |
| `sso` | community fallback is fail-closed: unsupported SSO is denied, never silently unenforced |
| `symbolication` | inactive: no symbolication is performed |
| `telemetry` | community fallback is no-op: no telemetry reporting |
