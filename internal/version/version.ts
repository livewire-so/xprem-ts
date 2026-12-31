// Package version carries the build version string. Go stamps it at
// link time (-ldflags -X xprem/internal/version.Version=...); the
// default is "development" for unstamped builds.
//
// An imported ESM binding is read-only to the importer, so the
// composition root cannot assign `version` the way Go assigns the
// package variable. It stamps the build through initVersion instead,
// once, before serving (PORTING.md section 1 explicit init). Readers
// see the stamped value through the live binding as long as they read
// `version` at call time, as the dashboard cache keys do; a module
// that copies it into its own constant at evaluation time keeps
// whatever value was current then, so composition stamps before
// constructing dependents.
export let version = "development";

// initVersion stamps the build version. Called once by the composition
// root with the release version; never called in development, where
// the "development" default stands (cache keys and the local-cache
// bypass branch on it). A later call overwrites, which tests use to
// restore the default.
export function initVersion(buildVersion: string): void {
  version = buildVersion;
}
