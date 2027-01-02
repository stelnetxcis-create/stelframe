# Migrating a Landing Page to `stelframe`

This guide covers moving a static or mostly-static site onto `pkg/web` + `pkg/web/build` (`v4`, Stelc `0.0.28`) with zero Node, npm, or Vite in the build. See `examples/landing/main.stelc` for a complete runnable site covering all three tiers.

## 1. Which tier does each page need?

When you register a page with `Site.add_page`, `web.render_page` records its runtime tier directly during SSR (no HTML substring scanning):

| Tier | Triggered by | Shipped to browser | Typical pages |
| --- | --- | --- | --- |
| **0 (static)** | Plain HTML/SVG, `<details>`, `<dialog>`, `popover`, View Transitions | **0 B framework JS, 0 B WASM** (no `<script>` tag) | `/privacy`, `/404.html`, docs, changelogs |
| **1 (tap)** | `v.tap(.Tab / .Copy / .Toggle / .DocAttr)` | `stelc-tap.<hash>.js` (~0.9 KiB br), **0 B WASM** | Landing pages with OS tabs, copy buttons, theme toggles |
| **2 (island)** | `v.mount(app, src: ..., ...)` | `stelc-boot.<hash>.js` + content-hashed lazy `stelc-motion.<hash>.js` / `stelc-net.<hash>.js` / `stelc-host.<hash>.js` + `.wasm` | Interactive demos, calculators, playgrounds, full SPAs |

If every page in a `Site` is Tier 0, `web.build` emits no framework JS at all. If you pass pre-rendered HTML to `Site.add_html`, you can pass `tier: .Some(.Static | .Tap | .Island)` to record the tier explicitly without scanning attributes.

## 2. Minimal site setup

```stelc
namespace my_site

priv fn run_build() -> () needs { std.sys.Fs, std.sys.Stdio } fails { std.sys.IoError } {
    let site = web.build.Site.new("dist")
    site.clean = true                     // stage in a sibling dir and swap, dropping stale files
    site.origin = "https://example.com"
    site.public_dir = "public"            // copied recursively (fonts, icons, og.png, images)
    site.tap_file = "js/stelc-tap.min.js"
    site.runtime_file = "js/stelc-boot-prod.min.js" // default; use stelc-boot.min.js for HMR/trace
    site.header("/fonts/*", "Cache-Control", "public, max-age=31536000, immutable")

    // BLAKE3 content-hashed -> /assets/styles.<12hex>.css
    let css_url = site.add_asset("styles.css", "styles.css")?
    let canonical = site.canonical("/")

    let head = web.Head {
        title: "My App — fast local tool",
        description: "One short sentence describing the page.",
        canonical,
        viewport: "width=device-width, initial-scale=1, viewport-fit=cover",
        color_scheme: "dark light",
        theme_color: "#0a0a0a",
        styles: [css_url.clone()],
        preload_fonts: ["/fonts/mono-400.woff2"],
        icons: web.Icons {
            ico: "/favicon.ico",
            svg: "/favicon.svg",
            png32: "/favicon-32.png",
            apple: "/apple-touch-icon.png",
        },
        social: web.Social {
            card: .LargeImage,
            site: "@example",
            site_name: "My App",
            creator: "@author",
            image: site.canonical("/og.png"),
            image_width: 1200u32,
            image_height: 630u32,
            image_alt: "My App preview",
        },
        // Optional synchronous pre-paint hold (skips under prefers-reduced-motion, self-releases).
        hold: .Some(web.PaintHold {
            class: "intro",
            once_key: "my-app-intro",
            on_reload: true,
            timeout_ms: 1500u32,
        }),
    }

    site.add_page("/", head) { v =>
        v.main { v =>
            v.h1 { v => v.text("My App") }
        }
    }
    site.add_page("/404.html", web.Head { title: "Not found", styles: [css_url], noindex: true }) { v =>
        v.h1 { v => v.text("404") }
    }
    site.add_raw("llms.txt", "# My App\n")

    let rep = site.build()?
    std.sys.Stdio.write_out(rep.format_table())?
    ()
}
```

### `<head>` ordering and safety

`web.Head` emits `<head>` in deterministic 14-tier Capo.js / Unhead v2 order (CSP → charset → viewport → base → title → preconnect → async script → `@import` style → sync script / `PaintHold` → stylesheets → preload → defer/module script → prefetch → remaining meta, canonical, icons, social, and JSON-LD). `preload_fonts` sits at tier `70` right after stylesheets (tier `60`) and infers `type` from `.woff2`, `.woff`, `.ttf`, or `.otf` (defaulting to `font/woff2`).

URLs in `canonical`, `styles`, `preload_fonts`, `icons`, and `social.image` reject unsafe schemes (such as `javascript:` and `data:`) and ASCII control bytes. `Head.validate()` checks for non-fatal issues (such as `SocialCard.LargeImage` with an empty `image`), and `Site.add_page` forwards them into `Report.warnings`. Extra tags in `Head.more` write `Head.Tag.body` **verbatim** — treat `body` as trusted-only and never pass unescaped user input.

### What `site.build()` emits

- `index.html`, `<route>/index.html`, and `404.html` (pages with `head.noindex = true` or `in_sitemap: false` are omitted from `sitemap.xml`)
- `assets/<name>.<blake3-12>.<ext>` (immutable cache-busted assets, including `stelc-tap`, `stelc-boot`, and rewritten lazy `stelc-motion` / `stelc-net` / `stelc-host` chunks)
- `sitemap.xml` (when `origin` is set) and `robots.txt`
- `_headers` (default security, immutable `/assets/*`, and `/*.wasm` rules merged with `site.header(...)`; CR/LF and invalid field names are rejected before writing)
- `build-manifest.json` and `Report` with honest raw + gzip byte counts split into `runtime_js`, `lazy_js`, `user_js` (from `add_asset*`, `add_raw*`, and `public_dir`), and `wasm`

When `site.clean = true`, `Site.build` refuses empty paths, `.`, `..`, parent traversal, filesystem/drive roots, symlinks, regular files, and paths that equal or contain `public_dir`. It writes into a sibling staging directory and swaps it into `out_dir` via `rename`.

### Building into a subfolder of an existing site

Use `Site.for_subpath(out_dir, base_path)` when outputting into a subfolder of a larger site (for example `public/news` served at `/news`). It disables `emit_robots`, `emit_cf_headers`, and `emit_manifest` so root-only files stay out of the subfolder:

```stelc
let site = web.build.Site.for_subpath("public/news", "/news")
site.origin = "https://example.com"
// Optional: write build-manifest.json outside out_dir so it is not served publicly.
site.emit_manifest = true
site.manifest_path = "target/build-manifest.json"
```

### Reading CLI arguments or environment variables (`.Env` cap)

Add `.Env` to `caps` in `package.stelc` and `std.sys.Env` to `needs` when calling `std.os.args()` under `provide { std.sys.Host }`. `std.os.args()[0]` is the first user argument (not the program name).

## 3. Mapping common UI pieces

- **Tabs (Tier 1, 0 B WASM):** `v.tap(.Tab { group: "os", panel: "mac", selected: true })` on each tab button, paired with `data-bw-panel-group="os"` and `data-bw-panel-id="mac"` on each panel.
- **Copy button (Tier 1):** `v.tap(.Copy { text: cmd, done: "Copied" })`.
- **Toggle / theme switch (Tier 1):** `v.tap(.Toggle { target: "panel" })` and `v.tap(.DocAttr { name: "data-theme", value: "dark", remember: true })`.
- **FAQs / accordions (Tier 0):** `v.el("details") { v => v.attr("name", "faq"); v.el("summary") { ... }; v.p { ... } }`.
- **Interactive islands (Tier 2):** define a `web.App` (`App.new(name, draw, on)`, plus `App.listen` for `Subs` such as `response`, `events`, `route`, `after`, `every`, and `shortcut`), generate its `bw_call` entry with `web.build.write_entry` (or call `web.host.dispatch` / `web.host.dispatch_bare`), and mount it with `v.mount(my_app.app(), src: wasm_url, build_id: "1", boot: .Interact)`.
- **Custom JS / third-party modules:** hash with `site.add_asset("widget.js", "src/widget.js")?` and add `web.Head.Tag.script(url, true)` to `Head.more`. `Report.user_js` and `PageReport.js_bytes` count it automatically.
- **JSON-LD:** push a `web.Head.Tag { kind: "script", attrs: [("type", "application/ld+json")], body: trusted_json }` into `Head.more` (placed in tier `100`).
- **Inline SVG:** `v.el("svg", decorative: true) { v => v.attr("viewBox", "0 0 32 32"); ... }`.

## 4. Deploying and previewing

`stelframe` emits static files into `dist/`; point any static host or deploy tool (for example Cloudflare Workers/Pages or Netlify, which read `_headers` directly) at `dist/`. Preview locally with:

```sh
bun js/serve.mjs dist 4173
```

## 5. Dynamic sites and current limits

- **Live HTTP/SSR server:** use `pkg/web/http` (gzip SSR via `web.http.page`, precompressed `.br`/`.gz` static serving, SSE, CSRF) and `pkg/web/dev` for state-preserving HMR — see `examples/fullstack-todo`.
- **No built-in CSS/JS bundler or Markdown parser:** plain CSS (or `site.add_css_bundle` + `web.build.rewrite_css_urls`) works directly. For Markdown, render with Stelc's `pkg/md` and pass trusted output via `web.Html.trusted`.
- **No `wasm-opt` or Brotli encoder in `web.build`:** `Report` reports raw and `std.compress.gzip` sizes. Build islands with `--opt z --lto full`, optionally run `wasm-opt -Oz` in CI, and let your CDN (or `web.http` precompressed `.br` files) serve Brotli on the wire.
- **Shared island `draw` without duplicate `@export`s:** keep each island's pure `State`/`Msg`/`draw`/`on` in a `caps: []` package with no `ffi:` block and put the `@export("bw_call")` wrapper in its own `cdylib` entry package (see `web.build.render_entry` and `examples/fullstack-todo/wasm`).
