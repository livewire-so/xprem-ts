// Injected clock contract, frozen at stage 4 (PORTING.md section 8).
//
// Mirrored code never reads the wall clock or a monotonic source
// directly; the entry point / composition root injects a Clock.
// Elapsed-time logic (cache expiry, lease TTL, logging duration) uses
// the monotonic reading; persisted or cross-process values use the
// wall reading. Mixing them (storing a monotonic reading, comparing
// wall times across a clock step) is a defect.
//
// The wall return type is decided: one bigint nanosecond count since
// the Unix epoch, not a Date (millisecond truncation) and not a
// {seconds, nanos} pair. One scalar compares, subtracts, and feeds
// the section 8 formatter and duration arithmetic directly; conversion
// to Date, {seconds, nanos}, or milliseconds happens explicitly at
// timer/driver/wire boundaries, never inside mirrored code.
// Fractional-millisecond and plain-millisecond clocks are forbidden in
// mirrored code.
//
// Consistency: code that needs wall and monotonic for the same event
// (a log line's timestamp plus its elapsed time, a lease's wall expiry
// derived from a monotonic deadline) takes one now() snapshot, whose
// two readings come from a single underlying sample. Two separate
// nowWallNs()/nowMonotonicNs() calls are never mutually consistent,
// in either order, and must not be treated as a pair.

export interface ClockSnapshot {
  wallNs: bigint;
  monotonicNs: bigint;
}

export interface Clock {
  nowWallNs(): bigint;
  nowMonotonicNs(): bigint;
  now(): ClockSnapshot;
}

// Milliseconds (fractional) to nanoseconds without routing the whole
// value through a float64 nanosecond count: the integer millisecond
// part converts exactly through bigint, and only the sub-millisecond
// fraction is rounded. A direct ms * 1e6 float multiplication loses
// nanosecond digits at wall-clock magnitude.
function millisecondsToNs(milliseconds: number): bigint {
  const wholeMs = Math.floor(milliseconds);
  const fractionNs = Math.round((milliseconds - wholeMs) * 1_000_000);
  return BigInt(wholeMs) * 1_000_000n + BigInt(fractionNs);
}

// One underlying sample: performance.timeOrigin plus a single
// performance.now() read gives the wall reading, and that same read
// gives the monotonic reading, so a snapshot pair is consistent by
// construction. performance is a web-standard global on every target
// runtime (Node, Bun, Workers, Vercel, Supabase Edge/Deno); a runtime
// that coarsens performance.now() resolution coarsens both readings
// together, which the paired-snapshot rule already assumes.
function sampleSystemClock(): ClockSnapshot {
  const monotonicMs = performance.now();
  return {
    wallNs: millisecondsToNs(performance.timeOrigin + monotonicMs),
    monotonicNs: millisecondsToNs(monotonicMs),
  };
}

export const systemClock: Clock = {
  nowWallNs(): bigint {
    return sampleSystemClock().wallNs;
  },
  nowMonotonicNs(): bigint {
    return sampleSystemClock().monotonicNs;
  },
  now(): ClockSnapshot {
    return sampleSystemClock();
  },
};

// FakeClock is the test double for the frozen contract. It starts at
// a fixed snapshot and moves only when the test moves it, so expiry
// and lease logic can be driven to exact nanosecond boundaries.
// advance() moves wall and monotonic together (time passing);
// setWallNs() moves the wall reading alone (a clock step), which is
// how tests prove elapsed-time logic does not follow the wall clock.
export class FakeClock implements Clock {
  private wallNs: bigint;
  private monotonicNs: bigint;

  constructor(initial?: Partial<ClockSnapshot>) {
    this.wallNs = initial?.wallNs ?? 0n;
    this.monotonicNs = initial?.monotonicNs ?? 0n;
  }

  nowWallNs(): bigint {
    return this.wallNs;
  }

  nowMonotonicNs(): bigint {
    return this.monotonicNs;
  }

  now(): ClockSnapshot {
    return { wallNs: this.wallNs, monotonicNs: this.monotonicNs };
  }

  advance(deltaNs: bigint): void {
    this.wallNs += deltaNs;
    this.monotonicNs += deltaNs;
  }

  setWallNs(wallNs: bigint): void {
    this.wallNs = wallNs;
  }

  setMonotonicNs(monotonicNs: bigint): void {
    this.monotonicNs = monotonicNs;
  }
}
