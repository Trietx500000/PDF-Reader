# Folio — Warm Tactile Academic PDF Reader, Study & Homework Studio

Folio (**v2.3.1**, [MIT Licensed](LICENSE)) is a cross-platform (Windows, macOS, Linux, Android APK, F-Droid-ready source build, and offline-installable PWA) PDF & EPUB reader, lecture study workspace, homework editor, and comfortable book reader designed around calm, low-glare stationery aesthetics.

---

## Highlights

- **Non-Destructive Sidecar Architecture:** Original PDFs are never altered while studying or annotating. Highlights, vector ink strokes, text boxes, KaTeX math blocks, stamps, whiteouts, pasted diagrams, Formula Peek cards, and inserted solution sheets are saved in normalized page space (`0.0–1.0`) inside `.notes.json` sidecars keyed by full-file `SHA-256` fingerprint (with byte-verified automatic migration of legacy 64 KB hashes).
- **Calm, Readable Interface (UI/UX Overhaul):** Flattened card-in-card borders into single hairline surfaces, a `13–15px` desktop UI text baseline, a shared accessible `<dialog>`-based `ModalShell` (focus trap, `Esc`, reduced-motion aware), `onAccent` text tokens with every theme calibrated to **WCAG 2.2 AA (≥ 4.5:1)**, subtle `3px` chamfered pills/tabs even in *Strict Architectural* (`0px`) corner mode, browser pinch-zoom re-enabled (`user-scalable=no` removed), and an *Accessible* reading pairing using **Atkinson Hyperlegible**.
- **EPUB 2/3 Reader:** Disk-streaming EPUB parser with a sanitized reflowable reader, chapter TOC, RTL-aware page turns, adjustable font size (`14–28px`), FTS search, and EPUB security scanning.
- **10 Curated Optical Themes & 5 Mix-and-Match Layers:** Warm Washi, Penguin Classic, Moleskine Ivory, Swiss Grid, Kyoto Moss, Nordic Fjord, Obsidian Espresso, Tokyo Midnight, Kindle E-Ink, and Cyanotype — paired independently with 5 **Paper Looks** (*Original*, *Warm Paper*, *Smart Dark*, *Clean up messy scans*, *Grayscale*), 5 scratchpad templates (`dot`, `grid`, `ruled`, `cornell`, `blank`), 4 pen sets, 3 typography pairings, and 3 corner geometries.
- **Three Focused Modes (`Read | Study | Edit`):**
  - **Read:** Auto-retracting top bar, `Single` / `Continuous` / `Spread` layouts with scroll-synced active page tracking, adjustable margins, Reading Ruler, Bookmarks & TOC thumbnail sidebar, Zen mode (`Z`), and a compact text selection popover (*Amber* / *Coral* highlight, **Copy**, **Note**, **Find**). On viewports `< 1024px` the Contents sidebar becomes an overlay drawer with a scrim, and on `<= 1440px` opening one side drawer auto-collapses the other to avoid a squeezed 3-pane layout.
  - **Study:** Pull-out Engineering Scratchpad (docked side-by-side on desktop, responsive sheet on mobile), `perfect-freehand` vector ink, multiply highlighter, atomic single-Undo stroke & element eraser, draggable Markdown + KaTeX `NoteOverlay` cards, collapsible & removable **Formula Peek** cards (`Pin Peek` button or `Alt+Drag`), and `+ Page` inserted solution sheets.
  - **Edit:** Click-anywhere homework typewriter with printed-line baseline snapping, **9 curated fonts** across **Core** (*Sans*, *Literata Serif*, *JetBrains Mono*), **Academic & Form** (*EB Garamond*, *STIX Math*, *Courier Prime*), and **Handwriting** (*Patrick Hand*, *Caveat Script*, *Shantell Sans*), persistent bottom **Font / Size / Ink** bars (`EditToolbar` & `MobileBottomBar`) plus inline contextual mini-toolbar, direct drag-to-move / corner-resize / double-click-to-edit text boxes, live `fx` KaTeX math nodes, stamps (`✓`, `✗`, circle, box, date), color-sampling whiteouts, clipboard/file image pasting, Page Organizer (reorder, rotate, insert sheets, extract subset PDF, send selection to Export Studio), and the full **Export Studio** (`pdf-lib` + pure-TS ISO 32000 encryption).
- **Export Studio (PDF, Password Encryption, PNG/ZIP & Notes Backup):** Customize every export with Open & Owner passwords (`AES-256`, `AES-128`, `RC4-128`) and granular permission locks (printing, copying, modifying, annotating, forms, assembly); page range filters (`All`, `Current`, `Custom Range`, `Annotated`, `Study Sheets`, `PDF Pages`); `Original` / `A4` / `US Letter` sizing & orientation; individual layer toggles; paper look/theme bake-in; watermarks, headers/footers (`{title}`, `{date}`, `{page}`, `{total}`), and page numbers; quality/object-stream compression; metadata editing or privacy stripping; and annotated `.png`/`.zip` or `.folio-notes.json` backups.
- **Exact Reading Position Persistence:** Sub-page fractional scroll offsets (`scrollPageOffset`) and `currentPage` are persisted into sidecars and flushed immediately on window close, app hide, or tab close so reopening a PDF lands on the exact spot you left off.
- **Cross-Lecture Search & Command Palette:** Instant **PDF name / filename search** (matches title, raw filename with or without `.pdf`, `_`/`-` separators, diacritics, and collection) shown as **Document** hits above in-page passage hits, plus full-text search across all indexed PDFs and annotations (`Ctrl+Shift+F` or `/`), backed by SQLite FTS5 (`rusqlite` bundled) in Tauri Desktop/Mobile and an IndexedDB indexer in web/PWA mode.
- **Free-Form Reading Desk:** Drag book covers to reorder your shelf (order persists across sessions and is not reset by re-opening a book), drag a cover onto a collection tab to move it, or use **Move Earlier / Move Later** from the cover `...` menu for touch and keyboard.
- **Smooth Cursor-Anchored Zoom & Low-RAM Rendering:** `Ctrl+Wheel` / trackpad pinch zoom uses a GPU `transform: scale()` preview anchored under the pointer (no React re-render or reflow per tick) and commits the exact layout ~110 ms after the gesture settles. Pages render through an opaque HiDPI canvas capped at ~8.5 MP, with high-zoom (`> 1.75x`) **viewport tile rendering** so VRAM stays bounded to roughly one screenful, adaptive neighbor pre-render, and WebP thumbnails.
- **Memory Hygiene:** Only the active tab plus one recent tab keep a parsed PDF resident (LRU eviction), closing a tab frees its undo history, sidecar, and security report, PDF.js `doc.cleanup()` runs on tab switch and when returning to the Desk, the invisible text layer mounts only on the current, hovered, or searched page, and blur-backed overlays were replaced by plain translucent surfaces.
- **Pre-Parse Security Quarantine Gate:** Every PDF is deep-scanned (`pdf_security/` natively, mirrored in `pdfSecurityScan.ts` for Web/PWA) **before** PDFium or PDF.js ever parses it. Detects JavaScript, `/Launch`, XFA, hex-obfuscated keywords, polyglot headers (PE/ELF/ZIP/RAR/shebang/PHP/HTML), hex-encoded and dangerous URIs (`javascript:`, `ms-msdt:`, `search-ms:`, `smb://`, quadruple-slash `file:` bypasses), embedded executable payloads (PE/ELF/Mach-O/LNK/CAB), bounded `/ObjStm` inflation, decompression bombs, filter-chain bombs, and nesting bombs. Clean and `caution` PDFs open instantly; `high`-risk PDFs pause at a quarantine screen offering **Close & Delete** or **Open Anyway (Safe View)**, which disables form/annotation rendering, high-zoom tiling, and background indexing. Context-scoped string checks keep false positives near zero on LaTeX, Word 365 MathML, and NotebookLM PDFs.
- **OS-Sandboxed PDFium Worker (Windows & Linux):** Native PDFium runs out-of-process in a sealed child of `folio.exe` (`--pdf-sandbox-worker`). On Windows: Restricted Token + Low Integrity + Win32 Job Object (no child processes, UI isolation, 1.5 GiB cap, kill-on-close) + ACG (`ProhibitDynamicCode`) + image-load hardening. On Linux: `PR_SET_NO_NEW_PRIVS`, `RLIMIT_AS`, and an x86_64 `seccomp-bpf` filter blocking network, exec, fork, ptrace, and filesystem mutation. The worker never receives a file path — PDFium reads bytes through a brokered pipe reader, and pages return as raw RGBA frames. A hostile PDF crashing PDFium only kills the sandbox child; `folio.exe` stays alive and respawns it. Symlink and post-import tamper (`mtime`) checks guard linked PDFs.
- **Sharp Zoom & Visible Scrollbars:** Warm-toned 10px scrollbars with a stable gutter stay clearly visible beside the desk and pages, and zooming never flashes blank thanks to double-buffered canvas swaps.
- **Graceful Recovery From Missing/Corrupt PDFs:** If a document's stored binary is missing or unreadable, the page sheet shows an inline "Unable to load page" card with the reason, and the Contents sidebar and Page Organizer simply skip thumbnails — no unhandled errors or blank crashes.
- **Open Straight From File Explorer & Security Hardening:** Register Folio as your default PDF app (or use *Open with*) and double-clicking a `.pdf` opens it directly in the reader instead of the library. A second double-click while Folio is already running forwards the file via a CSPRNG-authenticated localhost channel and focuses the window. The Tauri WebView enforces a strict Content Security Policy (no `'unsafe-eval'` or inline scripts), disables PDF.js `eval`/XFA evaluation, rejects Windows UNC/network paths, uses one-time opaque launch handles instead of arbitrary file path reads, and bounds image/file memory budgets (`250 MB` / `16 MP`).
- **Consistent Bottom Toolbars:** The Study and Edit floating toolbars share one unified desktop baseline (`16px` from bottom) alongside the zoom pill and are centered over the PDF canvas pane (not the window), so they stay aligned when side drawers open. They are **always visible by default**; enable **Auto-hide bottom toolbars** in Settings to reveal them only when hovering near the bottom edge.
- **Adaptive Ink Across Themes:** Default black/blue pen strokes carry an `inkRole` and are re-tinted for legibility on dark themes and *Smart Dark* paper, while explicit color choices are preserved; thumbnails follow the active paper look.
- **Native-Feeling Window Chrome:** Custom Windows caption buttons are hidden on macOS so the system traffic lights are used instead.
- **Readable In Every Theme:** The Font and Size pickers are theme-matched custom menus, and native dropdowns now follow each theme's light/dark `color-scheme`, so text keeps strong contrast across all 10 palettes.
- **10,000+ Page Virtualized Reading:** Continuous scroll mounts only the ~5–9 pages near the viewport (`O(log N)` prefix-sum layout), serves large PDFs to PDF.js through byte-range reads from Rust instead of loading whole files into the WebView, and keeps your exact page when zooming or resizing.
- **SQLite Workspace Storage & Backups:** Desktop data lives in a WAL `workspace.db` (library, settings, per-page annotation deltas, content-addressed assets) with atomic sidecar writes, zero-copy linking of local PDFs (or optional copy-into-Folio), OPFS chunked storage on web, and full-workspace `.zip` backup / restore plus duplicate pruning in **Settings → Library, Storage & Backup**.
- **Formula → LaTeX OCR (MixTeX):** Manage the local MixTeX ONNX model in the **OCR Model Manager** (resumable SHA-256-verified download, custom folder, optional self-hosted HTTP endpoint). Use the **Scan Math** tool in Edit mode, or the **LaTeX** button on a Formula Peek card, to turn a formula image into an editable KaTeX math note. Inference runs offline on CPU through a dynamically loaded ONNX Runtime that Folio can download for you.
- **Book & Scanned-PDF Text OCR:** PDFs made of photos or scans of book pages become selectable, copyable, highlightable, and searchable. Use **Scan Text** in the top bar to OCR the current page, a page range, or all image-only pages (with progress and stop), or the **Scan Text** box tool in Edit mode to copy text from a region. Results persist in `workspace.db` and feed full-book search. English (PP-OCR Lite) is the default model.
- **Browsable OCR Model Manager:** Search and filter a catalog of OCR models by task (Book & Document Text vs Math & Formulas), language, and size — English (Lite / High Accuracy), Latin/European, Chinese + English, Korean, Cyrillic, Arabic, Greek, Hindi, and MixTeX — with resumable verified downloads, custom folders, per-category active model, and one shared ONNX Runtime.
- **Region Screenshot & Context-Aware Right-Click:** Press `Ctrl+Shift+X` (or use **Snip** in the top bar) and drag a box on any page to capture a crisp 2x / 3x image, with optional annotations and paper look, then copy, save PNG / JPG, pin, paste onto the page, or send to OCR. Right-clicking now works in every mode and adapts to selected text, pasted images, math / text / highlight elements, or an empty page.
- **Consistent Speed Across Web & Desktop:** Search, storage, EPUB, and export paths share the same code on Web/PWA and Tauri, with the fast native path chosen automatically when available. Single-document search on desktop goes through SQLite FTS5; on Web it uses a lazily rebuilt trigram + per-document index. Large files (`> 16 MiB`) stream through OPFS / disk instead of being held in memory, and KaTeX plus secondary modals load only when first used.
- **Native Window Chrome Per OS:** macOS uses native window decorations and traffic lights (`tauri.macos.conf.json`), while Windows and Linux keep the frameless custom title bar. Fullscreen works the same on every desktop OS.
- **Installable PWA & Zero-Android-Studio Mobile Support:** Built-in `vite-plugin-pwa` Warm Washi manifest (`#F5F2EA`, `display: "standalone"`, Workbox offline precaching + Google Fonts runtime caching), mobile safe-area inset layout (`env(safe-area-inset-top/bottom)`), mobile window-control hiding, and automated GitHub Actions `.apk` builds.

---

## Keyboard Shortcuts

Press `?` anywhere in the app to open the in-app **Keyboard Shortcuts** sheet (`ShortcutsModal`, generated from `src/lib/shortcuts.ts`). On macOS, use `Cmd` in place of `Ctrl`.

| Shortcut | Action |
|---|---|
| `Ctrl+K` | Open / close Command Palette |
| `Ctrl+O` | Open PDF or EPUB file |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+Shift+Tab` | Close tab / next tab / previous tab |
| `Ctrl+,` | Open / close Settings |
| `F11` | Toggle fullscreen & Zen mode |
| `?` | Show keyboard shortcuts |
| `Ctrl+F` / `/` | Search in document (or library on the Desk) |
| `Ctrl+Shift+F` | Cross-lecture search across all files |
| `Ctrl+G` / `Ctrl+Shift+N` | Jump to page / chapter |
| `J` / `K` | Next / previous page or chapter |
| `PageDown` / `PageUp`, `Space` / `Shift+Space` | Scroll or turn a screen / page |
| `Home` / `End` | First / last page (chapter in EPUB) |
| `Ctrl+B` / `F4` | Toggle Contents & Thumbnails sidebar |
| `B` / `Ctrl+Shift+D` | Toggle bookmark on current page / chapter |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Zoom in / out / reset (EPUB: font size) |
| `Ctrl+1` / `2` / `3` | Single / Continuous / Spread layout |
| `Ctrl+]` / `Ctrl+[` | Rotate current PDF page CW / CCW |
| `Ctrl+L` / `Z` | Toggle Book Zen mode |
| `Ctrl+P` / `Ctrl+E` | Export Studio (EPUB: Print) |
| `S` | Toggle Notes & Scratchpad drawer |
| `I` | Insert grid solution page below current page |
| `Ctrl+Shift+X` | Toggle **Region Screenshot** mode |
| `1` – `4` | Study: fine pen / coral / highlighter / blue pen |
| `E` | Eraser (Study & Edit) |
| `T` / `M` / `P` | Edit: Text / Math / Pen tool |
| `V` | Switch to **Select** tool |
| `Alt+Drag` | Pin a cropped **Formula Peek** floating card |
| `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` | Undo / Redo |
| `Ctrl+D` | Duplicate selected element (or bookmark if none) |
| `Delete` / `Backspace` | Delete selected element |
| `Arrow Keys` / `Shift+Arrow Keys` | Nudge selected element (`2px` / `10px`); turn EPUB pages (RTL-aware) |
| `Escape` | Close overlay, cancel tool, or deselect |

---

## Prerequisites

- [Bun](https://bun.sh/) (v1.2+) or Node.js (v20+)
- [Rust & Cargo](https://rustup.rs/) (for Tauri v2 Desktop / Android builds)
- Platform Tauri v2 dependencies (WebView2 on Windows, Xcode CLT on macOS, `libwebkit2gtk-4.1-dev` + `libappindicator3-dev` + `librsvg2-dev` + `patchelf` on Linux)

---

## Clone, Run & Verify

```bash
git clone https://github.com/Trietx500000/PDF-Reader.git
cd PDF-Reader
bun install
```

### Web / PWA Preview (Rapid Development)
```bash
bun run dev
```
You can also install the production web build (`bun run build && bun run preview`) directly onto Android/iOS/Desktop browsers via **"Add to Home Screen"** / **"Install Folio"** with offline asset and font caching.

### Tauri v2 Desktop App (with optional native PDFium backend)
```bash
bun scripts/fetch-pdfium.ts            # win-x64 / linux-x64 / macOS / --platform android-arm64
bun run tauri dev -- --features pdfium
```
When built with `--features pdfium`, Folio uses a single-threaded native PDFium worker (`chromium/8179`, SHA-256 pinned) with zero-`ImageBitmap` raw RGBA IPC, selectable text spans, bookmarks, and Lane-2 background search indexing—cutting 1,400-page PDF Private Commit from `667 MB` (original PDF.js) / `494 MB` (tuned PDF.js) down to **`305 MB`** (−54%) — with `pdfium.dll` loaded only inside the isolated sandbox worker (`folio.exe` host stays at ~8 MB). Native AVX2 / ARM64 NEON SIMD handles optical filters, OCR preprocessing, and security-scan stream skipping, and committed ink strokes are baked onto cached canvases. Without `--features pdfium` (e.g., Web/PWA or macOS default builds), Folio falls back cleanly to lazy-loaded PDF.js. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for license details.

### Production Build (Frontend + Desktop Bundle)
```bash
bun run build
bun run tauri build -- --features pdfium
```

### Local Checks & Audits
```bash
bun test
bun run typecheck
bun run audit:paths
cargo test --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml --test rust_challenger
```

The live OS-sandbox test (`live_os_sandbox_worker_renders_pdf_over_brokered_pipe`) needs a `folio` binary built with PDFium first, and cannot run inside another sandbox (it spawns a restricted child process):
```bash
cargo build --manifest-path src-tauri/Cargo.toml --features pdfium --bin folio
cargo test --manifest-path src-tauri/Cargo.toml --lib --features pdfium
```
On Windows, run these from a Visual Studio Developer prompt (`vcvars64.bat`) so the MSVC `link.exe` is used.

### Performance Benchmarks
```bash
bun scripts/bench/folio-bench.ts
cargo test --manifest-path src-tauri/Cargo.toml --test perf_bench --release --features pdfium -- --ignored --nocapture
```
The first covers Web search, EPUB loading, ZIP building, and the PDF security scan; the second covers SQLite workspace writes / lookups, FTS5 search, and native EPUB parsing.

---

## Mobile Builds (Android APK)

### Zero-Android-Studio GitHub Actions Build (Recommended)
Workflow: `.github/workflows/android-apk.yml`
1. Triggers automatically on version tags (`v*`) or manually via **Actions -> Build Android APK -> Run workflow**.
2. Provisions JDK 17, Android SDK/NDK (`platform-tools` + NDK 27), and `aarch64-linux-android` Rust toolchain cleanly without needing Android Studio locally.
3. Builds a release-signed APK automatically when `ANDROID_KEY_BASE64`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` secrets are configured (falling back to debug APK otherwise), uploads `folio-android-universal-apk`, and attaches `Folio-<tag>-android.apk` directly to GitHub Releases on `v*` tags.

### Local Android Companion Build (Optional)
Requires Android SDK + NDK and `rustup target add aarch64-linux-android armv7-linux-androideabi`:
```bash
bun run tauri android init
bun run tauri android dev
bun run tauri android build -- --apk
```

### F-Droid Reproducible Source Build (`VITE_FDROID=1`)
Folio includes Fastlane store metadata (`fastlane/metadata/android/en-US/`) and a dedicated privacy/FOSS config (`src-tauri/tauri.fdroid.conf.json`) that builds 100% from source using `npm` + `pdfjs-dist` (no prebuilt native blobs) and strips external Google Fonts connections on startup. See [docs/FDROID.md](docs/FDROID.md) for the complete `fdroiddata` recipe and submission steps.

---

## Automated CI & Releases (GitHub Actions)

- **CI (`.github/workflows/ci.yml`):** Runs `audit:paths`, `bun test`, `bun run build` (`tsc --noEmit && vite build`), and `cargo test` across Ubuntu (`ubuntu-22.04`), Windows (`windows-latest`), and macOS (`macos-latest`) on every push and PR to `main`.
- **Desktop Release Installers (`.github/workflows/release.yml`):** Builds Windows (`.msi`, `-setup.exe`), macOS Universal Apple Silicon + Intel (`.dmg`, `.app.tar.gz`), and Linux (`.deb`, `.rpm`, `.AppImage`), and publishes them to GitHub Releases on `v*` tags (supporting optional Apple/Tauri signing secrets when present):
  ```bash
  git tag -a v2.3.1 -m "Folio v2.3.1"
  git push origin v2.3.1
  ```
  Or run **Release Desktop Installers -> Run workflow** manually to build and upload installer workflow artifacts.

---

## Release Notes

### v2.3.1

**Fixed & Improved**
- **Android PDF & EPUB Opening Architecture:** Added Rust `ingest_picked_uri` (`content://` and local path zero-WebView-RAM streaming), MIME-based Android SAF picker options with unfiltered fallback, required `tauri-plugin-fs` capability scopes (`stat`, `open`, `read`, `seek`, `read-file`, `write-file`), `libc++_shared.so` bundling check in `android-apk.yml`, and automatic PDFium → PDF.js fallback at both import and page render time.
- **Mobile & Tablet Responsive Layouts:** Updated root containers and modals for `100dvh`, notch/gesture safe areas (`--safe-top`, `--safe-bottom`), pinch-to-zoom, horizontal EPUB swipe pagination, responsive Sketchpad drawer sizing, and clean phone/tablet toolbar controls.
- **Android CI Guardrails:** Added an `android-check` job in `.github/workflows/ci.yml` validating `build:fdroid` and `aarch64-linux-android` cross-compilation (`default` and `--features pdfium`).

### v2.3.0

**Added & Hardened**
- **Open-Source Licensing & F-Droid Readiness:** Added root [LICENSE](LICENSE) (`MIT`), SPDX license declarations in `package.json` and `src-tauri/Cargo.toml`, pinned Android `minSdkVersion = 24` and `versionCode = 2003000` in `src-tauri/tauri.conf.json`, added complete Fastlane metadata (`fastlane/metadata/android/en-US/`), and documented the `fdroiddata` build recipe in [docs/FDROID.md](docs/FDROID.md).
- **Privacy Build Mode (`VITE_FDROID=1` & `tauri.fdroid.conf.json`):** Added `fdroidPrivacyPlugin()` in `vite.config.ts` and `src-tauri/tauri.fdroid.conf.json` so F-Droid builds make zero startup requests to `fonts.googleapis.com` / `fonts.gstatic.com` while keeping Google Fonts enabled on standard Desktop, Web, and GitHub Release builds; compile-time `#[cfg(...)]`-gated desktop ONNX Runtime archive URLs out of Android binaries.

### v2.2.1

**Fixed & Hardened**
- **Dynamic Tauri platform resources (`build.rs`):** `src-tauri/build.rs` now reads `bundle.resources` directly from `tauri.<os>.conf.json` so non-`pdfium` builds/tests on macOS, Linux, and Windows never drift or fail on missing placeholder files.
- **Test isolation & randomized CI:** `idbAdapter.openDb()` now invalidates its cached promise when `globalThis.indexedDB` changes; `bun test --randomize` is enabled locally (`bun run test:ci`) and in CI to catch OS-dependent test-order leaks.
- **Pre-push & release guardrails:** Added `bun run verify:ci` (manifest version sync, `.gitignore` resource coverage, path audit, randomized tests, Vite build, and `cargo check --tests`), `.githooks/pre-push`, and a draft-until-all-platforms-pass gate in `release.yml` + `android-apk.yml`.

### v2.2.0

**Performance** (measured with the benchmark scripts above, before → after)
- Web search, warm global query (`p50`): `2.523 ms` → `0.009 ms`; single-document query: `0.138 ms` → `0.004 ms`.
- Desktop FTS5 search (`100x`): `254.98 ms` → `40.00 ms`.
- SQLite workspace: `200` writes `1,967.52 ms` → `14.12 ms`; `100` single-document lookups `177.74 ms` → `0.32 ms` (cached WAL connections with `prepare_cached`, new `load_library_doc_sql`).
- EPUB `loadPackage` (`p50`): `21.226 ms` → `1.039 ms` (reads only the ZIP central directory, then entries on demand).
- ZIP build (16 MB): `48.985 ms` → `20.749 ms` (slice-by-8 CRC-32). PDF security scan (4.2 MB): `22.754 ms` → `14.930 ms`, yielding every 2 MiB so the UI stays responsive.
- Smaller initial load: `ReaderWorkspace` chunk `261.55 kB` → `170.01 kB`, `index.css` `78.38 kB` → `49.55 kB` (KaTeX CSS/JS and secondary modals load on demand). Ink strokes append to a cached `Path2D` instead of redrawing.

**Cross-platform consistency**
- Single-document search on desktop now uses SQLite FTS5, matching global search; Web uses an equivalent in-memory index.
- One `isTauriRuntime()` check in `platform.ts`; the file picker streams large files to OPFS / disk on every platform; OPFS storage handles both PDF and EPUB.
- macOS: native window decorations, `libpdfium.dylib` support in `fetch-pdfium.ts`, and `tauri.macos.conf.json`. Fullscreen capabilities added for all desktop OSes.
- Linux `aarch64`: the PDFium sandbox worker now gets the same `seccomp-bpf` syscall filter as `x86_64` (extended on both with `io_uring`, link/symlink, truncate, and chown/chmod variants).
- Native EPUB XML/CDATA parsing aligned with the Web parser; fixed scroll-sync bounce in `PdfViewport` and pointer-selection differences in `EpubViewport`.
- Multi-file PDF import on desktop is processed in parallel.

**Refactoring (no user-facing behaviour change)**
- `useFolioStore` split into slices (`types`, `saveScheduler`, `librarySlice`, `sidecarSlice`, `uiSlice`, `securitySlice`); `storage.ts` split into `storage/` (`idbAdapter`, `assetStore`, `sidecarDelta`); `pdfExporter.ts` split into `export/`; `ReadingDesk` split into `components/desk/`.
- Rust: `pdf_security.rs` split into `pdf_security/` (`mod`, `pdf_tokens`, `epub_scan`); shared OCR helpers moved to `ocr_common.rs`.
- Sandbox: Safe View recycling is now tracked per document, and queued jobs for evicted documents are dropped.

**Tests**
- New `tests/crossPlatformParity.test.ts`, `tests/adversarialRegression.test.ts`, and Rust `src-tauri/tests/rust_challenger.rs`; `bun test` 140 pass, `cargo test --lib --features pdfium` 61 pass.

### v2.1.0

**Changed (UI/UX overhaul)**
- De-boxed nested card-in-card borders across the Desk, Reader, toolbars, Settings, OCR Model Manager, Export Studio, Page Organizer, and modals; raised desktop UI text to a `13–15px` baseline.
- New shared `ModalShell` (native `<dialog>`, focus management, `Esc`, reduced motion) used by Shortcuts, Search, Command Palette, Appearance Studio, and other modals; new `?` **Keyboard Shortcuts** sheet driven by `src/lib/shortcuts.ts`.
- All 10 themes recalibrated to WCAG 2.2 AA text contrast with a new `onAccent` token; `controlRadius` / `pillRadius` keep tabs, pills, and toolbars subtly chamfered (`3px`) in *Strict Architectural* mode; cooler *Smart Dark* paper filter.
- Study / Edit floating toolbars are centered over the PDF canvas pane; **Auto-hide bottom toolbars now defaults to off**.
- Contents sidebar is an overlay drawer below `1024px`; opening a side drawer on `<= 1440px` collapses the opposite one. Default scratchpad split is `60%`.
- Selection popover replaces the *Look Up* stub with **Copy**, **Note**, and **Find**.
- Adaptive cross-theme ink (`inkRole`), theme-aware thumbnails, and stroke-size scaling.
- Custom caption buttons are hidden on macOS; `user-scalable=no` removed from the viewport meta; *Atkinson Hyperlegible* added as an accessible reading font.
- Edit-mode page-sheet overlays split into `src/components/pageSheet/` (`EditableTextBox`, `EditableImageBox`, `EditableWhiteoutBox`, `EditableStampItem`, `MathNodeOverlay`).

**Security & Reliability**
- Safe View now propagates `safeMode` to native `pdf_native_doc_info`; the in-process PDFium fallback refuses to parse (not just render) high-risk PDFs and remembers blocked documents until they are closed.
- Windows sandbox records the reason when the AppContainer worker falls back to the Low-IL Restricted Token worker, shown in the sandbox mitigations list.
- Large PDFs that exceed the pre-parse scan budget now surface a `Partial Pre-Parse Scan` warning (risk level `caution`) instead of silently reporting `safe`.
- Temporary canvases used by EPUB covers, MixTeX / text OCR preprocessing, and region screenshots are always released (`width = height = 0`) even on errors.

### v2.0.0

**Added**
- **Native PDFium engine (`--features pdfium`)** on Windows, Linux, and Android `arm64-v8a`: single-threaded 4-lane priority worker, zero-`ImageBitmap` raw RGBA IPC, SIMD (AVX2 / ARM64 NEON) optical filters and OCR preprocessing, native text spans, outline, and Lane-2 FTS5 indexing. 1,400-page Private Commit: `667 MB` → `305 MB`.
- **Out-of-process OS-sandboxed PDFium worker** (Low Integrity + Restricted Token + Job Object + ACG on Windows; seccomp-bpf on Linux) with brokered pipe-only PDF reads and crash containment.
- **Pre-parse quarantine gate + Safe View**, plus a live **Sandbox: OS-Isolated** status in the security banner.
- Deeper scanner rules: hex-string URI inspection, dangerous URI schemes, SMB/NTLM bypass forms, embedded executable magic bytes, decompression / nesting / filter-chain bombs, 3D / Rendition rich media, extra polyglot headers.

**Changed**
- Scanner is context-scoped (`/URI`, `/F`, `/UF`, `/DOS`, `/Unix`, `/Mac`, `/EmbeddedFile` only), cutting false positives on prose, LaTeX, Word MathML, and NotebookLM PDFs.
- Linked PDFs now reject symlinks and same-size tampering at open time.
- Release profile uses `opt-level = 2` with fat LTO. macOS and Web/PWA keep the lazy PDF.js fallback.

### v1.9.1

**Changed**
- **120fps Ink rendering:** `InkCanvas` now uses a proportional fixed SVG coordinate space (`1000 × coordH`), a `WeakMap` path cache so zoom/resize never recomputes unchanged `perfect-freehand` strokes, `rAF` + DOM ref draft strokes (zero React re-renders while writing), cached `getBoundingClientRect()` per drag, and bounding-box + squared-distance eraser hit testing.
- **Scroll path & sidecar saves:** `ReaderWorkspace` splits `buildPageEntries` / `overlaysByPageId` dependencies and reuses unchanged page bucket objects; `PdfViewport` commits `currentPage` immediately on page changes while deferring fine `scrollPageOffset` updates until idle / tab hide / unload; `saveSidecar` uses a header-only `save_sidecar_delta_sql` fast path when no annotation arrays changed.
- **Page sheet & motion:** `PdfPageSheet` receives memoized `opticalStyle` from `PdfViewport` (removing full `preferences` subscriptions), adds `contain: layout paint style` on the inner page sheet, defers new PDF.js paints briefly during high-velocity scroll flings (`> 2200 px/s`), and schedules text extraction via `requestIdleCallback`. `mathRender` adds 256-entry LRU caches for KaTeX HTML. `ReadingRuler` tracks via `rAF` + `translate3d` (`ResizeObserver`-backed), and `FloatingBottomTray` uses `transition-[transform,opacity]`.

### v1.9.0

**Added**
- **Deep PDF security scan:** New Rust `pdf_security.rs` streams each opened PDF for JavaScript, auto-launch / URI / submit actions, embedded files, encryption anomalies, and malformed structure, with an in-reader `PdfSecurityBanner`. The scan runs asynchronously so opening stays instant.
- **High-zoom tile rendering:** Above `1.75x`, a low-resolution base canvas (~1 MP) plus a viewport-clipped high-resolution tile (`<= 2048px`, `<= 4 MP`) replaces a full-page raster.
- **Engine helpers:** `pruneInactiveDocuments` (LRU), `cleanupDocument`, `renderPageTileToCanvas`, `computeFullRenderOverscan`, `shouldUseTiledRender`, `computeVisibleTileRect`.

**Changed**
- **Zoom:** Wheel / pinch zoom shows a GPU `transform: scale()` preview and commits layout after ~110 ms idle, anchored under the cursor on both axes.
- **RAM:** Canvas cap `36 MP -> 8.5 MP`, DPR cap `2`, PDF.js image cap `36 MP -> 16 MP`, smaller meta / thumbnail / text caches, one foreground render at a time with a reused scratch canvas, opaque `{ alpha: false }` contexts, WebP thumbnails, `MAX_HISTORY` `80 -> 40`, sidebar and organizer thumbnails `80 -> 36`, text spans per page `15,000 -> 5,000`.
- **Overscan:** Neighbor pages are no longer rendered at full resolution when zoomed past `1.5x`.
- **UI layers:** Removed `backdrop-filter` blur from OCR, screenshot, peek, and drag-drop overlays, and skipped the CSS `filter` wrapper when the paper look is `Original`.

**Fixed**
- **Closed tabs leaked memory:** `closeTab` now drops that document's undo history, sidecar, and security report and destroys its parsed PDF.
- **Render cancel stall:** Replacing a render no longer waits for the cancelled task to settle.
- **macOS / iOS build:** `RunEvent::Opened` borrows `urls` to avoid a partial-move compile error.

### v1.8.0

**Added**
- **Region screenshot & snipping:** New `pdfScreenshot.ts` renders any page region at 2x / 3x through the shared page compositor (`renderEntryToCanvas`), with optional annotation layers and paper look. A preview modal offers copy, save (PNG / JPG), pin as Formula Peek, paste onto the page, and hand-off to Scan Math / Scan Text. Triggered by `Ctrl+Shift+X`, the top-bar **Snip** button, the mobile camera button, or the right-click menu.
- **Context-aware right-click quick actions:** `CanvasContextMenu` now covers Read, Study, and Edit modes with separate menus for selected text, pasted images, math / text / highlight elements, and empty pages (including *Scan This Page Text*, quick-add text / math / sticky note, bookmark, rotate 90°, insert scratchpad page, and export this page).

**Fixed**
- **Right-click menu would not close:** Outside-click dismissal now uses a capture-phase listener (plus `Escape`, window blur, and resize), so it closes even when other UI stops event propagation.
- **PDF.js memory:** Page render helpers now always call `page.cleanup()`.

### v1.7.0

**Added**
- **Book & scanned-PDF text OCR:** New `ocr_text.rs` pipeline (contrast stretching, text-box detection, line recognition with CTC decoding) runs PP-OCR ONNX models through the shared ONNX Runtime. OCR text and boxes are stored in a new `doc_ocr_pages` table, shown as a selectable text layer on image-only pages, and indexed for search.
- **Scan Text tools:** Top-bar **Scan Text** opens a batch modal (current page, page range, or all image-only pages) with progress and stop; the Edit-mode **Scan Text** tool copies text from a dragged region.
- **Browsable OCR Model Manager:** Search, category tabs, installed-only filter, language/size badges, per-category active model (English Lite is the default book model), and a catalog of English, Latin, Chinese + English, Korean, Cyrillic, Arabic, Greek, and Hindi models.
- **Custom folder downloads:** Download, resume, repair, and delete models directly in a custom model folder (delete only removes the model's own files).

**Fixed**
- **Resumable model downloads:** Cancelling now keeps the `.part` file, and downloads resume with HTTP Range requests; partial files count toward progress.
- **MixTeX encoder shape error:** Input size changed to 448×448 (a multiple of the Swin window alignment) to fix the `Reshape` failure.
- **Clippy cleanups** across the Rust backend.

### v1.6.1

**Improved**
- **Smaller Android APK:** The APK workflow now always builds the optimized release variant (size-optimized Rust with fat LTO, `opt-level = "s"`, `panic = "abort"`, stripped symbols, plus Android code/resource shrinking) instead of falling back to a debug build. Without release keystore secrets it signs with a throwaway CI key (sideload only). Desktop release builds also benefit from the new `[profile.release]`.

**Fixed**
- **macOS/iOS build:** Fixed a partial-move compile error in the `RunEvent::Opened` handler.

### v1.6.0

**Added**
- **MixTeX Formula-to-LaTeX OCR:** `ocr_engine.rs` runs the MixTeX encoder/decoder ONNX models (500×400 input, greedy decoding up to 296 tokens, byte-level BPE tokenizer) through `ort` with `load-dynamic`, so no native ONNX Runtime is linked at build time. Falls back to an optional local HTTP endpoint proxied through Rust. Explicit setup errors point to the OCR Model Manager rather than failing silently.
- **OCR Model Manager:** Download/verify/delete model files, pick a local model folder, install ONNX Runtime v1.20.1 (or locate your own `.dll`/`.so`/`.dylib`), test the endpoint, and set the token limit.
- **Scan Math tool & Formula Peek extraction:** Drag a box over a formula in Edit mode to insert an editable math note (LaTeX is also copied); Formula Peek cards gain **LaTeX**, **Copy**, and **Insert Note** actions.
- **Large-document scaling:** Virtualized continuous scroll, sidebar and Page Organizer for 1,000–10,000+ page PDFs; streaming ingest and byte-range reads up to `2,000 MiB`; incremental FTS5 indexing.
- **Storage architecture v2:** SQLite `workspace.db`, atomic sidecar writes, per-page annotation deltas, content-addressed assets, zero-copy PDF linking, OPFS on web, workspace `.zip` backup/restore, storage stats and duplicate pruning.

**Fixed**
- **Zoom page jump:** Zooming or resizing no longer lands on a random page; the page and reading-line position are preserved as an anchor across layout changes.
- **Instant crash on very large PDFs:** Off-screen pages are no longer all mounted and rendered at once.

### v1.5.0

**Added**
- **Hover-to-Reveal Bottom Toolbars (`FloatingBottomTray`):** Desktop **Study** and **Edit** floating toolbars now auto-hide and slide up smoothly when hovering near the bottom `84px` edge strip (configurable via **Auto-hide bottom toolbars** in Settings).
- **Strict Tauri CSP & PDF Security Hardening:**
  - Enforced Content Security Policy (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`) in `tauri.conf.json` and removed inline script/eval triggers (`index.html`, `main.tsx`, `lib.rs`).
  - Disabled PDF.js `isEvalSupported` and `enableXfa` and capped decoded XObject image size (`maxImageSize = 36 MP`), file import size (`250 MB`), `%PDF-` signature validation, LRU caches, text spans (`15,000`/page), and FTS page indexing (`500` pages).
  - Replaced arbitrary `read_pdf_file_bytes(path)` IPC with one-time opaque launch handles (`read_launch_pdf_bytes`), blocked Windows UNC/network paths (`\\server\share`, `file://host/...`), and switched single-instance tokens to 256-bit `getrandom` CSPRNG secrets with constant-time comparison.
  - Upgraded document fingerprinting to full-file 256-bit `SHA-256` to prevent 64 KB prefix collisions, with automatic byte-verified migration of legacy `<= v1.4.0` sidecars on reopen.

**Fixed**
- **Bottom Toolbar Alignment:** Unified **Study**, **Edit**, and the desktop zoom pill onto the same `calc(16px + var(--safe-bottom))` vertical baseline on desktop while preserving `64px` mobile clearance above `MobileBottomBar`.
- **AES-256 Key Derivation:** Fixed an off-by-one round termination check in ISO 32000-2 Algorithm 2.B (`pdfEncrypt`) that could intermittently mismatch stream keys.

### v1.4.0

**Added**
- **Export Studio (`ExportOptionsModal`):** Multi-tab export configuration supporting:
  - **Security & Encryption (`pdfEncrypt`):** Password-protect PDFs with **AES-256** (R=6 `AESV3`), **AES-128** (R=4 `AESV2`), or **RC4-128** (R=3), optional Document Open & Permissions (Owner) passwords, and granular permission flags (High/Low/No Print, Copy, Modify, Annotate, Fill Forms, Document Assembly).
  - **Page Range & Layout:** Export All, Current Page, Custom Range (`1-3, 5, 8-10`), Annotated Pages, Study Sheets, or PDF-only pages; normalize page size (`Original`, `A4`, `US Letter`) and orientation (`Keep`, `Portrait`, `Landscape`).
  - **Layers & Paper Look:** Toggle any of the 8 annotation layers individually (plus *All On*, *Clean Copy*, *Study Only* presets) and bake *Original*, *Warm Cream*, *Grayscale*, or *Active Theme* looks.
  - **Marks, Quality & Metadata:** Watermarks (diagonal, top-right, bottom-center), 6-slot headers & footers with `{title}`, `{date}`, `{page}`, `{total}` tokens, page numbering, `High` / `Standard` / `Compact` quality presets, and *Edit* / *Keep* / *Strip* metadata modes.
  - **Additional Formats:** Export annotated pages as high-resolution `.png` or `.zip` bundles (`zipBuilder`), or portable `.folio-notes.json` annotation backups.
- **Page Organizer → Export Studio handoff:** Send selected pages straight into Export Studio via **Options…** with the range pre-filled.

**Improved**
- **Close & Reopen Scroll Restoration:** Sub-page `scrollPageOffset` is tracked and immediately flushed via `flushPendingSaves()` on window close (`CloseRequested` / `folio://flush-before-close`), `visibilitychange`, `pagehide`, and `beforeunload` so PDFs reopen at your exact reading position.
- **Production Bundle Chunking:** Configured `vite.config.ts` manual vendor chunks (`vendor-pdfjs`, `vendor-pdf-lib`, `vendor-fontkit`, `vendor-katex`, `vendor-react`, `vendor-ui`) and lazy-loaded `ExportOptionsModal` cleanly.

### v1.3.0

**Added**
- Open PDFs directly from Windows File Explorer / *Open with* / default-app association; PDF `fileAssociations` registered in `tauri.conf.json`.
- Single-instance forwarding: opening another PDF while Folio runs focuses the existing window and opens the file there.
- Free-form Reading Desk: drag-to-reorder covers, drag onto collection tabs, *Move Earlier / Move Later*.
- PDF filename / title search surfaced as **Document** hits above passage hits.
- Inline "Unable to load page" recovery for missing or corrupt PDFs.

**Improved**
- Much faster File Explorer open: parallel bootstrap, non-blocking fonts, lazy-loaded `pdf-lib`, deferred thumbnail + FTS indexing, and a stale Service Worker cleanup inside the desktop shell so rebuilt bundles always take effect.
- Sharper HiDPI zoom (double-buffered canvas up to 8192px per side) and clearly visible warm 10px scrollbars.

**Fixed**
- Low-contrast Font/Size dropdown text on every theme (custom theme-matched menus + per-theme `color-scheme`).
- Unhandled promise rejections when a PDF binary is missing.

---

## Project Structure

```text
├── .github/workflows/
│   ├── android-apk.yml   # Zero-Android-Studio universal APK build & Release upload workflow
│   ├── ci.yml            # Cross-platform audit, bun test, Vite build & cargo test
│   └── release.yml       # Cross-platform desktop installer & GitHub Release workflow
├── public/
│   ├── favicon.svg
│   └── icons/            # PWA & Apple touch icons
├── scripts/
│   ├── bench/            # folio-bench.ts: reproducible Web/TS performance benchmarks
│   ├── fetch-pdfium.ts   # Pinned PDFium binary downloader (Windows / Linux / macOS / Android)
│   ├── audit-paths.ts    # Hardcoded local-path portability guard
│   └── generate-icons.ts # App icon & PWA PNG generator
├── src/
│   ├── components/       # ReadingDesk, ReaderWorkspace, TopBar, WindowControls, PdfViewport, EpubViewport,
│   │                     # PdfPageSheet, InkCanvas, NoteOverlay, FormulaPeekCard, StudyToolbar, EditToolbar,
│   │                     # FloatingBottomTray, TextMiniToolbar, TextStyleControls, MobileBottomBar,
│   │                     # ScratchpadDrawer, TocSidebar, ModalShell, ShortcutsModal, PageOrganizerModal,
│   │                     # ExportOptionsModal, etc.
│   │   ├── desk/         # Reading Desk header, collection tabs, document shelf & context menus
│   │   └── pageSheet/    # Editable text / image / whiteout / stamp boxes & KaTeX math node overlays
│   ├── hooks/            # useKeyboardShortcuts (global shortcuts & canvas nudging)
│   ├── lib/              # pdfEngine, pdfNativeEngine, epubEngine, pdfExporter, pdfScreenshot, pdfEncrypt,
│   │                     # zipBuilder, searchEngine, storage, fileBridge, fingerprint, textFonts, themes,
│   │                     # shortcuts, mathRender, platform, samplePdfs
│   │   ├── export/       # Export Studio internals (pdfBuilder, canvasRenderer, helpers, types)
│   │   └── storage/      # IndexedDB adapter, asset store & sidecar delta writes
│   ├── store/            # Zustand store composed from slices (library, sidecar, ui, security, save scheduler)
│   ├── styles/           # Tailwind v4, KaTeX, tactile stationery CSS tokens & paper templates
│   └── types/            # TypeScript schema for sidecars, fonts & preferences
├── docs/                 # Packaging & F-Droid submission guide (FDROID.md)
├── fastlane/             # F-Droid / Fastlane Android store metadata, icon, screenshots & changelogs
├── src-tauri/
│   ├── src/              # Tauri v2 backend (lib.rs, pdf_native.rs, pdf_sandbox.rs, epub_native.rs,
│   │                     # pdf_store.rs, search_index.rs, simd_pixels.rs, workspace_db.rs,
│   │                     # ocr_models.rs, ocr_engine.rs, ocr_text.rs, ocr_common.rs,
│   │                     # pdf_security/ [mod, pdf_tokens, epub_scan])
│   ├── tests/            # Rust integration tests (rust_challenger.rs) & perf_bench.rs benchmarks
│   ├── Cargo.toml        # Rust crate config (rusqlite bundled, tauri plugins)
│   ├── tauri.conf.json   # Tauri v2 cross-platform app & bundle config
│   ├── tauri.fdroid.conf.json # F-Droid source-only npm + strict offline CSP override
│   └── tauri.macos.conf.json # macOS overrides (native window decorations)
├── tests/                # Unit test suites (bun test: security, encryption, exporter, toolbar, shortcuts, themes, store, search, storage, fonts, math XSS, cross-platform parity, adversarial regressions)
├── LICENSE               # MIT open-source license
├── index.html            # PWA metadata & Google Fonts stylesheet
└── vite.config.ts        # Vite + Tailwind v4 + Workbox PWA configuration
```
