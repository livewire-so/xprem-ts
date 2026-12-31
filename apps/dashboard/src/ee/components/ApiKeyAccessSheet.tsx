// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

import type { ApiKeyRecord } from '@/lib/api';

type ApiKeyAccessSheetProps = {
  apiKey: ApiKeyRecord | null;
  onClose: () => void;
};

// Fail-closed: the enterprise editor never opens in the community edition.
// Clicking the MIT entry point explains that instead of silently doing
// nothing, and no change can be made from here.
export const ApiKeyAccessSheet = ({ apiKey, onClose }: ApiKeyAccessSheetProps) => {
  if (!apiKey) {
    return null;
  }
  return (
    <div
      data-stub="clean-room stub"
      role="dialog"
      aria-modal="true"
      aria-label="API key access"
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4">
      <div className="flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border bg-card px-8 py-10 text-center shadow-lg">
        <h2 className="text-base font-semibold">API key access</h2>
        <p className="text-sm text-muted-foreground">
          API key access is not available in the community edition, so nothing can be
          changed here.
        </p>
        <button
          type="button"
          onClick={onClose}
          className="mt-2 inline-flex h-9 items-center justify-center rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-accent hover:text-accent-foreground">
          Close
        </button>
      </div>
    </div>
  );
};

ApiKeyAccessSheet.displayName = 'ApiKeyAccessSheet (clean-room stub)';
