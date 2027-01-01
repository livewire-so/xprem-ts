# Third-party notices

This distribution is MIT-licensed (see `LICENSE.md`). The material below
is third-party work included in, or bundled into, this tree and keeps its
own license. This file is an engineering notice inventory, not legal
advice.

## bsdiff / bspatch (BSD-style license)

`internal/bsdiff/` is a port of bsdiff 4.3 by Colin Percival. The full
license text ships with the code at `internal/bsdiff/LICENSE` and is
reproduced here so binary distributions that prune the source tree still
carry it:

> Copyright 2003-2005 Colin Percival
> All rights reserved
>
> Redistribution and use in source and binary forms, with or without
> modification, are permitted providing that the following conditions
> are met:
> 1. Redistributions of source code must retain the above copyright
>    notice, this list of conditions and the following disclaimer.
> 2. Redistributions in binary form must reproduce the above copyright
>    notice, this list of conditions and the following disclaimer in the
>    documentation and/or other materials provided with the distribution.
>
> THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR
> IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
> WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
> ARE DISCLAIMED.  IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY
> DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
> DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS
> OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
> HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT,
> STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING
> IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
> POSSIBILITY OF SUCH DAMAGE.

Test fixtures under `internal/bsdiff/testdata/` carry their own license
files (`expo-bspatch/LICENSE`, `expo-fixtures/LICENSE`) and are not part
of any distribution artifact.

## eas-cli excerpts in the eoas CLI (MIT)

Parts of `apps/eoas/src/` are copied from eas-cli v16.3.1
(650 Industries, Inc. / Expo), MIT-licensed. The file list and full MIT
text ship in the eoas package at `apps/eoas/THIRD_PARTY_NOTICES`.

## Inter font in the dashboard bundle (SIL OFL 1.1)

The dashboard bundles the Inter variable font via
`@fontsource-variable/inter`, licensed under the SIL Open Font License
1.1 (Copyright 2016 The Inter Project Authors). The full OFL text ships
with the built dashboard at `apps/dashboard/public/THIRD_PARTY_NOTICES.txt`
(copied into the dashboard `dist/` output at build time).

## Example app assets (not distributed)

`apps/example-app/` is a reference client kept for development. Its
assets (including `assets/fonts/SpaceMono-Regular.ttf`) and certificate
fixtures under `apps/example-app/certs/` are not part of the server
image, the Helm chart, or either npm package; the artifact scan in
`scripts/porting/check-ee-boundary.mjs` blocks key/certificate fixtures
from scanned artifacts. Test private keys under `test/keys/` are
fixtures with the same never-distributed status.

## Logos and trademarks

Vendor logos under `.github/img/logos/` and product names referenced in
documentation are trademarks of their respective owners and are used
only to identify supported integrations. No trademark rights are
granted by this repository.

## Dependencies

Runtime and build dependencies (npm packages listed in the various
`package.json` / `package-lock.json` files) are not vendored into this
tree; each carries its own license in its installed package. The server
image's production dependency tree is installed from the root lockfile
at image build time, so the installed packages' own license files ship
inside the image's `node_modules`.
