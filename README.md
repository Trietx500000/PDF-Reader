# Folio — Warm Tactile Academic PDF Reader, Study & Homework Studio

Folio is a fast, cross-platform (Desktop + Mobile + Web Preview) PDF reader, university lecture study workspace, homework editor, and comfortable book reader designed around calm, low-glare stationery aesthetics.

## Highlights

- **Non-Destructive Sidecar Architecture:** Original PDFs are never modified while studying or annotating. Every highlight, vector ink stroke, typed answer, KaTeX math block, stamp, whiteout, pasted diagram, formula peek, and inserted solution sheet is stored in normalized page space (`0.0–1.0`) inside `.notes.json` sidecars keyed by document fingerprint (`SHA-256` of first 64 KB + size).
- **10 Curated Optical Themes & 5 Mix-and-Match Layers:** Warm Washi, Penguin Classic, Moleskine Ivory, Swiss Grid, Kyoto Moss, Nordic Fjord, Obsidian Espresso, Tokyo Midnight (OLED), Kindle E-Ink, and Cyanotype — paired independently with Paper Looks (*Original*, *Warm Tint*, *Smart Dark*, *Clean up messy scans*, *Grayscale*), 5 scratchpad templates, 4 curated pen sets, 3 typography pairings, and 3 corner geometries.
- **Three Focused Modes (`Read | Study | Edit`):**
  - **Read:** Auto-retracting top bar, Single / Continuous / Double-Page Book Spread, adjustable margins, Reading Ruler, and Just-in-Time 4-action highlight popover.
  - **Study:** Pull-out Engineering Scratchpad (side-by-side on desktop, 60/40 pull-up sheet on mobile), `perfect-freehand` vector ink, multiply highlighter, inline Markdown + KaTeX notes, Reference Formula Peek cards (`Alt+Drag`), and `+ Page` inserted solution sheets.
  - **Edit:** Click-anywhere homework typewriter with printed-line baseline snapping, classic blue homework ink, contextual mini-toolbar, live `fx` KaTeX math nodes, stamps (`✓`, `✗`, circle, box, date), color-sampling whiteout, clipboard image pasting, Page Organizer, and 1-click flattened **Export PDF** via `pdf-lib`.
- **Cross-Lecture Search & Command Palette:** Search across all documents (`Ctrl+Shift+F` or `/`), backed by SQLite FTS5 in Tauri Desktop/Mobile and an instant IndexedDB indexer in web preview.

## Prerequisites

- [Bun](https://bun.sh/) (v1.2+) or Node.js (v20+)
- [Rust & Cargo](https://rustup.rs/) (for Tauri v2 Desktop/Mobile builds)
- Platform Tauri v2 prerequisites (WebView2 on Windows, Xcode CLT on macOS, webkit2gtk on Linux)

## Clone & Run

```bash
git clone https://github.com/Trietx500000/PDF-Reader.git
cd PDF-Reader
bun install
```

### Web Preview (Rapid Development)
```bash
bun run dev
```

### Tauri v2 Desktop App
```bash
bun run tauri dev
```

### Production Build (Desktop)
```bash
bun run build
bun run tauri build
```

### Android Companion Build (Tauri v2 Mobile)
Requires Android Studio / Android SDK + NDK and `rustup target add aarch64-linux-android armv7-linux-androideabi`.
```bash
bun run tauri android init
bun run tauri android dev
bun run tauri android build -- --apk
```

### Automated Cross-Platform Releases (GitHub Actions)
- **CI (`.github/workflows/ci.yml`):** Automatically runs `audit:paths`, `typecheck`, `vite build`, and `cargo check` across Ubuntu, Windows, and macOS on every push and PR to `main`.
- **Release Installers (`.github/workflows/release.yml`):** Automatically builds Windows (`.msi`, `-setup.exe`), macOS Apple Silicon & Intel (`.dmg`, `.app`), and Linux (`.deb`, `.rpm`, `.AppImage`) installers.
  - Trigger a full GitHub Release with attached installers:
    ```bash
    git tag v1.0.0
    git push origin v1.0.0
    ```
  - Or run **Release Desktop Installers → Run workflow** manually in the GitHub Actions tab to download installers as workflow artifacts.

### Portability Audit
```bash
bun run audit:paths
```

## Project Structure

```text
├── src/
│   ├── components/       # ReadingDesk, TopBar, PdfViewport, PdfPageSheet, ScratchpadDrawer, etc.
│   ├── hooks/            # Global keyboard shortcuts
│   ├── lib/              # pdfEngine, pdfExporter, samplePdfs, searchEngine, storage, themes, mathRender
│   ├── store/            # Zustand workspace + undo/redo history + preferences
│   ├── styles/           # Tailwind v4 + KaTeX + tactile stationery CSS tokens & paper templates
│   └── types/            # Strict TypeScript schema for sidecars & preferences
├── src-tauri/
│   ├── src/              # Tauri v2 backend, SQLite FTS5 search index, pdfpage:// protocol hook
│   └── tauri.conf.json   # Cross-platform app manifest
└── scripts/              # Icon generator & path-portability audit
```
