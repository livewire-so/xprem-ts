// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

export const AuditLog = () => (
  <div
    data-stub="clean-room stub"
    className="flex min-h-[60vh] w-full items-center justify-center">
    <div className="flex max-w-md flex-col items-center gap-3 rounded-2xl border border-dashed bg-muted/20 px-10 py-12 text-center">
      <h2 className="text-base font-semibold">Audit log</h2>
      <p className="text-sm text-muted-foreground">
        Audit log is not available in the community edition.
      </p>
    </div>
  </div>
);

AuditLog.displayName = 'AuditLog (clean-room stub)';
