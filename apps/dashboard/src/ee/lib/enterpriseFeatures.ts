// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

export type EnterpriseFeature = {
  id: string;
  title: string;
  description: string;
};

export const cleanRoomStub = 'clean-room stub: enterpriseFeatures';

// Branch protection cannot be created or changed in the community edition;
// the MIT toggle opens the explainer instead of calling the API.
export const branchProtectionFeature: EnterpriseFeature = {
  id: 'branch-protection',
  title: 'Branch protection',
  description:
    'Branch protection is not available in the community edition. ' +
    'Protected-branch rules cannot be created or changed here, and ' +
    'publishing keeps the community admin/member rules.',
};
