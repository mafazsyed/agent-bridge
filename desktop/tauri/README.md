# AgentBridge Tauri prototype

An optional Rust desktop host for the existing AgentBridge dashboard. Electron remains the default. Both shells use the same renderer, Markdown, model and effort selectors, history reader, permission checks, worker code and provider CLIs. The Tauri build includes Node and the production dependencies. Keep the extracted directory together.

**Preview status** — Keep Electron for everyday use. Ubuntu passed the dashboard controls test on a virtual X11 display. On Windows, the preview completed the UI sequence once but encountered a profile lock during cleanup. A second run timed out waiting for a debate recommendation. WebView2 sometimes took tens of seconds to reopen under memory pressure. The latest cross-platform changes still need a fresh macOS build and a Windows run on an idle host.

The two apps share history by default but have separate preferences. Only one can own Ctrl+Alt+B (Control+Option+B on macOS). Use the tray menu or CLI if the shortcut is already registered. Set `AGENT_BRIDGE_HOME` to use a separate ledger and `AGENT_BRIDGE_VIEWER_PROFILE` to override the viewer preferences directory.

## Build locally

Use the official Node 24 distribution, npm and stable Rust on the target OS. Install the platform build tools first.

| Target | Build and runtime |
| --- | --- |
| Apple silicon | Xcode command line tools, system WKWebView. Local ad hoc signing. |
| Windows x64 | MSVC build tools with Windows SDK, Edge WebView2 Runtime. |
| Linux x64 | C toolchain, pkg-config, GTK 3, WebKitGTK 4.1, Ayatana AppIndicator and librsvg development packages. Use a desktop session with D-Bus. |

From the repository root run

```sh
npm ci
npm --prefix desktop ci
npm --prefix desktop run tauri
```

Use the executable for your platform under `release/tauri/`. Add `--window` to open the full dashboard. For CLI or MCP use, set `AGENT_BRIDGE_DESKTOP_PATH` in the launching process to its absolute path.

- macOS uses `AgentBridge Tauri.app/Contents/MacOS/agentbridge-tauri`
- Windows uses `AgentBridge-Tauri-win32-x64\agentbridge-tauri.exe`
- Linux uses `AgentBridge-Tauri-linux-x64/agentbridge-tauri`

`NODE_LICENSE` overrides the default license path for the bundled Node executable. `AGENT_BRIDGE_BUILD_DIR` overrides the output directory. Use a separate directory when rebuilding a running app. These are local preview builds without distribution signing or installers.

## Host differences

- On Linux, the tray menu includes a centered Quick view because AppIndicator does not supply tray coordinates. Normal launches and the shortcut open the full dashboard. Pinning is disabled on Wayland. Shortcut support, tray visibility and notifications depend on the desktop session.
- On Windows, the sidecar runs without a console. Test profiles get separate WebView2 data directories. Notifications depend on Windows notification settings and app registration.
- Repeat launches use a per-profile named pipe on Windows and a Unix socket on macOS and Linux. The second process hands off the launch target before initializing a second UI. Hidden windows are destroyed after three seconds and recreated on demand.

## Verify and compare

Use a signed-in desktop session. Run the following builds separately from the normal app. The smoke build drives the native WebView against isolated SQLite history and local protocol fixtures. The benchmark adds the same probe to a disposable Electron copy and a separate Tauri build. Never distribute either test bundle.

```sh
npm --prefix desktop test
npm --prefix desktop run package
npm --prefix desktop run tauri -- --smoke
npm --prefix desktop run tauri -- --probe
```

Example for Linux x64

```sh
node desktop/tauri/smoke.mjs release/tauri/AgentBridge-Test-linux-x64
node desktop/tauri/benchmark.mjs release/AgentBridge-linux-x64 release/tauri/AgentBridge-Benchmark-linux-x64 results.json 5
node desktop/tauri/benchmark.mjs release/AgentBridge-linux-x64 release/tauri/AgentBridge-Benchmark-linux-x64 idle.json 1 --idle
```

For Windows substitute `win32-x64` for `linux-x64`. For macOS pass the app directories `"release/tauri/AgentBridge Test.app"`, `"release/AgentBridge-darwin-arm64/AgentBridge.app"` and `"release/tauri/AgentBridge Benchmark.app"` respectively. Windows uses rustc for the memory sampler and the fake Codex executable. On Linux, a virtual X server with a D-Bus session supports automated runs. A virtual display can change rendering costs. Preserve the Chromium sandbox.

The harness alternates launch order, creates fresh profiles and uses one synthetic history. It waits two animation frames after the list appears and again after an eight-row table and composer render. It samples an open chat, the tray after window retirement and restoration through a second process. The optional idle run overlaps the two apps and is only for the minute-in-tray reading.

Each phase uses the median of five snapshots about 550 ms apart. CPU estimates cover surviving processes over this short interval. Warm filesystem caches affect launch times. Compare engines within one host and measurement method.

| OS | Memory counters |
| --- | --- |
| macOS | Physical footprint for the app and responsible processes including launchd-hosted WebKit services. The benchmark helper uses a macOS-specific symbol. |
| Windows | Private working set for the process tree including WebView2 and Node. Total working set is recorded separately. |
| Linux | Summed RSS and anonymous RSS for the process tree. Shared pages may be counted multiple times. Anonymous RSS excludes file-backed mappings. Per-process PSS is retained where available, since sandboxed processes can restrict access. |

## Source layout

- `src/main.rs` owns the native windows, tray, shortcut, notifications and dialogs.
- `sidecar.mjs` handles requests, validation, polling and repeat launches.
- `webview.mjs` exposes the same viewer interface as the Electron preload.
- `../backend.mjs` supplies the shared history and action helpers.
- `package.mjs` stages the renderer, builds the Rust host and packages the app.
