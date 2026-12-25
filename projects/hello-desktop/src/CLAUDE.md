# hello-desktop — Project Notes

## Framework / Runtime
React 19 + Vite 7 web frontend; Tauri 2 + Rust native shell.

## Conventions
Keep shared UI browser-compatible. Isolate native API calls behind adapters.

## Test Framework
No unit-test framework configured. `npm run build` is the web build gate.
