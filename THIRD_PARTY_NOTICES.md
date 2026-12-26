# Third-Party Notices

Folio incorporates or optionally bundles the following third-party software.

## PDFium (`chromium/8179`)

Prebuilt binaries are fetched via `scripts/fetch-pdfium.ts` from
[`bblanchon/pdfium-binaries`](https://github.com/bblanchon/pdfium-binaries)
with pinned SHA-256 digests when building with `--features pdfium`.

- Windows x64: `pdfium.dll` (`chromium/8179`)
- Linux x64: `libpdfium.so` (`chromium/8179`)
- Android arm64-v8a: `libpdfium.so` (`chromium/8179`)

### License (BSD-3-Clause)

```text
Copyright 2014 The PDFium Authors. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google Inc. nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## pdfium-render

Rust bindings to PDFium (`MIT` / `Apache-2.0`). See https://github.com/ajrcarey/pdfium-render.

## PDF.js (`pdfjs-dist`)

Used as the lazy-loaded Web/PWA and macOS fallback PDF engine (`Apache-2.0`). See https://github.com/mozilla/pdf.js.
