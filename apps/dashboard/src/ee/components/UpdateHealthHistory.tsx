// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

export type UpdateHealthHistorySeries = {
  key: string;
  label: string;
  updateUUIDs: string[];
  color: string;
};

type UpdateHealthHistoryProps = {
  from?: string;
  live?: boolean;
  devicesLabel?: string;
  series: UpdateHealthHistorySeries[];
};

// Device-health history is enterprise telemetry: hidden in the community
// edition rather than rendered from data this build does not collect.
export const UpdateHealthHistory = (_props: UpdateHealthHistoryProps) => null;

UpdateHealthHistory.displayName = 'UpdateHealthHistory (clean-room stub)';
