// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

// Shape the MIT user-creation flow passes to the grants API. It is only
// rendered while RBAC is enabled, which never happens in the community
// edition, so no grant can be drafted here.
export type DraftGrant = {
  appId: string;
  roleId: string | null;
  extraPermissions: string[];
};

type GrantsEditorProps = {
  draft: DraftGrant[];
  onChange: (draft: DraftGrant[]) => void;
  disabled?: boolean;
};

export const GrantsEditor = (_props: GrantsEditorProps) => null;

GrantsEditor.displayName = 'GrantsEditor (clean-room stub)';
