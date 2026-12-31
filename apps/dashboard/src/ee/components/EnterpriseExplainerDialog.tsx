// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

import type { EnterpriseFeature } from '@/ee/lib/enterpriseFeatures';

type EnterpriseExplainerDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  feature: EnterpriseFeature;
};

// Explains that the enterprise feature is unavailable in the community
// edition. It never enables the feature.
export const EnterpriseExplainerDialog = ({
  open,
  onOpenChange,
  feature,
}: EnterpriseExplainerDialogProps) => {
  if (!open) {
    return null;
  }
  return (
    <div
      data-stub="clean-room stub"
      role="dialog"
      aria-modal="true"
      aria-label={feature.title}
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4">
      <div className="flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border bg-card px-8 py-10 text-center shadow-lg">
        <h2 className="text-base font-semibold">{feature.title}</h2>
        <p className="text-sm text-muted-foreground">{feature.description}</p>
        <button
          type="button"
          onClick={() => onOpenChange(false)}
          className="mt-2 inline-flex h-9 items-center justify-center rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-accent hover:text-accent-foreground">
          Close
        </button>
      </div>
    </div>
  );
};

EnterpriseExplainerDialog.displayName = 'EnterpriseExplainerDialog (clean-room stub)';
