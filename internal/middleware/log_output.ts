// Port of internal/middleware/log_output.go.

export interface ByteWriter {
  write(line: Uint8Array): void;
}

// The port is required: without it a four-part version number would match.
const peerAddressPattern =
  /(?:\[[0-9A-Fa-f:.]+(?:%[^\]\s]+)?\]|(?:\d+\.){3}\d+):\d+/g;

export class PeerAddressRedactor implements ByteWriter {
  output: ByteWriter;

  constructor(output: ByteWriter) {
    this.output = output;
  }

  // Go Write returns len(line), nil even though the redacted line is
  // shorter; a failing sink returns 0 and the error (thrown here).
  write(line: Uint8Array): number {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(line);
    const redacted = text.replace(peerAddressPattern, "REDACTED");
    this.output.write(new TextEncoder().encode(redacted));
    return line.length;
  }
}

export function redactPeerAddresses(output: ByteWriter): ByteWriter {
  return new PeerAddressRedactor(output);
}

// String form for log sinks that already carry text (the config logger
// applies the same pattern; kept here as the mirrored home).
export function redactPeerAddressesInText(line: string): string {
  return line.replace(peerAddressPattern, "REDACTED");
}
