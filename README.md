# Pi Session Viewer

[English](README.md) | [简体中文](README.zh-CN.md)

A local, read-only desktop inspector for [Pi](https://github.com/earendil-works/pi) sessions. It visualizes conversation timelines, tool-call causality, and the System/Developer instructions and Provider tool declarations observed at `before_provider_request`.

![Pi Session Viewer Screenshot](https://raw.githubusercontent.com/hfrancisla/pi-session-viewer/main/assets/gallery-preview.webp)

## Install

Requires Node.js 26 or newer and Pi 1.7.0. The Pi peer is intentionally pinned because the Vanilla prompt baseline follows Pi's current internal prompt-builder layout.

```bash
pi install npm:@hfrancisla/pi-session-viewer
```

Restart Pi or run `/reload`. The extension then records the request observations needed by the Viewer on subsequent turns.

## Usage

```text
/session-viewer       # Start viewer (alias for on)
/session-viewer on    # Start viewer and show its address above the editor
/session-viewer hide  # Hide the address without stopping the viewer
/session-viewer show  # Show the address again
/session-viewer off   # Stop viewer; request observation continues
```

Starting the Viewer opens the local dashboard when possible and keeps its tokenized URL above Pi's editor as a fallback. After `/new`, `/resume`, or `/fork`, run `/session-viewer on` again.

The Viewer reads current-format Pi sessions from local storage and can import a current-format `.jsonl` file in the browser. Historical session formats are not migrated. The UI targets desktop browsers at 1024px and wider.

## Key Features

- **Timeline & Causality**: User turns, Thinking blocks, tool calls/results, and visual causality rails.
- **Request State & Native Fallback**: Shows observed request-time System Prompt and Tool Definitions; when request evidence for a field is unavailable, it can show Pi's persisted state as an explicitly labeled Native fallback.
- **Historical Diff**: Compares consecutive Prompt or Tool Definition states without crossing the Request Observation / Native Fallback evidence boundary. Prompts can also use Pi-generated Vanilla references.
- **Multi-Project Catalog**: Groups sessions by project working directory with path disambiguation.
- **Local JSONL Import**: Opens current-format Pi session files directly in the browser.

## Security & Data Boundary

- **Local and read-only**: Listens only on `127.0.0.1` with a per-instance bearer token. The Web UI cannot mutate sessions or execute commands. There is no cloud sync, telemetry, or remote access.
- **Minimal supplemental data**: For reliably associated completed Assistant requests, the extension stores only the System/Developer instruction fragments, tool declarations, and tool registration provenance needed by the Viewer. Failed or aborted requests are not persisted as completed observations.
- **Evidence boundary**: A request observation means the payload visible at the Viewer's `before_provider_request` hook position. Later extensions may still modify that payload. Pi's persisted System Message/tool declarations are shown only as Native fallback and are never presented as observed Provider request facts.
- **No payload archive**: Request headers, credentials, ordinary conversation messages, and complete Provider payloads are not stored. Offline imports stay local. Pi owns the JSONL session files; Viewer caches are memory-only.

`npm run check:sessions` compares native replay with Pi projection and reports parser/unknown-state diagnostics without modifying session files.

## License

The project source is MIT-licensed. Published bundles also contain third-party components; their license texts are included in `THIRD_PARTY_LICENSES.md` and the generated `dist/web/licenses.md`.
