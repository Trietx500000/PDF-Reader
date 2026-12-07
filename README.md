# Folio — Warm Tactile Academic PDF Reader, Study & Homework Studio

Folio (**v1.2.2**) is a cross-platform (Windows, macOS, Linux, Android APK, and offline-installable PWA) PDF reader, lecture study workspace, homework editor, and comfortable book reader designed around calm, low-glare stationery aesthetics.

---

## Highlights

- **Non-Destructive Sidecar Architecture:** Original PDFs are never altered while studying or annotating. Highlights, vector ink strokes, text boxes, KaTeX math blocks, stamps, whiteouts, pasted diagrams, Formula Peek cards, and inserted solution sheets are saved in normalized page space (`0.0–1.0`) inside `.notes.json` sidecars keyed by document fingerprint (`SHA-256` of the first 64 KB + byte size).
- **10 Curated Optical Themes & 5 Mix-and-Match Layers:** Warm Washi, Penguin Classic, Moleskine Ivory, Swiss Grid, Kyoto Moss, Nordic Fjord, Obsidian Espresso, Tokyo Midnight, Kindle E-Ink, and Cyanotype — paired independently with 5 **Paper Looks** (*Original*, *Warm Paper*, *Smart Dark*, *Clean up messy scans*, *Grayscale*), 5 scratchpad templates (`dot`, `grid`, `ruled`, `cornell`, `blank`), 4 pen sets, 3 typography pairings, and 3 corner geometries.
- **Three Focused Modes (`Read | Study | Edit`):**
  - **Read:** Auto-retracting top bar, `Single` / `Continuous` / `Spread` layouts with scroll-synced active page tracking, adjustable margins, Reading Ruler, Bookmarks & TOC thumbnail sidebar, Zen mode (`Z`), and a 4-action text selection popover.
  - **Study:** Pull-out Engineering Scratchpad (docked side-by-side on desktop, responsive sheet on mobile), `perfect-freehand` vector ink, multiply highlighter, atomic single-Undo stroke & element eraser, draggable Markdown + KaTeX `NoteOverlay` cards, collapsible & removable **Formula Peek** cards (`Pin Peek` button or `Alt+Drag`), and `+ Page` inserted solution sheets.
  - **Edit:** Click-anywhere homework typewriter with printed-line baseline snapping, **9 curated fonts** across **Core** (*Sans*, *Literata Serif*, *JetBrains Mono*), **Academic & Form** (*EB Garamond*, *STIX Math*, *Courier Prime*), and **Handwriting** (*Patrick Hand*, *Caveat Script*, *Shantell Sans*), persistent bottom **Font / Size / Ink** bars (`EditToolbar` & `MobileBottomBar`) plus inline contextual mini-toolbar, direct drag-to-move / corner-resize / double-click-to-edit text boxes, live `fx` KaTeX math nodes, stamps (`✓`, `✗`, circle, box, date), color-sampling whiteouts, clipboard/file image pasting, Page Organizer (reorder, rotate, insert sheets, extract subset PDF), and 1-click flattened **Export PDF** via `pdf-lib` (with crisp 2× rasterization for non-WinAnsi Unicode & styled web fonts).
- **Cross-Lecture Search & Command Palette:** Instant **PDF name / filename search** (matches title, raw filename with or without `.pdf`, `_`/`-` separators, diacritics, and collection) shown as **Document** hits above in-page passage hits, plus full-text search across all indexed PDFs and annotations (`Ctrl+Shift+F` or `/`), backed by SQLite FTS5 (`rusqlite` bundled) in Tauri Desktop/Mobile and an IndexedDB indexer in web/PWA mode.
- **Free-Form Reading Desk:** Drag book covers to reorder your shelf (order persists across sessions and is not reset by re-opening a book), drag a cover onto a collection tab to move it, or use **Move Earlier / Move Later** from the cover `...` menu for touch and keyboard.
- **Sharp Zoom & Visible Scrollbars:** PDF pages render through a double-buffered HiDPI canvas (up to 8192px per side, high-quality smoothing) so zooming never flashes blank or pixelates, and warm-toned 10px scrollbars with a stable gutter stay clearly visible beside the desk and pages.
- **Graceful Recovery From Missing/Corrupt PDFs:** If a document's stored binary is missing or unreadable, the page sheet shows an inline "Unable to load page" card with the reason, and the Contents sidebar and Page Organizer simply skip thumbnails — no unhandled errors or blank crashes.
- **Installable PWA & Zero-Android-Studio Mobile Support:** Built-in `vite-plugin-pwa` Warm Washi manifest (`#F5F2EA`, `display: "standalone"`, Workbox offline precaching + Google Fonts runtime caching), mobile safe-area inset layout (`env(safe-area-inset-top/bottom)`), mobile window-control hiding, and automated GitHub Actions `.apk` builds.

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+K` / `Cmd+K` | Open / close Command Palette |
| `Ctrl+Shift+F` | Cross-lecture search |
| `/` | Contextual search (all docs on Desk, active doc in Reader) |
| `Ctrl+,` / `Cmd+,` | Open / close Settings |
| `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` | Undo / Redo (workspace edits) |
| `V` | Switch to **Select** tool (Study / Edit mode) |
| `1` – `4` | Switch Study ink/eraser tool (`Fine`, `Coral`, `Highlighter`, `Eraser`) |
| `J` / `K` | Next / Previous page |
| `S` | Toggle Engineering Scratchpad (switches to Study mode if in Read) |
| `I` | Insert blank solution page below current page |
| `Z` | Toggle Book Zen Mode (Read mode) |
| `Alt+Drag` | Pin a cropped **Formula Peek** floating card |
| `Arrow Keys` / `Shift+Arrow Keys` | Nudge selected canvas element (`2px` / `10px`) |
| `Ctrl+D` / `Cmd+D` | Duplicate selected canvas element |
| `Delete` / `Backspace` | Delete selected canvas element |
| `Escape` | Close popovers/modals, discard empty text draft, clear selection |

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

### Tauri v2 Desktop App
```bash
bun run tauri dev
```

### Production Build (Frontend + Desktop Bundle)
```bash
bun run build
bun run tauri build
```

### Local Checks & Audits
```bash
bun test
bun run typecheck
bun run audit:paths
cargo test --manifest-path src-tauri/Cargo.toml
```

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

---

## Automated CI & Releases (GitHub Actions)

- **CI (`.github/workflows/ci.yml`):** Runs `audit:paths`, `bun test`, `bun run build` (`tsc --noEmit && vite build`), and `cargo test` across Ubuntu (`ubuntu-22.04`), Windows (`windows-latest`), and macOS (`macos-latest`) on every push and PR to `main`.
- **Desktop Release Installers (`.github/workflows/release.yml`):** Builds Windows (`.msi`, `-setup.exe`), macOS Universal Apple Silicon + Intel (`.dmg`, `.app.tar.gz`), and Linux (`.deb`, `.rpm`, `.AppImage`), and publishes them to GitHub Releases on `v*` tags (supporting optional Apple/Tauri signing secrets when present):
  ```bash
  git tag -a v1.2.2 -m "Folio v1.2.2"
  git push origin v1.2.2
  ```
  Or run **Release Desktop Installers -> Run workflow** manually to build and upload installer workflow artifacts.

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
│   ├── audit-paths.ts    # Hardcoded local-path portability guard
│   └── generate-icons.ts # App icon & PWA PNG generator
├── src/
│   ├── components/       # ReadingDesk, ReaderWorkspace, TopBar, WindowControls, PdfViewport,
│   │                     # PdfPageSheet, InkCanvas, NoteOverlay, FormulaPeekCard, EditToolbar,
│   │                     # StudyToolbar, TextMiniToolbar, TextStyleControls, MobileBottomBar,
│   │                     # ScratchpadDrawer, TocSidebar, PageOrganizerModal, SettingsView, etc.
│   ├── hooks/            # useKeyboardShortcuts (global shortcuts & canvas nudging)
│   ├── lib/              # pdfEngine, pdfExporter, searchEngine, storage, fileBridge,
│   │                     # fingerprint, textFonts, themes, mathRender, platform, samplePdfs
│   ├── store/            # Zustand workspace, undo/redo history & preferences store
│   ├── styles/           # Tailwind v4, KaTeX, tactile stationery CSS tokens & paper templates
│   └── types/            # TypeScript schema for sidecars, fonts & preferences
├── src-tauri/
│   ├── src/              # Tauri v2 backend (lib.rs, pdf_native.rs, search_index.rs)
│   ├── Cargo.toml        # Rust crate config (rusqlite bundled, tauri plugins)
│   └── tauri.conf.json   # Tauri v2 cross-platform app & bundle config
├── tests/                # Unit test suites (bun test: store, search, storage, fonts, math XSS)
├── index.html            # PWA metadata & Google Fonts stylesheet
└── vite.config.ts        # Vite + Tailwind v4 + Workbox PWA configuration
```
