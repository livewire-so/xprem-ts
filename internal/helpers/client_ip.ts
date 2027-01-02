// Divergence note (sibling dependency): gostd/net_netip.ts is a
// sibling shard that has not landed in this worktree, so this file
// and its test cannot load yet. The assumed signature is kept as-is -
// Addr class with unmap()/isValid()/toString(), parseAddr(string)
// throwing on invalid input, zero Addr from `new Addr()` - and
// loading evidence is deferred to the integration stage, where any
// signature drift is reconciled there, not guessed here.
import { Addr, parseAddr } from "../gostd/net_netip.ts";
import { atoi } from "../gostd/strconv.ts";
import { trimSpace } from "../gostd/strings.ts";

// clientIp resolves the caller's address for IP-based access restrictions.
//
// By default it is the TCP peer (Go's RemoteAddr, carried here as the entry
// context's peerAddress — interface-decisions.md §6): unforgeable, but behind a
// load balancer every request carries the balancer's address. When
// TRUST_PROXY_HEADERS=true the client is read from X-Forwarded-For instead.
//
// X-Forwarded-For is a comma-separated list to which every proxy appends the
// address it received the connection from, so the entries a client can forge
// always sit to the LEFT of the one your outermost trusted proxy added. We
// therefore count trusted proxies from the RIGHT: with N proxies in front of
// the server, the real client is the entry N positions from the end.
// TRUST_PROXY_DEPTH sets N (default 1, the single load-balancer case). Counting
// from the right keeps the choice unspoofable, because extra entries a client
// injects only grow the left of the list and never shift the Nth-from-right
// entry.
//
// If the header carries fewer entries than TRUST_PROXY_DEPTH, the request did
// not traverse the whole trusted chain, so we fall back to the peer address
// (the immediate peer), which a client allowlist will reject. Returns the
// zero Addr when nothing parses; callers with an IP allowlist must treat an
// unresolvable address as a mismatch, not as a pass.
//
// The env vars are read through the injected getenv rather than config.getEnv
// because the config package imports helpers (import cycle); neither var has
// a config default, so the behavior is identical. Go reads os.Getenv at call
// time; the composition root supplies the same live read.
export function clientIp(
  request: Request,
  peerAddress: string | null,
  getenv: (key: string) => string,
): Addr {
  if (getenv("TRUST_PROXY_HEADERS") === "true") {
    const forwardedFor = request.headers.get("X-Forwarded-For") ?? "";
    if (forwardedFor !== "") {
      const entries = forwardedFor.split(",");
      const idx = entries.length - trustedProxyDepth(getenv);
      if (idx >= 0) {
        const candidate = trimSpace(entries[idx]);
        try {
          return parseAddr(candidate).unmap();
        } catch {
          // fall through to the peer address, as Go does
        }
      }
    }
  }
  const remoteAddr = peerAddress ?? "";
  const host = splitHostPort(remoteAddr) ?? remoteAddr;
  try {
    return parseAddr(host).unmap();
  } catch {
    return new Addr();
  }
}

// trustedProxyDepth is the number of trusted proxies in front of the server,
// from TRUST_PROXY_DEPTH. It defaults to 1 and is never below 1: a value of 0
// or less, or an unparseable one, would mean "trust the rightmost entry, which
// a client can influence in a multi-proxy chain", so it is clamped up to 1.
function trustedProxyDepth(getenv: (key: string) => string): number {
  const raw = getenv("TRUST_PROXY_DEPTH");
  if (raw !== "") {
    try {
      const depth = atoi(trimSpace(raw));
      if (depth >= 1n) {
        return Number(depth);
      }
    } catch {
      // unparseable: clamp to 1 below
    }
  }
  return 1;
}

// splitHostPort is net.SplitHostPort reduced to the host part: null where Go
// errors (missing port, too many colons, missing brackets). The port is not
// validated, as in Go - but it must be a single colon-led segment:
// "[::1]:80:90" is Go's "too many colons" error, not host ::1 with
// port "80:90", and the caller then falls back to the whole string,
// which does not parse as an address. Candidate gostd surface
// (net.ts) when a second caller appears; kept local until then rather
// than inventing the file here.
function splitHostPort(address: string): string | null {
  if (address.startsWith("[")) {
    const close = address.indexOf("]");
    if (close < 0) return null;
    const rest = address.slice(close + 1);
    if (!rest.startsWith(":") || rest.includes(":", 1)) return null;
    return address.slice(1, close);
  }
  const colon = address.lastIndexOf(":");
  if (colon < 0) return null;
  if (address.indexOf(":") !== colon) return null;
  return address.slice(0, colon);
}
