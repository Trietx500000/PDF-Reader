# F-Droid Packaging & Submission Guide (`app.folio.reader`)

Folio includes built-in support for reproducible, 100% source-built F-Droid (`fdroiddata`) packaging with zero proprietary SDKs, zero precompiled binary blobs, and zero external font network requests on startup.

---

## How the F-Droid Flavor Works

1. **100% Built From Source (No Prebuilt Binaries):**
   - Standard GitHub Release APKs optionally bundle prebuilt `libpdfium.so` (`--features pdfium`).
   - For F-Droid, omitting `--features pdfium` compiles the entire Rust + TypeScript codebase from source and uses Folio's open-source `pdfjs-dist` (`Apache-2.0`) engine with bundled standard fonts.
   - Desktop-only ONNX Runtime download URLs in `src-tauri/src/ocr_engine.rs` are excluded at compile time on Android via `#[cfg(...)]`.
2. **Zero External Font Connections (`--mode fdroid` / `VITE_FDROID=1`):**
   - Passing `--config src-tauri/tauri.fdroid.conf.json` sets `beforeBuildCommand` to `npm run build:fdroid` (`tsc --noEmit && vite build --mode fdroid`, portable across Linux, macOS, and Windows).
   - `fdroidPrivacyPlugin()` in `vite.config.ts` strips all `fonts.googleapis.com` and `fonts.gstatic.com` tags (including `<noscript>`) from `dist/index.html` and disables Workbox font runtime caching in `dist/sw.js`, while `src-tauri/tauri.fdroid.conf.json` removes Google Fonts origins from the WebView Content Security Policy.
3. **Fastlane Metadata Included in Repo:**
   - Title, 78-character short description, full description, app icon, phone screenshots, and per-`versionCode` changelogs live under `fastlane/metadata/android/en-US/` and are picked up automatically by F-Droid (so `Summary` and `Description` can be omitted from the YAML recipe).

---

## Step-by-Step Submission Workflow

### 1. Commit, Tag, and Copy Full Commit SHA
Ensure the repository at `https://github.com/Trietx500000/PDF-Reader` is **public**, then tag the release and grab the 40-character commit hash:

```bash
git tag -a v2.3.1 -m "Folio v2.3.1"
git push origin main --tags
git rev-parse v2.3.1^{commit}
```

### 2. Fork `fdroiddata` & Add `metadata/app.folio.reader.yml`
1. Fork `https://gitlab.com/fdroid/fdroiddata` on GitLab and clone your fork.
2. Create branch `app.folio.reader`:
   ```bash
   git checkout -b app.folio.reader
   ```
3. Create `metadata/app.folio.reader.yml` and paste the recipe below (replacing `<40_CHAR_COMMIT_SHA_OF_v2.3.1>` with the output of `git rev-parse v2.3.1^{commit}`):

```yaml
Categories:
  - Reading
  - Writing
  - Office
License: MIT
AuthorName: Folio Contributors
SourceCode: https://github.com/Trietx500000/PDF-Reader
IssueTracker: https://github.com/Trietx500000/PDF-Reader/issues
Changelog: https://github.com/Trietx500000/PDF-Reader/releases

AutoName: Folio

RepoType: git
Repo: https://github.com/Trietx500000/PDF-Reader.git

Builds:
  - versionName: 2.3.1
    versionCode: 2003001
    commit: <40_CHAR_COMMIT_SHA_OF_v2.3.1>
    output: src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
    srclibs:
      - rustup@1.27.1
    sudo:
      - apt-get update
      - apt-get install -y build-essential ca-certificates clang curl libclang-dev openjdk-17-jdk-headless pkg-config
      - curl -fsSLO https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.gz
      - echo "9d942932535988091034dc94cc5f42b6dc8784d6366df3a36c4c9ccb3996f0c2  node-v22.14.0-linux-x64.tar.gz" | sha256sum -c -
      - tar -xzf node-v22.14.0-linux-x64.tar.gz -C /usr/local --strip-components=1
      - rm -f node-v22.14.0-linux-x64.tar.gz
    ndk: 27.2.12479018
    prebuild:
      - $$rustup$$/rustup-init.sh -y --default-toolchain stable --target aarch64-linux-android
      - source "$HOME/.cargo/env"
      - npm install --no-audit --no-fund
      - npx --no-install tauri android init --ci --skip-targets-install
      - sed -i '0,/getByName("release") {/s//getByName("release") {\n            isMinifyEnabled = true\n            isShrinkResources = true/' src-tauri/gen/android/app/build.gradle.kts
      - rm -f src-tauri/gen/android/gradle/wrapper/gradle-wrapper.jar
      - printf '#!/bin/sh\nexec gradlew-fdroid "$@"\n' > src-tauri/gen/android/gradlew
      - chmod +x src-tauri/gen/android/gradlew
      - cargo fetch --manifest-path src-tauri/Cargo.toml --target aarch64-linux-android --locked
    scanignore:
      - node_modules
      - scripts/fetch-pdfium.ts
    build:
      - source "$HOME/.cargo/env"
      - export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
      - export ANDROID_NDK_HOME="$$NDK$$"
      - export NDK_HOME="$$NDK$$"
      - TOOLCHAIN_BIN="$$NDK$$/toolchains/llvm/prebuilt/linux-x86_64/bin"
      - if [ -x "$TOOLCHAIN_BIN/aarch64-linux-android24-clang" ]; then CC_BIN="$TOOLCHAIN_BIN/aarch64-linux-android24-clang"; else CC_BIN="$(find "$TOOLCHAIN_BIN" -maxdepth 1 -name 'aarch64-linux-android*-clang' | sort -V | head -n 1)"; fi
      - export CC_aarch64_linux_android="$CC_BIN"
      - export AR_aarch64_linux_android="$TOOLCHAIN_BIN/llvm-ar"
      - export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$CC_BIN"
      - npx --no-install tauri android build --apk --target aarch64 --config src-tauri/tauri.fdroid.conf.json -- --locked

AutoUpdateMode: Version
UpdateCheckMode: Tags
UpdateCheckData: src-tauri/tauri.conf.json|"versionCode":\s*(\d+)|.|src-tauri/tauri.conf.json|"version":\s*"([^"]+)"
CurrentVersion: 2.3.1
CurrentVersionCode: 2003001
```

### 3. Validate Locally (Optional) & Open Merge Request
If you have `fdroidserver` installed on Linux/WSL:

```bash
fdroid lint app.folio.reader
fdroid rewritemeta app.folio.reader
fdroid checkupdates app.folio.reader
fdroid build -v -l app.folio.reader
```

Then push your `app.folio.reader` branch and open a Merge Request targeting `fdroid/fdroiddata:master`.

---

## Future Release Checklist

Whenever cutting a new release (e.g., `2.4.0` → `versionCode` `2004000`):
1. Update `"version"` in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json`.
2. Update `"bundle.android.versionCode"` in `src-tauri/tauri.conf.json` (`major * 1_000_000 + minor * 1_000 + patch`).
3. Add `fastlane/metadata/android/en-US/changelogs/<versionCode>.txt` (`<= 500` bytes).
4. Run `bun run verify:ci` and push the annotated `v*` Git tag — F-Droid's `UpdateCheckMode: Tags` will pick up the new tag automatically.
