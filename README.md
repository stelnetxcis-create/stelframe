<p align="center">
  <img src="assets/brand/banner.svg" alt="Stelframe, a web framework written in Stelc, by StelNet" width="100%">
</p>

**Stelframe** is a web framework from StelNet, created and maintained by Cyna. Write pages, servers
and interactive islands in [Stelc](https://github.com/stelnetxcis-create/stelc), one language from end to end.

> [!WARNING]
> Stelframe is experimental and very early. It may change entirely, so don't rely on it yet.

<img src="assets/brand/start.svg" alt="Quick start" width="100%">

You need the Stelc toolchain, Clang 16 or newer and `git`.

```sh
git clone https://github.com/stelnetxcis-create/stelframe
cd stelframe
stelc pkg update
stelc check
```

<img src="assets/brand/code.svg" alt="A taste of Stelframe" width="100%">

A counter that renders on the server and comes alive in the browser:

```
pub fn on(mut s: State, move msg: Msg, mut _cmds: web.Cmds<Msg>) {
    match msg {
        .Dec => s.count -= 1i64,
        .Inc => s.count += 1i64,
        .Reset => s.count = 0i64,
    }
}

pub fn draw(s: State, mut v: web.View<Msg>) {
    v.cls("div", "counter") { v =>
        v.button("dec", "-", .Dec, class: "counter__btn", label: "Decrement")
        v.cls_text("span", "counter__val", "${s.count}")
        v.button("inc", "+", .Inc, class: "counter__btn", label: "Increment")
    }
}
```

The full program is in [`examples/counter`](examples/counter).

<img src="assets/brand/features.svg" alt="What you get" width="100%">

| Area | What's in it |
|---|---|
| Pages | Server rendering and a static site builder (`web.build`) |
| Islands | WebAssembly that takes over the server's HTML in place |
| Server | HTTP helpers, typed RPC, sessions and auth |
| Sync | Push, pull and poke, with a SQL store |
| Development | Hot reload that keeps your state |

Apps need no hand-written JavaScript: the small browser runtime ships in [`js/`](js).

| Folder | Contents |
|---|---|
| [`pkg/`](pkg) | The framework packages |
| [`examples/`](examples) | Counter, to-do, CRUD and landing-page apps |
| [`docs/`](docs) | Guides and design notes |

<img src="assets/brand/license.svg" alt="License" width="100%">

MIT. See [LICENSE](LICENSE).
