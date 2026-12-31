// clean-room stub: written from the MIT import points and the community
// fallback semantics in docs/porting/compatibility.md and
// docs/porting/stage7-distribution.md section 5. No ee original was read.
// Community behavior is fail-closed: the enterprise feature stays inactive
// or hidden; it is never silently allowed.

export const cleanRoomStub = 'clean-room stub: errorNavigation';

// Keeps the MIT sidebar's errors link pointed at the (inactive) Observe
// errors route, carrying the filter query without a single-error id.
export function errorsListHref(params: URLSearchParams): string {
  const carried = new URLSearchParams(params);
  carried.delete('errorId');
  const query = carried.toString();
  return query ? `/observe/errors?${query}` : '/observe/errors';
}
