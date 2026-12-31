import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Addr,
  Prefix,
  addrFrom4,
  addrFrom16,
  addrFromSlice,
  mustParseAddr,
  mustParsePrefix,
  parseAddr,
  parsePrefix,
  prefixFrom,
} from "./net_netip.ts";

// Golden vectors produced by running Go net/netip.
test("parseAddr formats canonical forms incl. zone and 4-in-6", () => {
  const cases: Array<[string, string, boolean, boolean, boolean, string]> = [
    ["1.2.3.4", "1.2.3.4", true, false, false, ""],
    ["0.0.0.0", "0.0.0.0", true, false, false, ""],
    ["255.255.255.255", "255.255.255.255", true, false, false, ""],
    ["::", "::", false, true, false, ""],
    ["::1", "::1", false, true, false, ""],
    ["fe80::1%eth0", "fe80::1%eth0", false, true, false, "eth0"],
    ["2001:db8::1", "2001:db8::1", false, true, false, ""],
    ["::ffff:1.2.3.4", "::ffff:1.2.3.4", false, true, true, ""],
    ["::ffff:0102:0304", "::ffff:1.2.3.4", false, true, true, ""],
    ["1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7:8", false, true, false, ""],
    [
      "2001:0db8:0000:0000:0000:ff00:0042:8329",
      "2001:db8::ff00:42:8329",
      false,
      true,
      false,
      "",
    ],
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1", false, true, false, ""],
    ["2001:0:0:1:0:0:0:1", "2001:0:0:1::1", false, true, false, ""],
    ["0:0:1:0:0:0:0:1", "0:0:1::1", false, true, false, ""],
    ["1:0:0:2:0:0:0:3", "1:0:0:2::3", false, true, false, ""],
    ["ff01:0:0:0:0:0:0:101", "ff01::101", false, true, false, ""],
    ["::ffff:0:0", "::ffff:0.0.0.0", false, true, true, ""],
    ["1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5:6:102:304", false, true, false, ""],
  ];
  for (const [input, formatted, is4, is6, is4In6, zone] of cases) {
    const addr = parseAddr(input);
    assert.equal(addr.string(), formatted, input);
    assert.equal(addr.isValid(), true, input);
    assert.equal(addr.is4(), is4, input);
    assert.equal(addr.is6(), is6, input);
    assert.equal(addr.is4In6(), is4In6, input);
    assert.equal(addr.zone(), zone, input);
  }
});

test("parseAddr error text is byte-identical to Go", () => {
  const cases: Array<[string, string]> = [
    ["01.2.3.4", 'ParseAddr("01.2.3.4"): IPv4 field has octet with leading zero'],
    ["1.2.3", 'ParseAddr("1.2.3"): IPv4 address too short'],
    ["1.2.3.4.5", 'ParseAddr("1.2.3.4.5"): IPv4 address too long'],
    ["1::2::3", 'ParseAddr("1::2::3"): multiple :: in address (at ":3")'],
    ["12345::", 'ParseAddr("12345::"): each group must have 4 or less digits (at "12345::")'],
    ["gggg::", 'ParseAddr("gggg::"): each colon-separated field must have at least one digit (at "gggg::")'],
    ["::ffff:999.1.1.1", 'ParseAddr("::ffff:999.1.1.1"): IPv4 field has value >255'],
    ["fe80::1%", 'ParseAddr("fe80::1%"): zone must be a non-empty string'],
    ["1.2.3.4%zone", 'ParseAddr("1.2.3.4%zone"): unexpected character (at "%zone")'],
    ["", 'ParseAddr(""): unable to parse IP'],
    ["1..2.3", 'ParseAddr("1..2.3"): IPv4 field must have at least one digit (at ".2.3")'],
    ["a.b.c.d", 'ParseAddr("a.b.c.d"): unexpected character (at "a.b.c.d")'],
    ["1:2:3:4:5:6:7:8:9", 'ParseAddr("1:2:3:4:5:6:7:8:9"): trailing garbage after address (at "9")'],
    ["1:2:3:4:5:6:7", 'ParseAddr("1:2:3:4:5:6:7"): address string too short'],
    ["::ffff:1.2.3", 'ParseAddr("::ffff:1.2.3"): IPv4 address too short'],
    ["%eth0", 'ParseAddr("%eth0"): missing IPv6 address'],
    ["1:2:3:4:5:6:7:8::", 'ParseAddr("1:2:3:4:5:6:7:8::"): the :: must expand to at least one field of zeros'],
    ["1:2:3:4:5:6:7:1.2.3.4", 'ParseAddr("1:2:3:4:5:6:7:1.2.3.4"): embedded IPv4 address must replace the final 2 fields of the address (at "1.2.3.4")'],
    // Dispatch is by first separator; IPv4 errors follow Go's
    // scan order (leading zero / >255 before trailing garbage).
    ["1.2.3.4:80", 'ParseAddr("1.2.3.4:80"): unexpected character (at ":80")'],
    ["abc%zone", 'ParseAddr("abc%zone"): missing IPv6 address'],
    ["01x.2.3.4", 'ParseAddr("01x.2.3.4"): IPv4 field has octet with leading zero'],
    ["256x.2.3.4", 'ParseAddr("256x.2.3.4"): IPv4 field has value >255'],
    ["1 .2.3.4", 'ParseAddr("1 .2.3.4"): unexpected character (at " .2.3.4")'],
    ["1.2.3.4.", 'ParseAddr("1.2.3.4."): IPv4 field must have at least one digit (at ".")'],
    ["1.", 'ParseAddr("1."): IPv4 field must have at least one digit (at ".")'],
    ["1.2.3.4.x", 'ParseAddr("1.2.3.4.x"): IPv4 address too long'],
    [".1.2.3", 'ParseAddr(".1.2.3"): IPv4 field must have at least one digit (at ".1.2.3")'],
  ];
  for (const [input, message] of cases) {
    assert.throws(() => parseAddr(input), { message }, input);
  }
});

test("zero Addr, unmap, withZone, compare ordering", () => {
  const zero = new Addr();
  assert.equal(zero.string(), "invalid IP");
  assert.equal(zero.isValid(), false);
  assert.equal(zero.is4(), false);
  assert.equal(zero.is6(), false);
  assert.equal(zero.unmap().string(), "invalid IP");
  assert.equal(zero.less(mustParseAddr("1.2.3.4")), true);
  assert.equal(zero.compare(mustParseAddr("::")), -1);
  assert.deepEqual([...zero.marshalText()], []);

  const mapped = mustParseAddr("::ffff:1.2.3.4");
  assert.equal(mapped.unmap().string(), "1.2.3.4");
  assert.equal(mapped.unmap().is4(), true);
  assert.deepEqual([...mapped.as4()], [1, 2, 3, 4]);

  assert.equal(mustParseAddr("1.2.3.4").withZone("eth0").string(), "1.2.3.4");
  assert.equal(mustParseAddr("fe80::1%eth0").withZone("").string(), "fe80::1");
  assert.equal(
    mustParseAddr("1.2.3.4").compare(mustParseAddr("::1")),
    -1,
  );
  assert.equal(
    mustParseAddr("1.2.3.4").compare(mustParseAddr("::ffff:1.2.3.4")),
    -1,
  );
  assert.equal(
    mustParseAddr("fe80::1%eth0").compare(mustParseAddr("fe80::1%eth1")),
    -1,
  );
  assert.equal(
    mustParseAddr("fe80::1").compare(mustParseAddr("fe80::1%eth0")),
    -1,
  );
  assert.equal(addrFrom4(new Uint8Array([1, 2, 3, 4])).string(), "1.2.3.4");
  assert.equal(
    addrFrom16(
      new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 1, 2, 3, 4]),
    ).string(),
    "::ffff:1.2.3.4",
  );
  assert.equal(addrFromSlice(new Uint8Array([1, 2, 3, 4]))?.string(), "1.2.3.4");
  assert.equal(addrFromSlice(new Uint8Array([1, 2, 3])), null);
});

test("address predicates follow Go definitions", () => {
  // [addr, private, loopback, unspecified, multicast, llu, llm, global]
  const cases: Array<[string, boolean, boolean, boolean, boolean, boolean, boolean, boolean]> = [
    ["10.0.0.1", true, false, false, false, false, false, true],
    ["172.31.255.1", true, false, false, false, false, false, true],
    ["172.32.0.1", false, false, false, false, false, false, true],
    ["192.168.1.1", true, false, false, false, false, false, true],
    ["100.64.0.1", false, false, false, false, false, false, true],
    ["fd00::1", true, false, false, false, false, false, true],
    ["fe80::1", false, false, false, false, true, false, false],
    ["ff02::1", false, false, false, true, false, true, false],
    ["::", false, false, true, false, false, false, false],
    ["0.0.0.0", false, false, true, false, false, false, false],
    ["8.8.8.8", false, false, false, false, false, false, true],
    ["::ffff:10.0.0.1", true, false, false, false, false, false, true],
    ["169.254.1.1", false, false, false, false, true, false, false],
    ["255.255.255.255", false, false, false, false, false, false, false],
    ["127.0.0.1", false, true, false, false, false, false, false],
    ["224.0.0.1", false, false, false, true, false, true, false],
    ["224.0.1.1", false, false, false, true, false, false, false],
    // 4-in-6 zero is neither unspecified nor global unicast.
    ["::ffff:0.0.0.0", false, false, false, false, false, false, false],
  ];
  for (const [input, priv, loop, unspec, multi, llu, llm, global] of cases) {
    const addr = mustParseAddr(input);
    assert.equal(addr.isPrivate(), priv, `${input} private`);
    assert.equal(addr.isLoopback(), loop, `${input} loopback`);
    assert.equal(addr.isUnspecified(), unspec, `${input} unspecified`);
    assert.equal(addr.isMulticast(), multi, `${input} multicast`);
    assert.equal(addr.isLinkLocalUnicast(), llu, `${input} llu`);
    assert.equal(addr.isLinkLocalMulticast(), llm, `${input} llm`);
    assert.equal(addr.isGlobalUnicast(), global, `${input} global`);
  }
});

test("Prefix parse, masked, contains, errors", () => {
  const p = mustParsePrefix("10.1.2.3/8");
  assert.equal(p.string(), "10.1.2.3/8");
  assert.equal(p.masked().string(), "10.0.0.0/8");
  assert.equal(p.bits(), 8);
  assert.equal(p.contains(mustParseAddr("10.9.9.9")), true);
  assert.equal(p.contains(mustParseAddr("11.0.0.1")), false);
  assert.equal(p.contains(mustParseAddr("::ffff:10.1.2.3")), false);
  assert.equal(
    mustParsePrefix("fe80::/64").contains(mustParseAddr("fe80::1%eth0")),
    false,
  );
  assert.equal(mustParsePrefix("2001:db8::/32").masked().string(), "2001:db8::/32");
  assert.equal(mustParsePrefix("::ffff:1.2.3.0/120").string(), "::ffff:1.2.3.0/120");
  assert.equal(
    mustParsePrefix("10.0.0.0/8").overlaps(mustParsePrefix("10.1.0.0/16")),
    true,
  );
  assert.equal(
    mustParsePrefix("10.0.0.0/8").overlaps(mustParsePrefix("11.0.0.0/8")),
    false,
  );

  const zero = new Prefix();
  assert.equal(zero.string(), "invalid Prefix");
  assert.equal(zero.isValid(), false);
  assert.equal(zero.bits(), -1);
  assert.equal(zero.addr().string(), "invalid IP");
  assert.equal(zero.masked().string(), "invalid Prefix");
  assert.equal(zero.contains(mustParseAddr("1.2.3.4")), false);
  assert.equal(zero.isSingleIP(), false);
  assert.equal(prefixFrom(mustParseAddr("1.2.3.4"), 33).string(), "invalid Prefix");
  assert.equal(
    prefixFrom(mustParseAddr("fe80::1%eth0"), 64).string(),
    "fe80::1/64",
  );

  const errors: Array<[string, string]> = [
    ["1.2.3.4/33", 'netip.ParsePrefix("1.2.3.4/33"): prefix length out of range'],
    ["1.2.3.4/-1", 'netip.ParsePrefix("1.2.3.4/-1"): bad bits after slash: "-1"'],
    ["1.2.3.4/", 'netip.ParsePrefix("1.2.3.4/"): bad bits after slash: ""'],
    ["1.2.3.4/08", 'netip.ParsePrefix("1.2.3.4/08"): bad bits after slash: "08"'],
    ["fe80::%eth0/64", 'netip.ParsePrefix("fe80::%eth0/64"): IPv6 zones cannot be present in a prefix'],
    ["bad", 'netip.ParsePrefix("bad"): no \'/\''],
    ["/8", 'netip.ParsePrefix("/8"): ParseAddr(""): unable to parse IP'],
    // Address and zone errors precede bits errors.
    ["bad/x", 'netip.ParsePrefix("bad/x"): ParseAddr("bad"): unable to parse IP'],
    ["bad/33", 'netip.ParsePrefix("bad/33"): ParseAddr("bad"): unable to parse IP'],
    ["fe80::%eth0/x", 'netip.ParsePrefix("fe80::%eth0/x"): IPv6 zones cannot be present in a prefix'],
    ["/x", 'netip.ParsePrefix("/x"): ParseAddr(""): unable to parse IP'],
  ];
  for (const [input, message] of errors) {
    assert.throws(() => parsePrefix(input), { message }, input);
  }
});

test("Addr/Prefix invariants, As4 zero, AddrFrom length checks", () => {
  assert.throws(() => new Addr().as4(), { message: "As4 called on IP zero value" });
  assert.throws(() => mustParseAddr("::1").as4(), {
    message: "As4 called on IPv6 address",
  });
  assert.throws(() => addrFrom4(new Uint8Array(3)), /exactly 4 bytes/);
  assert.throws(() => addrFrom4(new Uint8Array(5)), /exactly 4 bytes/);
  assert.throws(() => addrFrom16(new Uint8Array(15)), /exactly 16 bytes/);
  assert.throws(() => addrFrom16(new Uint8Array(17)), /exactly 16 bytes/);
  assert.throws(
    () => new Addr({ kind: "4", bytes: new Uint8Array(3) }),
    /exactly 4 bytes/,
  );
  // A zone on an IPv4 or invalid Addr is dropped, not carried.
  assert.equal(
    new Addr({ kind: "4", bytes: Uint8Array.of(1, 2, 3, 4), zone: "eth0" }).zone(),
    "",
  );
  assert.equal(new Addr({ zone: "eth0" }).string(), "invalid IP");
  // Out-of-range or fractional bits normalize to the zero Prefix.
  for (const bits of [33, -2, 8.5]) {
    const p = new Prefix({ addr: mustParseAddr("1.2.3.4"), bits });
    assert.equal(p.string(), "invalid Prefix", String(bits));
    assert.equal(p.bits(), -1, String(bits));
    assert.equal(p.addr().string(), "invalid IP", String(bits));
  }
  assert.equal(new Prefix({ bits: 24 }).string(), "invalid Prefix");
  assert.equal(
    new Prefix({ addr: mustParseAddr("fe80::1%eth0"), bits: 64 }).string(),
    "fe80::1/64",
  );
});
