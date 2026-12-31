// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

import { createContext, useContext, type ReactNode } from 'react';
import { useCurrentUser } from '@/lib/CurrentUserContext';

export type PermissionsContextValue = {
  // Role-based access is an enterprise feature: always off in the community
  // edition, so MIT screens keep their community shape.
  rbacEnabled: boolean;
  // Community fallback is the admin/member split from the current account.
  isAdmin: boolean;
};

// Fail-closed default: without a provider nobody is an admin and RBAC is off.
const PermissionsContext = createContext<PermissionsContextValue>({
  rbacEnabled: false,
  isAdmin: false,
});

export function PermissionsProvider({ children }: { children: ReactNode }) {
  const { isAdmin } = useCurrentUser();
  return (
    <PermissionsContext.Provider value={{ rbacEnabled: false, isAdmin }}>
      {children}
    </PermissionsContext.Provider>
  );
}

PermissionsProvider.displayName = 'PermissionsProvider (clean-room stub)';

export function usePermissions(): PermissionsContextValue {
  return useContext(PermissionsContext);
}

// Community fallback for every MIT call site is 'admin-only': the action is
// available to admins and hidden from members. The fine-grained permission
// name is enterprise-only and is never granted on its own here; the server
// re-checks the admin flag on its routes.
export function useAppPermission(_permission: string, _fallback: 'admin-only'): boolean {
  const { isAdmin } = usePermissions();
  return isAdmin;
}
