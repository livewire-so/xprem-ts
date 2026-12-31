#!/usr/bin/env python3
"""Drive an interactive CLI under a pseudo-terminal.

eoas republish is interactive-only: it refuses to prompt unless
stdin is a TTY (apps/eoas/src/lib/prompts.ts). This helper gives it
a real pty and plays an expect/send script, so the unmodified CLI
can be driven unattended without patching it.

Usage:
  pty-drive.py --timeout SECONDS --cwd DIR --env KEY=VALUE ... \
      --step 'EXPECT_SUBSTRING=>SEND_ESCAPED' ... -- COMMAND [ARGS...]

Steps run in order: wait until EXPECT_SUBSTRING appears in the
output since the previous step, then write SEND (with \\r, \\n,
\\x1b and \\x03 escapes decoded) to the pty. After the last step,
wait for the command to exit. All output is echoed to stdout.
Exit code is the command's exit code, or 124 on timeout.
"""

import argparse
import codecs
import os
import pty
import select
import subprocess
import sys
import time


def parse_args(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--timeout", type=float, default=120)
    parser.add_argument("--cwd", default=None)
    parser.add_argument("--env", action="append", default=[])
    parser.add_argument("--step", action="append", default=[])
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if args.command and args.command[0] == "--":
        args.command = args.command[1:]
    if not args.command:
        parser.error("no command given")
    return args


def main():
    args = parse_args(sys.argv[1:])
    env = dict(os.environ)
    for pair in args.env:
        key, _, value = pair.partition("=")
        env[key] = value
    steps = []
    for raw in args.step:
        expect, sep, send = raw.partition("=>")
        if not sep:
            print(f"pty-drive: bad step {raw!r}, expected EXPECT=>SEND", file=sys.stderr)
            return 2
        steps.append((expect, codecs.decode(send, "unicode_escape")))

    master, slave = pty.openpty()
    proc = subprocess.Popen(
        args.command,
        cwd=args.cwd,
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
    )
    os.close(slave)
    os.set_blocking(master, False)

    deadline = time.monotonic() + args.timeout
    buffer = ""
    step_index = 0
    exit_code = None
    while True:
        if time.monotonic() > deadline:
            print(f"\npty-drive: timeout after {args.timeout}s at step {step_index}", file=sys.stderr)
            proc.kill()
            proc.wait()
            return 124
        ready, _, _ = select.select([master], [], [], 0.2)
        if ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                chunk = b""
            if chunk:
                text = chunk.decode("utf-8", errors="replace")
                sys.stdout.write(text)
                sys.stdout.flush()
                buffer += text
        if step_index < len(steps):
            expect, send = steps[step_index]
            if expect in buffer:
                # Consume up to the match so later steps cannot
                # re-match the same prompt text.
                buffer = buffer[buffer.index(expect) + len(expect):]
                time.sleep(0.3)  # let the prompt finish rendering
                os.write(master, send.encode())
                step_index += 1
                continue
        if proc.poll() is not None:
            # Drain whatever is left, then finish.
            try:
                while True:
                    chunk = os.read(master, 65536)
                    if not chunk:
                        break
                    sys.stdout.write(chunk.decode("utf-8", errors="replace"))
            except OSError:
                pass
            exit_code = proc.returncode
            break
    sys.stdout.flush()
    if step_index < len(steps):
        print(
            f"\npty-drive: command exited after {step_index}/{len(steps)} steps",
            file=sys.stderr,
        )
    return exit_code if exit_code is not None else 1


if __name__ == "__main__":
    sys.exit(main())
