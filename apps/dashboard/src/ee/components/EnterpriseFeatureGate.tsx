// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

export const EnterpriseFeatureGate = (_props: Record<string, unknown>) => null;

EnterpriseFeatureGate.displayName = 'EnterpriseFeatureGate (clean-room stub)';
