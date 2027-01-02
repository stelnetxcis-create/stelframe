# stelframe

Web framework for Stelc (`v4`, Stelc `0.0.28`). The active workspace (`workspace.stelc`) contains `pkg/sync`, `pkg/sync/sql`, `pkg/web`, `pkg/web/slots`, `pkg/web/ui`, `pkg/web/runtime`, `pkg/web/sync`, `pkg/web/auth`, `pkg/web/auth/sql`, `pkg/web/http`, `pkg/web/dev`, `pkg/web/build`, the five small examples (`examples/counter`, `examples/slots-counter` as package `slots_counter`, `examples/todo` as package `todo_mini`, `examples/crud`, `examples/landing`), and the full-stack To-Do showcase (`examples/fullstack-todo`: `todo`, `todo.ui`, `todo.wasm`, `todo.server`, `todo.dev`). The legacy `examples/stelc-lang` snapshot remains on disk outside `workspace.stelc` (the live site lives in `stelnetxcis-create/stelc/site/`). `docs/research.md` is the original historical design note, not a description of the code.

## Invariants

- **Pure core:** `pkg/web`, `pkg/web/slots`, `pkg/web/ui`, `pkg/web/runtime`, `pkg/web/auth`, `pkg/web/sync`, and `pkg/sync` are `caps: []`, zero `unsafe`, zero FFI, and compile to both native and freestanding `wasm32-unknown-unknown`. Keep `InstanceTable`, `Store`, `Tree`, `Reconciler`, `MemoStore`, `Mutation`, and `slots.Host` free of bare `fn` pointers so they stay `std.Storable` for `std.hot`. Do not put `Storable` bounds on `M` in `View.*`, `Cmds.*`, `Subs.*`, or `App.*` (only on `Mounts.mount` / `web.host.dispatch` / `web.host.dispatch_bare`).
- **Small core & opt-in modules:** `App<S, M, P>`, `View<M>` (plus zero-`Attrs` `View.tag`/`cls`/`cls_text`/`void_tag` and semantic HTML helpers in `pkg/web/elements.stelc`), `Cmds<M>`, `Subs<M>`, `Request`/`RequestId`, opt-in `Remote`/`Query`/`Keyed`/`TestApp`, typed RPC (`Endpoint`, `Mutation`, `RpcError` in `pkg/web/rpc.stelc`, `namespace web`; server handlers in `pkg/web/http/rpc.stelc`), `@derive(web.Wire)`, `Store`, `View.memo`, and `web.host.dispatch` / `web.host.dispatch_all` / `web.host.dispatch_bare` (`bw_call`). Opt-in VDOM-free `web.slots` (`Template.Builder`, `Template`, `List`, `web.slots.dispatch`) has zero dependency on `View`/`Reconciler`. Opt-in `Canvas2d`, `GpuBuffer`, `AudioBuffer`, browser hooks (`pkg/web/browser*.stelc`), and `web.worker` v1/v2 (`BWW2` step-based edge worker contract in `pkg/web/worker_v2*.stelc`) live in `pkg/web/` and add zero bytes when unused. Server/data packages: `web.auth` + `web.auth.sql` (sessions, API tokens, Argon2id, PKCE; `__Host-` cookies in `web.http`), `sync` + `sync.sql` (portable multi-room `sql.Db` store) + `web.sync`. Option structs use `*Options` (not `*Opts`).
- **Honest claims:** islands hydrate, they do not resume: the client downloads the WASM, runs `init`, builds the view, and adopts server DOM nodes in place by position/tag with zero `<!--b:N-->` comment markers. "0 user JS" means no user-written JS/TS; the framework ships its own dependency-free JS in `js/`.
- **JS runtime:** `js/stelc-tap.min.js` is Tier 1 (declarative tabs/copy/toggle/doc-attr, 0 WASM). Tier 2 ships single-request boot+core bundles (`WebAssembly.compileStreaming`, dense handle array, root-delegated events): `js/stelc-boot-prod.min.js` (default in `web.build.Site` and `web.runtime.boot_url`; strips HMR swap, `TRAP_NAMES`, and `emitTrace`), `js/stelc-boot.min.js` (dev/HMR/trace), and `js/stelc-boot-slots-pure.min.js` (pure `web.slots` boot, no VDOM/lazy chunks). The full and prod boot bundles lazy-load `js/stelc-motion.min.js`, `js/stelc-net.min.js`, and `js/stelc-host.min.js` (preloaded in parallel when `data-bw-feat` is present). Rebuild minified bundles and regenerate `pkg/web/runtime/assets.stelc` (never edit by hand) with `bun scripts/build-js.mjs` (pass `--all` to also rebuild `worker`/`canvas2d`/`gpu`/`audio`/`worklet`). `js/stelc-dev.js` is dev-only HMR. `bw:trace` events are gated behind `window.__bwTrace = true`.
- **One wire format:** `BWOP` v4 binary opcode stream (24-byte header, `FLAG_UTF16_OFFSETS` single-decode UTF-8 string arena, `FLAG_NON_ASCII`, `FLAG_HAS_BIN`, `FLAG_POST_MOUNT`, trailing `bins` arena, opcodes `1..48`) in `pkg/web/op.stelc` and `pkg/web/internal/protocol.stelc`, consumed by `js/stelc-core.js` (zero-import WASM, zero Node/npm/Vite required for apps). Keep `pkg/web/op.stelc`, `pkg/web/internal/protocol.stelc`, and `js/stelc-core.js` (plus `pkg/web/browser*.stelc` and `js/stelc-host.js` for `OP_CMD_HOST`) in sync.
- **Pre-alpha:** no backwards-compatibility shims; keep every `.stelc` file concise and `<= 800` lines (enforced by CI).
- **Branches:** `dev` is the default branch (no `main`).

## Commands

```sh
stelc check --all-errors
stelc lint
stelc test --engine native

mkdir -p target
stelc build slots_counter.bw_call -o target/slots-counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build counter.bw_call -o target/counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build todo_mini.bw_call -o target/todo-mini.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build crud.bw_call -o target/crud.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build todo.wasm.bw_call -o target/todo.release.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
stelc build landing.main -o target/landing-build && ./target/landing-build

bun scripts/build-js.mjs
bun js/test-v4.mjs && bun js/test-worker.mjs && bun js/test.mjs
bun scripts/sizes.mjs --wasm-opt

# Full-stack To-Do dev supervisor (with HMR)
stelc build todo.wasm.bw_call -o target/todo.wasm --emit cdylib --target wasm32-unknown-unknown --dev
stelc build todo.dev.main -o target/todo-dev --dev
```
