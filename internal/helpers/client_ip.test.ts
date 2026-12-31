import assert from "node:assert/strict";
import { test } from "node:test";
import { clientIp } from "./client_ip.ts";

function requestWith(xff: string): Request {
  const headers: Record<string, string> = {};
  if (xff !== "") headers["X-Forwarded-For"] = xff;
  return new Request("http://localhost/", { headers });
}

test("TestClientIP", async (t) => {
  const tests: {
    name: string;
    trustHeaders?: string;
    depth?: string;
    remoteAddr: string;
    xff?: string;
    want: string; // expected address, or "" for the zero (unresolvable) Addr
  }[] = [
    {
      name: "no proxy trust falls back to RemoteAddr and ignores XFF",
      remoteAddr: "203.0.113.9:54321",
      xff: "1.1.1.1",
      want: "203.0.113.9",
    },
    {
      name: "RemoteAddr without a port still parses",
      remoteAddr: "203.0.113.9",
      want: "203.0.113.9",
    },
    {
      name: "unparseable RemoteAddr yields the zero Addr",
      remoteAddr: "not-an-ip",
      want: "",
    },
    {
      name: "single proxy: rightmost XFF entry is the client",
      trustHeaders: "true",
      remoteAddr: "10.0.0.1:8080",
      xff: "203.0.113.7",
      want: "203.0.113.7",
    },
    {
      name: "single proxy: client-forged left entry is ignored",
      trustHeaders: "true",
      remoteAddr: "10.0.0.1:8080",
      xff: "1.1.1.1, 203.0.113.7",
      want: "203.0.113.7",
    },
    {
      name: "two proxies: client is two hops from the right",
      trustHeaders: "true",
      depth: "2",
      remoteAddr: "10.0.0.1:8080",
      xff: "203.0.113.7, 10.0.0.5",
      want: "203.0.113.7",
    },
    {
      name: "two proxies: client-forged entries do not shift the result",
      trustHeaders: "true",
      depth: "2",
      remoteAddr: "10.0.0.1:8080",
      xff: "1.1.1.1, 203.0.113.7, 10.0.0.5",
      want: "203.0.113.7",
    },
    {
      name: "depth larger than the chain falls back to RemoteAddr",
      trustHeaders: "true",
      depth: "2",
      remoteAddr: "10.0.0.1:8080",
      xff: "203.0.113.7",
      want: "10.0.0.1",
    },
    {
      name: "trust enabled but no XFF header falls back to RemoteAddr",
      trustHeaders: "true",
      remoteAddr: "10.0.0.1:8080",
      want: "10.0.0.1",
    },
    {
      name: "IPv4-mapped IPv6 entry is unmapped",
      trustHeaders: "true",
      remoteAddr: "10.0.0.1:8080",
      xff: "::ffff:203.0.113.7",
      want: "203.0.113.7",
    },
    {
      name: "IPv6 client entry is returned as-is",
      trustHeaders: "true",
      remoteAddr: "10.0.0.1:8080",
      xff: "2001:db8::1",
      want: "2001:db8::1",
    },
    {
      name: "unparseable target entry falls back to RemoteAddr",
      trustHeaders: "true",
      remoteAddr: "10.0.0.1:8080",
      xff: "garbage",
      want: "10.0.0.1",
    },
    {
      name: "invalid depth is clamped to 1 (rightmost)",
      trustHeaders: "true",
      depth: "abc",
      remoteAddr: "10.0.0.1:8080",
      xff: "1.1.1.1, 203.0.113.7",
      want: "203.0.113.7",
    },
    {
      name: "zero depth is clamped to 1 and does not panic",
      trustHeaders: "true",
      depth: "0",
      remoteAddr: "10.0.0.1:8080",
      xff: "1.1.1.1, 203.0.113.7",
      want: "203.0.113.7",
    },
    {
      name: "negative depth is clamped to 1",
      trustHeaders: "true",
      depth: "-3",
      remoteAddr: "10.0.0.1:8080",
      xff: "1.1.1.1, 203.0.113.7",
      want: "203.0.113.7",
    },
    {
      name: "bracketed IPv6 peer with port",
      remoteAddr: "[2001:db8::9]:443",
      want: "2001:db8::9",
    },
    {
      name: "bare IPv6 peer without port still parses",
      remoteAddr: "2001:db8::9",
      want: "2001:db8::9",
    },
    {
      name: "null peer address yields the zero Addr",
      remoteAddr: "",
      want: "",
    },
    {
      // Go net.SplitHostPort errors "too many colons" here; the
      // fallback whole string does not parse, so the zero Addr -
      // not ::1 with a malformed port silently accepted.
      name: "bracketed IPv6 with a second colon in the port is an error",
      remoteAddr: "[::1]:80:90",
      want: "",
    },
    {
      name: "bracketed IPv6 without a port is an error",
      remoteAddr: "[2001:db8::9]",
      want: "",
    },
    {
      name: "bracketed IPv6 with junk after the bracket is an error",
      remoteAddr: "[2001:db8::9]x:443",
      want: "",
    },
    {
      name: "IPv4 with a second colon is an error",
      remoteAddr: "203.0.113.9:80:90",
      want: "",
    },
  ];

  for (const tt of tests) {
    await t.test(tt.name, () => {
      const env: Record<string, string> = {
        TRUST_PROXY_HEADERS: tt.trustHeaders ?? "",
        TRUST_PROXY_DEPTH: tt.depth ?? "",
      };
      const got = clientIp(
        requestWith(tt.xff ?? ""),
        tt.remoteAddr === "" ? null : tt.remoteAddr,
        (key) => env[key] ?? "",
      );
      if (tt.want === "") {
        assert.equal(got.isValid(), false, `expected the zero Addr, got ${got}`);
        return;
      }
      assert.equal(got.toString(), tt.want);
    });
  }
});
