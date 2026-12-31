// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

import type { LucideIcon } from 'lucide-react';

export type ObserveNavigationPage = {
  value: string;
  label: string;
  question: string;
  icon: LucideIcon;
  enterprise: boolean;
};

export const cleanRoomStub = 'clean-room stub: observeNavigation';

// No Observe sub-pages exist in the community edition, so the MIT sidebar
// and command palette list none of them.
export const observeNavigation: ObserveNavigationPage[] = [];
