# stelframe

> [!WARNING]
> This is experimental and very early — do not rely on it. It may change entirely or be removed without notice.

A web framework for [Stelc](https://github.com/stelnetxcis-create/stelc) (`v4`, Stelc `0.0.29`). Write pages, servers, and islands in one language; each page ships only the runtime it uses, from **0 B of JS and WASM** up to a full-stack app with state-preserving hot reload.

- **No user-written JS or TS.** Apps are Stelc only. The framework ships its own dependency-free JS in `js/` (and embeds the core bundles in `web.runtime`): a tiny Tier 1 tap runtime, single-request Tier 2 boot+core bundles with lazy motion/net/host chunks, and optional Canvas 2D, WebGL2, Web Audio, and Worker adapters.
- **Zero-import WASM.** Islands are freestanding `wasm32-unknown-unknown` modules exporting `bw_call` with no host imports, no `wasm-bindgen`, and no Node, npm, or Vite in the build.
- **Server HTML stays put.** Islands hydrate in place: the browser streams and compiles the WASM (`WebAssembly.compileStreaming`), runs `init`, builds the view, and adopts the server's DOM nodes by position and tag with **zero `<!--b:N-->` comment markers**. (Hydration is not resumability.)

## What works today

| Feature | How |
| --- | --- |
| Static sites | `web.build.Site`: hashed assets, Tier 0/1/2 script tags (defaults to `stelc-boot-prod.min.js`), sitemap, `robots.txt`, `_headers`, `build-manifest.json` |
| Embedded JS runtime | `web.runtime` embeds the 7 core minified bundles with content-hashed lazy imports (no manual `js/` copying); `web.build.Site` falls back to it automatically and `web.http.serve_runtime_prefix` serves it with `ETag`/304, `HEAD`, immutable caching, and `br`/`gzip` |
| Direct-to-bytes SSR + HTTP | `web.page_bytes` / `web.page` (`SsrSink`), `web.http` (gzip SSR, precompressed `.br`/`.gz` static serving, SSE, CSRF, RPC, auth, and sync helpers) |
| Zero-marker hydration | `View.mount` renders with the island's own `draw`; the client adopts server DOM nodes in place |
| Automatic tiers | Tier 0: **0 B JS, 0 B WASM**. Tier 1 (tabs, copy, toggle, theme): `stelc-tap.min.js`, **0 B WASM**. Tier 2: `stelc-boot-prod.min.js` (or `stelc-boot.min.js` for HMR/trace) + lazy `motion`/`net`/`host` chunks + WASM |
| Fast reconciler & views | 56 B flat-arena `Tree`, boxed live state (`std.hot`), `BWOP` v4 single-decode UTF-16 string arena, prefix/suffix scan, `O(M log M)` LIS, automatic template cloning, opt-in `View.memo`, zero-`Attrs` `View.tag`/`cls`/`cls_text`/`void_tag`, and semantic HTML helpers (`table`, `select`/`option`, `details`, `dl`, `figure`, `h4`–`h6`, `kbd`, `time`, etc.) |
| VDOM-free escape hatch | `pkg/web/slots` (`web.slots`): `Template.Builder`, `Template`, `List`, `Branch`, and `web.slots.dispatch` (zero dependency on `View`/`Reconciler`), paired with `stelc-boot-slots-pure.min.js` |
| Motion, net, and browser hooks | Dirty-spring motion (`View.spring`, `View.follow`, `View.show`, `View.presence`, `Num`), `Cmds.fetch`, `App.listen` + `Subs` (`response`, `responses`, `events`, `route`, `after`, `every`, `shortcut`, `visible`, `online`), opt-in `Remote`/`Query`/`Keyed`/`TestApp`, and lazy `stelc-host.min.js` hooks (observers, dialogs/popovers, scroll, measure, storage, clipboard, pointer capture, broadcasts, `requestAnimationFrame`) |
| Sockets, files, frames, and `Intl` | Bidirectional WebSockets (`Subs.socket` / `web.http.ws_upgrade`), local file reading and `multipart/form-data` (`Cmds.read_files` / `Multipart`), safe `Cmds.download`, opaque-origin sandboxed iframes (`View.sandbox_frame` / `Cmds.set_sandbox_html`), and batched browser `Intl` formatting (`Cmds.format_intl` / `Subs.intl`) — all via lazy `stelc-host.min.js` |
| Typed RPC | `Endpoint`, `Mutation`, and `RpcError` (`pkg/web/rpc.stelc`, in `namespace web`) over JSON or `web.Wire`, paired with `web.http.handle_json` / `handle_wire` |
| Auth & sessions | `web.auth` (`caps: []`: opaque sessions, PATs/API tokens, Argon2id PHC hashing, OAuth 2.0 PKCE S256, guards), `web.auth.sql` (portable SQLite/PostgreSQL persistence of SHA-256 token hashes), and `__Host-` session cookies + CSRF checks in `web.http` |
| Sync | `sync` (pure push/pull/poke `Room`, `Overlay`, `ServerCore`), `web.sync` (`Cmds`/`Subs`/`Wire` bridge), and `sync.sql` (portable multi-room `sql.Db` store with atomic `sql.Tx` push/pull, bounded event tail, and deduplication) |
| Dev server + HMR | `pkg/web/dev` + `js/stelc-dev.js`: state-preserving WASM, CSS, and server hot reload |
| Graphics, audio, and edge | `Canvas2d`, `GpuBuffer`, `AudioBuffer` (`Cmds.{canvas2d,gpu,audio}`), and `web.worker` v1/v2 (`BWW2` step-based Cloudflare Worker contract: D1, R2 streaming & multipart, scheduled cron, Pipelines, WebCrypto RS256/JWKS JWT and HMAC-SHA256 verification) |

## Measured sizes

Measured Dec 31, 2026 (`bun scripts/sizes.mjs`, Stelc `0.0.29`, `--opt z --lto full`, direct compiler output without `wasm-opt`):

### JS runtime

| File | Loaded when | Raw | Gzip (-9) | Brotli (-11) |
| --- | --- | ---: | ---: | ---: |
| `stelc-tap.min.js` | Tier 1 (declarative actions, 0 WASM) | 2,155 B | 1,080 B | **928 B** |
| `stelc-boot-slots-pure.min.js` | Tier 2, pure `web.slots` (no VDOM or lazy chunks) | 18,468 B | 7,273 B | **6,531 B** |
| `stelc-boot-prod.min.js` | Tier 2 default (boot + core; no HMR, trap names, or trace) | 32,367 B | 11,786 B | **10,552 B** |
| `stelc-boot.min.js` | Tier 2 dev/HMR (boot + core + HMR swap + `bw:trace`) | 34,665 B | 12,747 B | **11,391 B** |
| `stelc-motion.min.js` | Lazy, when an island uses motion | 2,283 B | 1,019 B | **912 B** |
| `stelc-net.min.js` | Lazy, when an island uses fetch/SSE/routes/timers | 6,809 B | 2,712 B | **2,412 B** |
| `stelc-host.min.js` | Lazy, when an island uses browser hooks/observers | 33,389 B | 11,769 B | **10,589 B** |
| `stelc-canvas2d.min.js` | Optional Canvas 2D | 5,564 B | 1,989 B | **1,786 B** |
| `stelc-gpu.min.js` | Optional WebGL2 | 9,221 B | 3,018 B | **2,716 B** |
| `stelc-audio.min.js` | Optional Web Audio | 11,966 B | 4,342 B | **3,966 B** |
| `stelc-worklet.min.js` | Optional `AudioWorklet` | 4,685 B | 1,492 B | **1,327 B** |
| `stelc-worker.min.js` | Cloudflare Worker (never sent to browsers) | 47,587 B | 14,806 B | **13,230 B** |

### WASM islands

| Module | Raw | Gzip (-9) | Brotli (-11) |
| --- | ---: | ---: | ---: |
| `slots-counter.wasm` (`web.slots.dispatch`) | 17,975 B | 8,954 B | **8,204 B** |
| `counter.wasm` (`web.host.dispatch_bare`) | 61,028 B | 27,788 B | **24,396 B** |
| `todo-mini.wasm` (`web.host.dispatch_bare`, keyed list + forms) | 75,256 B | 33,325 B | **29,153 B** |
| `crud.wasm` (`web.host.dispatch`, routes, auth, forms, 1k rows) | 195,080 B | 82,957 B | **70,971 B** |
| `todo.release.wasm` (full-stack To-Do showcase) | 292,846 B | 120,015 B | **100,893 B** |

Combined `slots-counter.wasm` + `stelc-boot-slots-pure.min.js` is **36,443 B** raw, **16,227 B** gzip (-9), and **14,735 B** (14.39 KiB) Brotli (-11). Pass `--wasm-opt` to `bun scripts/sizes.mjs` to also measure `wasm-opt -Oz` when Binaryen is installed.

`web.host.dispatch_bare` is for single-`App` production islands that do not need HMR snapshot/restore, springs, or `net`/SSE/timer/route/shortcut effects. It supports `init`, `App.on_mount`, DOM events, `Cmds.send`, `Cmds.focus`, and `Cmds.skip_draw`; other `Cmds.*` calls are ignored, so use `web.host.dispatch` for those. For tiny standalone islands or large flat keyed lists, use `pkg/web/slots` (`web.slots.dispatch`).

`examples/landing` shows all three tiers on one site:

| Route | Tier | JS | WASM |
| --- | --- | --- | --- |
| `/privacy`, `/404.html` | 0 | **0 B** (no `<script>` tag) | **0 B** |
| `/` | 1 | `stelc-tap` (928 B br) | **0 B** |
| `/demo` | 2 | `stelc-tap` + `stelc-boot-prod` | 2 lazy islands (`counter`, `todo-mini`) |

## Layout

- `pkg/web/` (`caps: []`, no `unsafe`, native and `wasm32`) — `App`, `View`, `elements` (`View.tag`/`cls` + semantic HTML), `Cmds`, `Subs`, `browser` hooks, `rpc` (`Endpoint`, `Mutation`, `RpcError`), `Wire`, `Store`, `Tree`, `Reconciler`, `View.memo`, `SsrSink`, `OpBuffer` (`BWOP` v4), `host` (`dispatch` / `dispatch_all` / `dispatch_bare`), `safe`, `canvas2d`, `gpu`, `audio`, `worker` (v1 + `BWW2` v2)
- `pkg/web/slots/` (`caps: []`, no `unsafe`) — standalone VDOM-free `Template.Builder`, `Template`, `List`, `Branch`, `web.slots.dispatch`
- `pkg/web/runtime/` (`caps: []`, zero deps) — embedded minified JS runtime bundles (`assets.stelc`, generated by `bun scripts/build-js.mjs`) and content-hashed URL helpers
- `pkg/web/auth/` (`caps: []`) and `pkg/web/auth/sql/` — sessions, API tokens, Argon2id, OAuth 2.0 PKCE, guards, and portable `sql.Db` persistence
- `pkg/sync/` (`caps: []`), `pkg/sync/sql/`, and `pkg/web/sync/` (`caps: []`) — transport-neutral push/pull/poke sync core, portable multi-room `sql.Db` store, and `stelframe` adapter
- `pkg/web/http/` — HTTP server helpers (SSR bytes/gzip, precompressed `.br`/`.gz` static files, `serve_runtime` / `serve_runtime_prefix`, SSE, CSRF, `__Host-` session cookies, RPC, sync)
- `pkg/web/dev/` — dev supervisor with WASM, CSS, and server hot reload
- `pkg/web/build/` — static site builder (`Site`, defaulting to `stelc-boot-prod.min.js`) and `rewrite_css_urls`
- `js/` — dependency-free runtime, minified bundles, `test-v4.mjs`, `test-worker.mjs`, `test.mjs`, and `serve.mjs` (legacy v1 `stelc-dom.js` remains on disk alongside `examples/stelc-lang`)
- `examples/`
  - `slots-counter/` (package `slots_counter`), `counter/`, `todo/` (package `todo_mini`), `crud/` — standalone islands and SPA examples
  - `landing/` — multi-page static site using Tiers 0, 1, and 2
  - `fullstack-todo/` — full-stack To-Do showcase (`todo`, `todo.ui`, `todo.wasm`, `todo.server`, `todo.dev`) with SQLite, SSE, springs, and HMR
  - `stelc-lang/` — legacy v1 site snapshot (35K LOC), intentionally excluded from `workspace.stelc` pending archival or removal; the live site lives in `stelnetxcis-create/stelc/site/`

More: [landing-page migration guide](docs/migrating-a-landing-page.md) and the historical [original design note](docs/research.md).

## Use it from another repository

Add `pkg/web` (and any companion package) as a Git dependency. You don't need to vendor this repository or add a `workspace.stelc` (a `.Path` dependency only reaches members of your own workspace). In your package's folder, run this with a full commit SHA from `dev`:

```sh
stelc pkg add github:stelnetxcis-create/stelframe@<sha> --path pkg/web
```

This writes `package.lock` and adds the dependency to `package.stelc`. An island that exports `bw_call` also declares it in `ffi`:

```stelc
Package {
    name: "app"
    caps: []
    ffi: Ffi { symbols: ["bw_call"] }
    deps: [
        Dep { name: "web", source: .Git { url: "https://github.com/stelnetxcis-create/stelframe.git", rev: "<sha>", path: "pkg/web" } }
    ]
}
```

- **Build:** use the Stelc version this commit pins in `workspace.stelc` (`0.0.29`), and the same `stelc build ... --target wasm32-unknown-unknown` flags as [below](#build--test). `examples/counter` and `examples/slots-counter` are small packages to start from.
- **Update:** to move to another commit, change `rev` and run `stelc pkg lock`. To follow `dev` instead, run `stelc pkg add https://github.com/stelnetxcis-create/stelframe.git --branch dev --path pkg/web`; `package.lock` still pins one commit until you run `stelc pkg update web`.
- **Companion packages:** add the same `.Git` source with its `path` and `name`, e.g. `--path pkg/web/slots --name web.slots`, `--path pkg/web/runtime --name web.runtime`, `--path pkg/web/build --name web.build`, `--path pkg/web/http --name web.http`, `--path pkg/web/auth --name web.auth`, `--path pkg/web/auth/sql --name web.auth.sql`, `--path pkg/sync --name sync`, `--path pkg/sync/sql --name sync.sql`, or `--path pkg/web/sync --name web.sync`.
- **JS runtime (no manual copying):** `web.runtime` embeds `stelc-tap`, `stelc-boot-prod`, `stelc-boot`, `stelc-boot-slots-pure`, `stelc-motion`, `stelc-net`, and `stelc-host`. `web.build.Site` falls back to them automatically when `js/` is absent (defaulting to `stelc-boot-prod.min.js`), and live servers can call `web.http.serve_runtime_prefix(req, "/assets/")` alongside `web.runtime.boot_url()` / `tap_url()` / `slots_boot_url()`. Browser islands depending only on `web` pay zero bytes. Optional adapters (`stelc-{canvas2d,gpu,audio,worklet,worker}.min.js`) are copied from `js/` at the same commit when used.

## Build & test

```sh
stelc check --all-errors
stelc lint
stelc test --engine native

# WASM islands
mkdir -p target
stelc build slots_counter.bw_call -o target/slots-counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build counter.bw_call -o target/counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build todo_mini.bw_call -o target/todo-mini.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build crud.bw_call -o target/crud.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build todo.wasm.bw_call -o target/todo.release.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full

# Example landing site -> target/landing-dist/
stelc build landing.main -o target/landing-build
./target/landing-build

# Rebuild minified JS (+ pkg/web/runtime/assets.stelc), run headless JS + WASM checks, size report, and preview
bun scripts/build-js.mjs
bun js/test-v4.mjs && bun js/test-worker.mjs && bun js/test.mjs
bun scripts/sizes.mjs --wasm-opt
bun js/serve.mjs target/landing-dist 4173
```

### Windows x64

Requires LLVM 16+ (`clang.exe`, `lld-link.exe`, and `wasm-ld.exe`), MSVC C++ Build Tools with the Windows SDK, and [Bun](https://bun.sh) for the JS test suites and `js/serve.mjs` (pass `-SkipJs` to skip the JS step). `scripts/build-windows.ps1` works in Windows PowerShell 5.1 and PowerShell 7, downloads and SHA-256-verifies the official Stelc `0.0.29` Windows x64 archive (unless `-StelcBin` or `STELC_BIN` is set), and keeps `STELC_CACHE_DIR` and `--db` outside the checkout:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-windows.ps1
```

Pass `-LlvmBin <dir>` if LLVM is not in `C:\Program Files\LLVM\bin` or on `PATH`, or `-StelcZip <path>` to reuse a pre-downloaded `stelc-0.0.29-windows-x86_64.zip` (still SHA-256-verified).
