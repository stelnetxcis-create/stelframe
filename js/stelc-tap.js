// stelc-tap.js — Tier 1 declarative page actions (zero WASM).
// Copy buttons receive `data-bw-copied="1"` for 1400 ms after a successful clipboard write.
// The label swaps to `data-bw-done` only on text-only buttons; child elements and empty buttons are left alone.
const d = document;
const get = (el, k) => el.getAttribute("data-bw-" + k) ?? "";
const set = (el, k, v) => el.setAttribute(k, "" + v);
const qsa = (s) => [...(d.querySelectorAll?.(s) || [])];
const by = (k, a, v) => qsa(`[data-bw-tap="${k}"][data-bw-${a}="${CSS.escape(v)}"]`);
const safe = (n) => /^data-[a-z0-9-]+$/i.test(n);

const selectTab = (el, push) => {
  const g = get(el, "group");
  const p = get(el, "panel");
  if (!g || !p) return;
  for (const t of by("tab", "group", g)) set(t, "aria-selected", t === el);
  for (const x of qsa(`[data-bw-panel-group="${CSS.escape(g)}"]`)) x.hidden = get(x, "panel-id") !== p;
  const q = push && get(el, "query");
  if (q) {
    const u = new URL(location.href);
    u.searchParams.set(q, p);
    history.replaceState(null, "", u);
  }
};

const setDocAttr = (n, v) => {
  if (!safe(n)) return;
  set(d.documentElement, n, v);
  for (const b of by("doc-attr", "name", n)) set(b, "aria-pressed", get(b, "value") === v);
  return 1;
};

const sp = new URLSearchParams(globalThis.location?.search);
for (const el of qsa("[data-bw-tap]")) {
  const k = get(el, "tap");
  if (k === "doc-attr" && get(el, "remember") === "1") {
    const n = get(el, "name");
    const v = get(el, "value");
    try { if (safe(n) && localStorage.getItem("bw:" + n) === v) setDocAttr(n, v); } catch {}
  } else if (k === "tab") {
    const q = get(el, "query");
    if (q && sp.get(q) === get(el, "panel")) selectTab(el);
  }
}

d.addEventListener("click", (e) => {
  const el = e.target?.closest?.("[data-bw-tap]");
  if (!el) return;
  const k = get(el, "tap");
  if (k === "tab") {
    selectTab(el, 1);
  } else if (k === "copy") {
    const swap = !el.firstElementChild && el.textContent.trim();
    navigator.clipboard?.writeText?.(get(el, "copy")).then(() => {
      const orig = swap && (el.dataset.bwOrig ??= el.textContent);
      if (swap) el.textContent = get(el, "done") || "Copied";
      set(el, "data-bw-copied", 1);
      clearTimeout(el._bwT);
      el._bwT = setTimeout(() => {
        if (swap) el.textContent = orig;
        el.removeAttribute("data-bw-copied");
      }, 1400);
    }).catch(() => {});
  } else if (k === "toggle") {
    const id = get(el, "target");
    const t = id && d.getElementById(id);
    if (t) set(el, "aria-expanded", !(t.hidden = !t.hidden));
  } else if (k === "doc-attr") {
    const n = get(el, "name");
    const v = get(el, "value");
    if (setDocAttr(n, v) && get(el, "remember") === "1") {
      try { localStorage.setItem("bw:" + n, v); } catch {}
    }
  }
});

d.addEventListener("keydown", (e) => {
  const k = e.key;
  const step = k === "ArrowRight" ? 1 : k === "ArrowLeft" ? -1 : 0;
  if (e.ctrlKey || e.metaKey || e.altKey || (!step && k !== "Home" && k !== "End")) return;
  const el = e.target?.closest?.('[data-bw-tap="tab"]');
  const g = el && get(el, "group");
  if (!g) return;
  const tabs = by("tab", "group", g).filter((t) => !t.disabled);
  const n = tabs.length;
  const i = tabs.indexOf(el);
  if (!n || (step && i < 0)) return;
  const next = tabs[step ? (i + step + n) % n : k === "Home" ? 0 : n - 1];
  e.preventDefault();
  next.focus?.();
  selectTab(next, 1);
});
