// Pilot stub: prometheus/client_golang registry semantics reduced to the
// D1 sample (GaugeVec/CounterVec, MustRegister/Unregister, exposition).
// Throwaway; stub cost recorded separately in the pilot ledger.
//
// Semantics preserved because the sample/judge observes them:
// - MustRegister panics on a duplicate collector (same name+labels shape
//   already registered, or the same collector twice).
// - WithLabelValues panics on wrong label arity.
// - A vec with no children does not appear in exposition; families are
//   sorted by name, samples by label values, labels in declaration order.
// - Counter Inc/Add panic on negative Add; gauge Set is absolute.
// Not preserved: process/go runtime collectors, histograms, summaries,
// const labels, exposition content negotiation and gzip.

import { PortError } from "../internal/types/errors.ts";

export type MetricType = "gauge" | "counter";

interface Series {
  labelValues: string[];
  value: number;
}

export class Vec {
  readonly name: string;
  readonly help: string;
  readonly type: MetricType;
  readonly labelNames: string[];
  private readonly series = new Map<string, Series>();

  constructor(type: MetricType, name: string, help: string, labelNames: string[]) {
    this.type = type;
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
  }

  withLabelValues(...values: string[]): SeriesHandle {
    if (values.length !== this.labelNames.length) {
      throw new PortError(
        `inconsistent label cardinality: expected ${this.labelNames.length} label values but got ${values.length} in []string{${values.map((v) => JSON.stringify(v)).join(", ")}}`,
      );
    }
    const key = values.join("\x00");
    let entry = this.series.get(key);
    if (entry === undefined) {
      entry = { labelValues: [...values], value: 0 };
      this.series.set(key, entry);
    }
    return new SeriesHandle(this, entry);
  }

  seriesCount(): number {
    return this.series.size;
  }

  render(): string {
    if (this.series.size === 0) {
      return "";
    }
    const sorted = [...this.series.values()].sort((a, b) =>
      a.labelValues.join("\x00") < b.labelValues.join("\x00") ? -1 : 1,
    );
    let out = `# HELP ${this.name} ${escapeHelp(this.help)}\n# TYPE ${this.name} ${this.type}\n`;
    for (const entry of sorted) {
      const labels = this.labelNames
        .map((name, i) => `${name}=${JSON.stringify(escapeLabelValue(entry.labelValues[i]))}`)
        .join(",");
      out += labels === ""
        ? `${this.name} ${formatValue(entry.value)}\n`
        : `${this.name}{${labels}} ${formatValue(entry.value)}\n`;
    }
    return out;
  }
}

export class SeriesHandle {
  private readonly vec: Vec;
  private readonly entry: Series;

  constructor(vec: Vec, entry: Series) {
    this.vec = vec;
    this.entry = entry;
  }

  inc(): void {
    this.entry.value += 1;
  }

  add(delta: number): void {
    if (this.vec.type === "counter" && delta < 0) {
      throw new PortError("counter cannot decrease in value");
    }
    this.entry.value += delta;
  }

  set(value: number): void {
    this.entry.value = value;
  }

  get(): number {
    return this.entry.value;
  }
}

function escapeHelp(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function escapeLabelValue(s: string): string {
  // JSON.stringify in render() adds the surrounding quotes; pre-escape the
  // characters Prometheus escapes so they survive as backslash forms.
  return s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function formatValue(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Inf";
  if (v === -Infinity) return "-Inf";
  return String(v);
}

export function newGaugeVec(
  opts: { name: string; help: string },
  labelNames: string[],
): Vec {
  return new Vec("gauge", opts.name, opts.help, labelNames);
}

export function newCounterVec(
  opts: { name: string; help: string },
  labelNames: string[],
): Vec {
  return new Vec("counter", opts.name, opts.help, labelNames);
}

export class Registry {
  private readonly collectors = new Set<Vec>();

  mustRegister(collector: Vec): void {
    for (const existing of this.collectors) {
      if (existing === collector) {
        throw new PortError("duplicate metrics collector registration attempted");
      }
      if (
        existing.name === collector.name &&
        existing.labelNames.join(",") === collector.labelNames.join(",")
      ) {
        throw new PortError(
          `duplicate metrics collector registration attempted: a previously registered descriptor with the same fully-qualified name as Desc{fqName: "${collector.name}"} has different label names or a different help string`,
        );
      }
    }
    this.collectors.add(collector);
  }

  unregister(collector: Vec): boolean {
    return this.collectors.delete(collector);
  }

  exposition(): string {
    return [...this.collectors]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((c) => c.render())
      .join("");
  }
}

// The default registry mirrors prometheus.DefaultRegisterer/Gatherer.
// Tests may swap it, like the Go tests swap the defaults.
let defaultRegistry = new Registry();

export function getDefaultRegistry(): Registry {
  return defaultRegistry;
}

export function setDefaultRegistryForTest(registry: Registry): void {
  defaultRegistry = registry;
}

export function mustRegister(collector: Vec): void {
  defaultRegistry.mustRegister(collector);
}

export function unregister(collector: Vec): boolean {
  return defaultRegistry.unregister(collector);
}

// promhttp.Handler reduced to a web-standard handler serving the default
// registry's text exposition.
export function promhttpHandler(): (request: Request) => Response {
  return () =>
    new Response(defaultRegistry.exposition(), {
      status: 200,
      headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
    });
}
