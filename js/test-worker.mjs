// Unit tests for js/stelc-worker.js and js/stelc-worker.min.js (zero external dependencies).
// Run: bun js/test-worker.mjs
import assert from "node:assert/strict";

const te = new TextEncoder();
const td = new TextDecoder("utf-8");

// Minimal valid zero-import WASM module used only as a WebAssembly.Module token;
// instantiate is wrapped per test to return a deterministic JS export stub.
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const EMPTY_MOD = new WebAssembly.Module(EMPTY_WASM);

function makeStubExports(onResume) {
  const memory = new WebAssembly.Memory({ initial: 2 });
  let bump = 1024;
  let lastReq = "";
  const writeOut = (str, ptr, cap) => {
    const bytes = te.encode(str);
    if (bytes.byteLength <= cap) {
      new Uint8Array(memory.buffer, ptr, bytes.byteLength).set(bytes);
    }
    return bytes.byteLength;
  };
  return {
    memory,
    stelc_alloc(cap) {
      const p = bump;
      bump = (bump + Math.max(cap, 16) + 15) & ~15;
      if (bump > memory.buffer.byteLength - 4096) bump = 1024;
      return p;
    },
    stelc_free() {},
    bw_http_start(ptr, len) {
      lastReq = td.decode(new Uint8Array(memory.buffer, ptr, len));
      return 1;
    },
    bw_http_resume(_h, reqId, status, bPtr, bLen, outPtr, outCap) {
      const body = td.decode(new Uint8Array(memory.buffer, bPtr, bLen));
      const action = onResume({ reqId, status, body, lastReq });
      return writeOut(action, outPtr, outCap);
    },
    bw_http_close() {},
  };
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", te.encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function makeMockCaches() {
  const stored = new Map();
  const matched = [];
  const matchedHeaders = [];
  let puts = 0;
  let deletes = 0;
  return {
    stored,
    matched,
    matchedHeaders,
    get puts() { return puts; },
    get deletes() { return deletes; },
    reset() { stored.clear(); matched.length = 0; matchedHeaders.length = 0; puts = 0; deletes = 0; },
    api: {
      default: {
        async match(req) {
          matched.push(req.url);
          matchedHeaders.push(new Headers(req.headers));
          const hit = stored.get(req.url);
          return hit ? hit.clone() : undefined;
        },
        async put(req, res) {
          puts++;
          stored.set(req.url, res);
        },
        async delete(req) {
          deletes++;
          return stored.delete(req.url);
        },
      },
    },
  };
}

async function runSuite(modPath) {
  const { createWorker } = await import(modPath);

  async function withStubWorker(onResume, options, fn) {
    const origInst = WebAssembly.instantiate;
    WebAssembly.instantiate = async () => ({ exports: makeStubExports(onResume) });
    try {
      const worker = createWorker(EMPTY_MOD, options);
      await fn(worker);
    } finally {
      WebAssembly.instantiate = origInst;
    }
  }

  // 1. maxRequestBytes: explicit 0 rejects non-empty body and allows empty body;
  //    empty/whitespace/null/undefined/boolean env and option values fall back to default.
  {
    const echo = () => "REPLY 200\n\nok";
    await withStubWorker(echo, { maxRequestBytes: 0 }, async (w) => {
      const rEmpty = await w.fetch(new Request("https://example.test/p", { method: "POST", body: "" }));
      assert.equal(rEmpty.status, 200);
      const rOne = await w.fetch(new Request("https://example.test/p", { method: "POST", body: "a" }));
      assert.equal(rOne.status, 413);
    });

    await withStubWorker(echo, {}, async (w) => {
      const rZero = await w.fetch(
        new Request("https://example.test/p", { method: "POST", body: "a" }),
        { MAX_REQUEST_BYTES: "0" },
      );
      assert.equal(rZero.status, 413);

      for (const unset of ["", "   ", null, undefined]) {
        const r = await w.fetch(
          new Request("https://example.test/p", { method: "POST", body: "hello" }),
          { MAX_REQUEST_BYTES: unset },
        );
        assert.equal(r.status, 200, `${modPath}: expected 200 for MAX_REQUEST_BYTES=${JSON.stringify(unset)}`);
      }
    });

    for (const unset of ["", "  ", null, undefined, false]) {
      await withStubWorker(echo, { maxRequestBytes: unset }, async (w) => {
        const r = await w.fetch(new Request("https://example.test/p", { method: "POST", body: "hello" }));
        assert.equal(r.status, 200, `${modPath}: expected 200 for option maxRequestBytes=${JSON.stringify(unset)}`);
      });
    }
  }

  // 2. Shared cache request-header gating and SHA-256 __bw_h partitioning.
  {
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    const mc = makeMockCaches();
    globalThis.caches = mc.api;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(`body-${calls}`, { status: 200, headers: { "content-type": "text/plain" } });
    };
    try {
      for (const hdr of ["authorization", "cookie", "proxy-authorization", "x-api-key"]) {
        mc.reset();
        const onResume = ({ reqId, body }) =>
          reqId === 0
            ? `FETCH 1 60 GET https://up.test/item\nH:${hdr}:val\n\n`
            : `REPLY 200\n\n${body}`;
        await withStubWorker(onResume, {}, async (w) => {
          const r = await w.fetch(new Request("https://example.test/"));
          assert.equal(r.status, 200);
        });
        assert.equal(mc.matched.length, 0, `${modPath}: ${hdr} should skip shared cache match`);
        assert.equal(mc.stored.size, 0, `${modPath}: ${hdr} should skip shared cache put`);

        // Explicit x-bw-cache-public: 1 allows shared cache and partitions with SHA-256.
        mc.reset();
        const onResumePub = ({ reqId, body }) =>
          reqId === 0
            ? `FETCH 1 60 GET https://up.test/item\nH:${hdr}:val\nH:x-bw-cache-public:1\n\n`
            : `REPLY 200\n\n${body}`;
        await withStubWorker(onResumePub, {}, async (w) => {
          const r = await w.fetch(new Request("https://example.test/"));
          assert.equal(r.status, 200);
        });
        const expected = await sha256Hex(`${hdr}:val`);
        assert.equal(mc.stored.size, 1, `${modPath}: ${hdr} with x-bw-cache-public:1 should cache`);
        const keyUrl = [...mc.stored.keys()][0];
        assert.equal(new URL(keyUrl).searchParams.get("__bw_h"), expected);
        assert.equal(expected.length, 64);
      }

      // Non-scoped custom header is also partitioned with SHA-256.
      mc.reset();
      const onResumeAccept = ({ reqId, body }) =>
        reqId === 0
          ? "FETCH 1 60 GET https://up.test/data?a=1\nH:accept:application/json\n\n"
          : `REPLY 200\n\n${body}`;
      await withStubWorker(onResumeAccept, {}, async (w) => {
        await w.fetch(new Request("https://example.test/"));
      });
      const expAccept = await sha256Hex("accept:application/json");
      assert.equal(new URL([...mc.stored.keys()][0]).searchParams.get("__bw_h"), expAccept);
    } finally {
      globalThis.fetch = origFetch;
      if (origCaches === undefined) delete globalThis.caches;
      else globalThis.caches = origCaches;
    }
  }

  // 3. Synchronous throw in fetch() before first await clears inflight entry,
  //    and oversized x-bw-timeout-ms is clamped to 0x7fffffff.
  {
    const origFetch = globalThis.fetch;
    const origTimeout = AbortSignal.timeout;
    const seenTimeouts = [];
    AbortSignal.timeout = (ms) => {
      seenTimeouts.push(ms);
      return origTimeout.call(AbortSignal, Math.min(ms, 5000));
    };
    let attempt = 0;
    globalThis.fetch = () => {
      attempt++;
      if (attempt === 1) throw new Error("sync boom");
      return Promise.resolve(new Response("recovered", { status: 200 }));
    };
    try {
      const onResume = ({ reqId, status, body }) =>
        reqId === 0
          ? "FETCH 1 60 GET https://up.test/flaky\nH:x-bw-timeout-ms:9999999999999\n\n"
          : `REPLY 200\n\n${status}:${body}`;
      await withStubWorker(onResume, {}, async (w) => {
        const r1 = await w.fetch(new Request("https://example.test/"));
        assert.equal(await r1.text(), "0:sync boom");
        const r2 = await w.fetch(new Request("https://example.test/"));
        assert.equal(await r2.text(), "200:recovered");
        assert.equal(attempt, 2);
        assert.equal(seenTimeouts[0], 0x7fffffff);
      });
    } finally {
      globalThis.fetch = origFetch;
      AbortSignal.timeout = origTimeout;
    }
  }

  // 4. Response-header cache directives (no-store, private, private="...", Set-Cookie) on 200 and 304.
  {
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    const origNow = Date.now;
    const mc = makeMockCaches();
    globalThis.caches = mc.api;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      const uncacheable = [
        ["no-store", { "cache-control": "no-store" }],
        ["NO-STORE mixed", { "cache-control": "max-age=60, NO-STORE" }],
        ["private", { "cache-control": "private, max-age=60" }],
        ["private=Set-Cookie", { "cache-control": 'Private="Set-Cookie", max-age=60' }],
        ["private=list", { "cache-control": 'private="Set-Cookie, X-Tag", max-age=60' }],
        ["set-cookie", { "set-cookie": "sid=abc; Path=/; HttpOnly" }],
      ];

      // 4a. 200 responses skip both caches.default and isolate lastGood, even with x-bw-cache-public: 1.
      for (const [label, hdrs] of uncacheable) {
        mc.reset();
        let calls = 0;
        globalThis.fetch = async () => {
          calls++;
          return new Response(`v${calls}`, { status: 200, headers: { "content-type": "text/plain", ...hdrs } });
        };
        const onResume = ({ reqId, status, body }) =>
          reqId === 0
            ? "FETCH 1 60 GET https://up.test/resp\nH:x-bw-cache-public:1\n\n"
            : `REPLY 200\n\n${status}:${body}`;
        await withStubWorker(onResume, {}, async (w) => {
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:v1");
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:v2", `${modPath}: 200 ${label} must not stay in lastGood`);
        });
        assert.equal(calls, 2, `${modPath}: 200 ${label} should re-fetch`);
        assert.equal(mc.puts, 0, `${modPath}: 200 ${label} must not write caches.default`);
      }

      // 4b. Header object exposing only getSetCookie() is also skipped.
      {
        mc.reset();
        let calls = 0;
        globalThis.fetch = async () => {
          calls++;
          return {
            status: 200,
            ok: true,
            headers: { get: () => null, getSetCookie: () => ["a=1"] },
            async text() { return `c${calls}`; },
          };
        };
        const onResume = ({ reqId, body }) =>
          reqId === 0 ? "FETCH 1 60 GET https://up.test/gsc\n\n" : `REPLY 200\n\n${body}`;
        await withStubWorker(onResume, {}, async (w) => {
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "c1");
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "c2");
        });
        assert.equal(mc.puts, 0, `${modPath}: getSetCookie() must skip caches.default`);
      }

      // 4c. Quoted extension value containing "no-store" is not treated as the no-store directive.
      {
        mc.reset();
        let calls = 0;
        globalThis.fetch = async () => {
          calls++;
          return new Response(`ok-${calls}`, { status: 200, headers: { "cache-control": 'ext="no-store, private", max-age=60' } });
        };
        const onResume = ({ reqId, body }) =>
          reqId === 0 ? "FETCH 1 60 GET https://up.test/ext\n\n" : `REPLY 200\n\n${body}`;
        await withStubWorker(onResume, {}, async (w) => {
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "ok-1");
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "ok-1");
        });
        assert.equal(calls, 1);
        assert.equal(mc.puts, 1);
      }

      // 4d. 304 with no-store returns the revalidated body, clears retryAt, drops stale lastGood and shared cache entry.
      {
        mc.reset();
        now = 1_700_000_000_000;
        let step = 0;
        globalThis.fetch = async () => {
          step++;
          if (step === 1) return new Response("seed", { status: 200, headers: { etag: '"e1"' } });
          if (step === 2) return new Response(null, { status: 304, headers: { "cache-control": "no-store", etag: '"e1"' } });
          return new Response("down", { status: 500 });
        };
        const onResume = ({ reqId, status, body }) =>
          reqId === 0
            ? "FETCH 1 10 GET https://up.test/reval-ns\nH:x-bw-swr:1\n\n"
            : `REPLY 200\n\n${status}:${body}`;
        await withStubWorker(onResume, {}, async (w) => {
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:seed");
          assert.equal(mc.puts, 1);
          now += 15_000;
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:seed");
          assert.equal(mc.puts, 1, `${modPath}: 304 no-store must not re-put`);
          assert.equal(mc.stored.size, 0, `${modPath}: 304 no-store should evict caches.default`);
          // Next request must not serve stale 203 from lastGood or caches.default.
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "500:down");
        });
      }

      // 4e. 304 with private / private="Set-Cookie" / Set-Cookie does not refresh lastGood or write caches.default.
      for (const [label, hdrs] of [
        ["private", { "cache-control": "private" }],
        ["private=Set-Cookie", { "cache-control": 'private="Set-Cookie"' }],
        ["set-cookie", { "set-cookie": "sid=2; Path=/" }],
      ]) {
        mc.reset();
        now = 1_700_000_000_000;
        let step = 0;
        globalThis.fetch = async () => {
          step++;
          if (step === 1) return new Response("seed", { status: 200, headers: { etag: '"e1"' } });
          if (step === 2) return new Response(null, { status: 304, headers: { etag: '"e2"', ...hdrs } });
          return new Response("fresh", { status: 200 });
        };
        const onResume = ({ reqId, status, body }) =>
          reqId === 0
            ? "FETCH 1 10 GET https://up.test/reval-p\nH:x-bw-cache-public:1\n\n"
            : `REPLY 200\n\n${status}:${body}`;
        await withStubWorker(onResume, {}, async (w) => {
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:seed");
          assert.equal(mc.puts, 1);
          now += 15_000;
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:seed");
          assert.equal(mc.puts, 1, `${modPath}: 304 ${label} must not write caches.default`);
          // Still stale (lastGood was not refreshed), so the very next request re-fetches.
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:fresh", `${modPath}: 304 ${label} must not refresh lastGood`);
        });
      }

      // 4f. Uncacheable 200 still clears retryAt after a prior 500 (verified via non-SWR refresh then SWR call).
      {
        mc.reset();
        now = 1_700_000_000_000;
        let step = 0;
        globalThis.fetch = async () => {
          step++;
          if (step === 1) return new Response("err", { status: 500 });
          if (step === 2) return new Response("ok-ns", { status: 200, headers: { "cache-control": "no-store" } });
          return new Response("ok-after", { status: 200 });
        };
        let swr = false;
        const onResume = ({ reqId, status, body }) =>
          reqId === 0
            ? `FETCH 1 10 GET https://up.test/retry\n${swr ? "H:x-bw-swr:1\n" : ""}\n`
            : `REPLY 200\n\n${status}:${body}`;
        await withStubWorker(onResume, {}, async (w) => {
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "500:err");
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:ok-ns");
          swr = true;
          assert.equal(await (await w.fetch(new Request("https://example.test/"))).text(), "200:ok-after");
        });
      }
    } finally {
      Date.now = origNow;
      globalThis.fetch = origFetch;
      if (origCaches === undefined) delete globalThis.caches;
      else globalThis.caches = origCaches;
    }
  }

  // 5. Trap retirement: never call stelc_free or bw_http_close after a Wasm export traps,
  //    and instantiate a fresh Wasm instance on the next request.
  for (const trapAt of ["start", "resume", "handle"]) {
    const origInst = WebAssembly.instantiate;
    let instCount = 0;
    let freesAfterTrap = 0;
    let closesAfterTrap = 0;
    WebAssembly.instantiate = async () => {
      instCount++;
      const shouldTrap = instCount === 1;
      let trapped = false;
      const base = makeStubExports(() => "REPLY 200\n\nok");
      const ex = {
        memory: base.memory,
        stelc_alloc: (cap) => base.stelc_alloc(cap),
        stelc_free() {
          if (trapped) {
            freesAfterTrap++;
            throw new WebAssembly.RuntimeError("re-entered stelc_free after trap");
          }
        },
      };
      if (trapAt === "handle") {
        ex.bw_http_handle = (_ip, _il, outPtr, outCap) => {
          if (shouldTrap) { trapped = true; throw new WebAssembly.RuntimeError("handle trap"); }
          const b = te.encode("REPLY 200\n\nok");
          if (b.byteLength <= outCap) new Uint8Array(ex.memory.buffer, outPtr, b.byteLength).set(b);
          return b.byteLength;
        };
      } else {
        ex.bw_http_start = (ptr, len) => {
          if (shouldTrap && trapAt === "start") { trapped = true; throw new WebAssembly.RuntimeError("start trap"); }
          return base.bw_http_start(ptr, len);
        };
        ex.bw_http_resume = (...args) => {
          if (shouldTrap && trapAt === "resume") { trapped = true; throw new WebAssembly.RuntimeError("resume trap"); }
          return base.bw_http_resume(...args);
        };
        ex.bw_http_close = () => {
          if (trapped) {
            closesAfterTrap++;
            throw new WebAssembly.RuntimeError("re-entered bw_http_close after trap");
          }
        };
      }
      return { exports: ex };
    };
    try {
      const worker = createWorker(EMPTY_MOD);
      await assert.rejects(
        () => worker.fetch(new Request("https://example.test/")),
        new RegExp(`${trapAt} trap`),
        `${modPath}: original ${trapAt} trap must propagate`,
      );
      assert.equal(freesAfterTrap, 0, `${modPath}: ${trapAt} trap must not call stelc_free`);
      assert.equal(closesAfterTrap, 0, `${modPath}: ${trapAt} trap must not call bw_http_close`);
      const res = await worker.fetch(new Request("https://example.test/"));
      assert.equal(await res.text(), "ok");
      assert.equal(instCount, 2, `${modPath}: ${trapAt} trap must recreate instance on next fetch`);
    } finally {
      WebAssembly.instantiate = origInst;
    }
  }
}

// --- BWW2 v2 test helpers (independent encoder/decoder matching pkg/web/worker_v2_codec.stelc) ---
const BWW2_MAGIC = 0x32575742;
const BWW2_VER = 2;

class W {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 0xff); return this; }
  bool(v) { return this.u8(v ? 1 : 0); }
  u16(v) { const a = new Uint8Array(2); new DataView(a.buffer).setUint16(0, v, true); this.b.push(...a); return this; }
  u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); this.b.push(...a); return this; }
  u64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setBigUint64(0, BigInt(v), true); this.b.push(...a); return this; }
  i64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setBigInt64(0, BigInt(v), true); this.b.push(...a); return this; }
  f64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setFloat64(0, v, true); this.b.push(...a); return this; }
  bytes(u) { const a = u instanceof Uint8Array ? u : new Uint8Array(u || 0); this.u32(a.length); for (let i = 0; i < a.length; i++) this.b.push(a[i]); return this; }
  str(s) { return this.bytes(te.encode(s || "")); }
  pairs(ps = []) { this.u32(ps.length); for (const [k, v] of ps) { this.str(k); this.str(v); } return this; }
  strs(xs = []) { this.u32(xs.length); for (const s of xs) this.str(s); return this; }
  r2PutOpts(o = {}) {
    return this.str(o.contentType).str(o.cacheControl).str(o.contentDisposition)
      .pairs(o.custom).str(o.etagMatches).str(o.etagDoesNotMatch);
  }
  d1Stmt(s) {
    this.str(s.sql).u32((s.params || []).length);
    for (const p of s.params || []) {
      if (p === null) this.u8(0);
      else if (p.t === "i") this.u8(1).i64(p.v);
      else if (p.t === "f") this.u8(2).f64(p.v);
      else if (p.t === "s") this.u8(3).str(p.v);
      else if (p.t === "b") this.u8(4).bytes(p.v);
    }
    return this.u8(s.mode ?? 2);
  }
  out() { return new Uint8Array(this.b); }
}

class R {
  constructor(u) { this.u = u; this.dv = new DataView(u.buffer, u.byteOffset, u.byteLength); this.p = 0; }
  u8() { return this.u[this.p++]; }
  bool() { return this.u8() === 1; }
  u16() { const v = this.dv.getUint16(this.p, true); this.p += 2; return v; }
  u32() { const v = this.dv.getUint32(this.p, true); this.p += 4; return v; }
  u64() { const v = this.dv.getBigUint64(this.p, true); this.p += 8; return v; }
  i64() { const v = this.dv.getBigInt64(this.p, true); this.p += 8; return v; }
  bytes() { const n = this.u32(); const s = this.u.slice(this.p, this.p + n); this.p += n; return s; }
  str() { return td.decode(this.bytes()); }
  optStr() { return this.u8() === 1 ? this.str() : null; }
  pairs() { const n = this.u32(); const a = []; for (let i = 0; i < n; i++) a.push([this.str(), this.str()]); return a; }
  strs() { const n = this.u32(); const a = []; for (let i = 0; i < n; i++) a.push(this.str()); return a; }
  head(expKind) {
    assert.equal(this.u32(), BWW2_MAGIC);
    assert.equal(this.u16(), BWW2_VER);
    assert.equal(this.u8(), expKind);
    this.u8();
    return this;
  }
  r2Meta() {
    return { key: this.str(), size: this.u64(), etag: this.str(), httpEtag: this.str(), uploadedMs: this.i64(), contentType: this.str(), custom: this.pairs() };
  }
  d1Res() {
    return { ok: this.bool(), changes: this.u64(), lastRowId: this.i64(), rowsJson: this.str(), error: this.str() };
  }
  bodyErr() { const c = this.u8(); return c === 0 ? "TooLarge" : c === 1 ? "AlreadyUsed" : `Failed:${this.str()}`; }
}

function stepFrame(effects, kindTag, fill) {
  const w = new W().u32(BWW2_MAGIC).u16(BWW2_VER).u8(3).u8(0).u32(effects.length);
  for (const ef of effects) {
    if (ef.t === "log") w.u8(1).u8(ef.level).str(ef.msg);
    else if (ef.t === "pipe") w.u8(2).str(ef.binding).strs(ef.records);
  }
  w.u8(kindTag);
  fill(w);
  return w.out();
}
const stepCall = (tag, fill = () => {}, effects = []) => stepFrame(effects, 0, (w) => { w.u8(tag); fill(w); });
const stepReply = (tag, fill = () => {}, effects = []) => stepFrame(effects, 1, (w) => { w.u8(tag); fill(w); });
const replyText = (status, text, headers = [], effects = []) =>
  stepReply(1, (w) => w.u16(status).pairs(headers).bytes(te.encode(text)), effects);

function decodeFetchEv(u) {
  const r = new R(u).head(1);
  const method = r.str(), url = r.str(), host = r.str(), path = r.str(), query = r.str();
  const headers = r.pairs(), hasBody = r.bool();
  const contentLength = r.u8() === 1 ? r.u64() : null;
  const nowMs = r.i64(), seed = [r.u64(), r.u64()], cfJson = r.str(), env = r.pairs();
  return { method, url, host, path, query, headers, hasBody, contentLength, nowMs, seed, cfJson, env };
}

function decodeSchedEv(u) {
  const r = new R(u).head(2);
  return { cron: r.str(), scheduledTimeMs: r.i64(), nowMs: r.i64(), seed: [r.u64(), r.u64()], env: r.pairs() };
}

function decodeOutcome(u) {
  const r = new R(u).head(4);
  const tag = r.u8();
  switch (tag) {
    case 1: return r.u8() === 0 ? { ok: true, v: r.bytes() } : { ok: false, err: r.bodyErr() };
    case 2: {
      if (r.u8() !== 0) return { ok: false, err: r.bodyErr() };
      const fields = r.pairs();
      const n = r.u32();
      const files = [];
      for (let i = 0; i < n; i++) files.push({ field: r.str(), name: r.str(), contentType: r.str(), size: r.u64(), handle: r.u32() });
      return { ok: true, v: { fields, files } };
    }
    case 3: { const n = r.u32(); const a = []; for (let i = 0; i < n; i++) a.push([r.str(), r.optStr()]); return a; }
    case 4: return { status: r.u16(), headers: r.pairs(), body: r.bytes(), error: r.str() };
    case 5: return r.i64();
    case 6: return r.str();
    case 7: return r.d1Res();
    case 8: { const n = r.u32(); const a = []; for (let i = 0; i < n; i++) a.push(r.d1Res()); return a; }
    case 9: return r.u8() === 0 ? { ok: true, v: r.u8() === 1 ? { meta: r.r2Meta(), body: r.bytes() } : null } : { ok: false, err: r.str() };
    case 10: return r.u8() === 0 ? { ok: true, v: r.u8() === 1 ? r.r2Meta() : null } : { ok: false, err: r.str() };
    case 11: return r.u8() === 0 ? { ok: true, v: r.optStr() } : { ok: false, err: r.str() };
    case 12: {
      if (r.u8() !== 0) return { ok: false, err: r.str() };
      const n = r.u32(); const objects = []; for (let i = 0; i < n; i++) objects.push(r.r2Meta());
      return { ok: true, v: { objects, truncated: r.bool(), cursor: r.str(), delimitedPrefixes: r.strs() } };
    }
    case 13: return r.u8() === 0 ? { ok: true } : { ok: false, err: r.str() };
    case 14: return r.u8() === 0 ? { ok: true, v: r.str() } : { ok: false, err: r.str() };
    case 15: return r.u8() === 0 ? { ok: true, v: r.bool() } : { ok: false, err: r.str() };
    case 16: return r.u8() === 0 ? { ok: true, v: r.bytes() } : { ok: false, err: r.str() };
    default: throw new Error(`unexpected outcome tag ${tag}`);
  }
}

function makeV2Stub(handler) {
  const memory = new WebAssembly.Memory({ initial: 4 });
  let bump = 1024;
  let lastOut = new Uint8Array(0);
  const closed = [];
  let reads = 0;
  const write = (bytes, ptr, cap) => {
    lastOut = bytes;
    if (bytes.byteLength <= cap) {
      if (bytes.byteLength > 0) new Uint8Array(memory.buffer, ptr, bytes.byteLength).set(bytes);
      lastOut = new Uint8Array(0);
    }
    return BigInt(bytes.byteLength);
  };
  const ex = {
    memory,
    stelc_alloc(cap) {
      const need = (Math.max(cap, 16) + 15) & ~15;
      if (bump + need > memory.buffer.byteLength - 4096) bump = 1024;
      const p = bump;
      bump += need;
      return p;
    },
    stelc_free() {},
    bw_worker_call(op, h, arg, inPtr, inLen, outPtr, outCap) {
      if (op === 0) return 42n;
      assert.equal(h, 42n);
      if (op === 4) { closed.push(arg); lastOut = new Uint8Array(0); return 0n; }
      if (op === 5) { reads++; return write(lastOut, outPtr, outCap); }
      const input = inLen > 0 ? new Uint8Array(memory.buffer, inPtr, inLen).slice() : new Uint8Array(0);
      const out = handler(op, arg, input);
      return write(out, outPtr, outCap);
    },
  };
  return { ex, closed, get reads() { return reads; } };
}

function b64urlEnc(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signJwt(privKey, header, payloadBytesOrObj) {
  const p0 = b64urlEnc(te.encode(JSON.stringify(header)));
  const p1 = b64urlEnc(payloadBytesOrObj instanceof Uint8Array ? payloadBytesOrObj : te.encode(JSON.stringify(payloadBytesOrObj)));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, privKey, te.encode(`${p0}.${p1}`)));
  return `${p0}.${p1}.${b64urlEnc(sig)}`;
}

async function runV2Suite(modPath) {
  const { createWorker } = await import(modPath);

  async function withV2(handler, options, fn) {
    const origInst = WebAssembly.instantiate;
    const stub = makeV2Stub(handler);
    WebAssembly.instantiate = async () => ({ exports: stub.ex });
    try {
      const worker = createWorker(EMPTY_MOD, options);
      await fn(worker, stub);
    } finally {
      WebAssembly.instantiate = origInst;
    }
  }

  // Helper: drive a single-call request and return the decoded Outcome.
  async function oneCall(callFrame, { request, env = {}, ctx, options = {} } = {}) {
    let got;
    await withV2((op, _id, input) => {
      if (op === 1) return callFrame;
      got = decodeOutcome(input);
      return replyText(200, "done");
    }, options, async (w) => {
      const res = await w.fetch(request || new Request("https://example.test/"), env, ctx);
      assert.equal(res.status, 200);
    });
    return got;
  }

  // 6. Lazy FetchEvent, envKeys, cf_json, EnvGet, Now/Sleep/RandomUuid, WK_READ overflow,
  //    Reply.Http/Asset/Proxy/Done, maxSteps, WasmAllocError.
  {
    let seenEv = null;
    let bodyPulled = false;
    const lazyStream = new ReadableStream({
      pull() { bodyPulled = true; throw new Error("body must not be read eagerly"); },
    }, { highWaterMark: 0 });
    const req = new Request("https://example.test/v2/hi?x=1&y=2", {
      method: "POST",
      headers: { "x-test": "ok", "content-length": "99" },
      body: lazyStream,
      duplex: "half",
    });
    req.cf = { country: "US", asn: 13335 };
    await withV2((op, _id, input) => {
      assert.equal(op, 1);
      seenEv = decodeFetchEv(input);
      return stepReply(1, (w) => w.u16(200).pairs([["x-bin", "1"]]).bytes(new Uint8Array([0, 255, 1, 254])));
    }, { envKeys: ["STR", "NUM", "MISSING"] }, async (w) => {
      const res = await w.fetch(req, { STR: "hello", NUM: 123, OTHER: "secret" });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-bin"), "1");
      assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0, 255, 1, 254]);
    });
    assert.equal(bodyPulled, false, `${modPath}: v2 must not eagerly read request.body`);
    assert.equal(seenEv.method, "POST");
    assert.equal(seenEv.host, "example.test");
    assert.equal(seenEv.path, "/v2/hi");
    assert.equal(seenEv.query, "x=1&y=2");
    assert.equal(seenEv.hasBody, true);
    assert.equal(seenEv.contentLength, 99n);
    assert.deepEqual(JSON.parse(seenEv.cfJson), { country: "US", asn: 13335 });
    assert.deepEqual(seenEv.env, [["STR", "hello"]]);

    // Circular cf object safely yields empty cf_json.
    const circ = {}; circ.self = circ;
    const reqCirc = new Request("https://example.test/");
    reqCirc.cf = circ;
    await withV2((_op, _id, input) => {
      assert.equal(decodeFetchEv(input).cfJson, "");
      return stepReply(5, (w) => w.bool(false)); // Done -> 204
    }, {}, async (w) => {
      const res = await w.fetch(reqCirc);
      assert.equal(res.status, 204);
    });

    // HEAD / 204 / 304 strip body.
    await withV2(() => replyText(200, "payload"), {}, async (w) => {
      const r = await w.fetch(new Request("https://example.test/", { method: "HEAD" }));
      assert.equal(r.status, 200);
      assert.equal(await r.text(), "");
    });
    for (const code of [204, 205, 304]) {
      await withV2(() => replyText(code, "ignored"), {}, async (w) => {
        const r = await w.fetch(new Request("https://example.test/"));
        assert.equal(r.status, code);
        assert.equal(await r.text(), "");
      });
    }

    // WK_READ overflow (> 8192 bytes).
    const big = new Uint8Array(20_000);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    await withV2(() => stepReply(1, (w) => w.u16(200).pairs([]).bytes(big)), {}, async (w, stub) => {
      const r = await w.fetch(new Request("https://example.test/big"));
      assert.deepEqual(new Uint8Array(await r.arrayBuffer()), big);
      assert.equal(stub.reads, 1);
    });

    // EnvGet, Now, Sleep, RandomUuid.
    const envOut = await oneCall(stepCall(3, (w) => w.strs(["A", "OBJ", "NOPE"])), { env: { A: "1", OBJ: {} } });
    assert.deepEqual(envOut, [["A", "1"], ["OBJ", null], ["NOPE", null]]);
    const nowOut = await oneCall(stepCall(6));
    assert.equal(typeof nowOut, "bigint");
    const sleepOut = await oneCall(stepCall(5, (w) => w.u32(5)));
    assert.ok(sleepOut >= nowOut);
    const uuidOut = await oneCall(stepCall(7));
    assert.match(uuidOut, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    // Asset with path_override + immutable + noindex.
    let assetUrl = "";
    await withV2(() => stepReply(2, (w) => w.str("/assets/app.js").pairs([["x-a", "1"]]).bool(true).bool(true)), {}, async (w) => {
      const r = await w.fetch(new Request("https://example.test/alias?v=2"), {
        ASSETS: {
          async fetch(ar) {
            assetUrl = ar.url;
            return new Response("ok", { status: 200, headers: { "content-type": "application/javascript" } });
          },
        },
      });
      assert.equal(assetUrl, "https://example.test/assets/app.js?v=2");
      assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.equal(r.headers.get("x-robots-tag"), "noindex, nofollow");
      assert.equal(r.headers.get("x-a"), "1");
    });

    // Asset after body consumed on POST (no pathOverride) rebuilds Request without body.
    let seenAssetReq = null;
    await withV2((op) => {
      if (op === 1) return stepCall(1, (w) => w.u32(64));
      return stepReply(2, (w) => w.str("").pairs([]).bool(false).bool(false));
    }, {}, async (w) => {
      const orig = new Request("https://example.test/form", { method: "POST", headers: { "x-k": "v" }, body: "hello" });
      const r = await w.fetch(orig, {
        ASSETS: {
          async fetch(ar) {
            seenAssetReq = ar;
            if (ar.bodyUsed) throw new TypeError("Body already used");
            return new Response("asset-ok", { status: 200 });
          },
        },
      });
      assert.equal(await r.text(), "asset-ok");
      assert.notEqual(seenAssetReq, orig);
      assert.equal(seenAssetReq.method, "POST");
      assert.equal(seenAssetReq.headers.get("x-k"), "v");
      assert.equal(seenAssetReq.body, null);
      assert.equal(seenAssetReq.bodyUsed, false);
    });

    // Reply.Http sets encodeBody: "manual" iff content-encoding is present.
    {
      const OrigResponse = globalThis.Response;
      const seenEncode = [];
      globalThis.Response = class extends OrigResponse {
        constructor(body, init) {
          if (init && "encodeBody" in init) seenEncode.push(init.encodeBody);
          super(body, init);
        }
      };
      try {
        await withV2(() => replyText(200, "gz", [["content-encoding", "gzip"]]), {}, async (w) => {
          await w.fetch(new Request("https://example.test/gz"));
        });
        await withV2(() => replyText(200, "plain"), {}, async (w) => {
          await w.fetch(new Request("https://example.test/plain"));
        });
      } finally {
        globalThis.Response = OrigResponse;
      }
      assert.deepEqual(seenEncode, ["manual", "automatic"]);
    }

    // Proxy streams unconsumed request.body.
    const origFetch = globalThis.fetch;
    let proxiedBody = "";
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "https://origin.test/up");
      proxiedBody = await new Response(init.body).text();
      return new Response("from-origin", { status: 201 });
    };
    try {
      await withV2(() => stepReply(3, (w) => w.str("https://origin.test/up").str("POST").pairs([["x-u", "1"]]).pairs([["x-r", "2"]])), {}, async (w) => {
        const r = await w.fetch(new Request("https://example.test/p", { method: "POST", body: "streamed-body" }));
        assert.equal(r.status, 201);
        assert.equal(r.headers.get("x-r"), "2");
        assert.equal(await r.text(), "from-origin");
        assert.equal(proxiedBody, "streamed-body");
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    // maxSteps exceeded closes handle.
    await withV2(() => stepCall(6), { maxSteps: 2 }, async (w, stub) => {
      await assert.rejects(() => w.fetch(new Request("https://example.test/")), /exceeded maxSteps \(2\)/);
      assert.equal(stub.closed.length, 1);
    });

    // WasmAllocError -> 503.
    const origInst = WebAssembly.instantiate;
    WebAssembly.instantiate = async () => ({
      exports: { memory: new WebAssembly.Memory({ initial: 1 }), stelc_alloc: () => 0, stelc_free() {}, bw_worker_call: () => 1n },
    });
    try {
      const w = createWorker(EMPTY_MOD);
      const r = await w.fetch(new Request("https://example.test/"));
      assert.equal(r.status, 503);
    } finally {
      WebAssembly.instantiate = origInst;
    }
  }

  // 7. ReadBody (binary, TooLarge, AlreadyUsed) and ReadFormData + R2PutBlob.
  {
    const bin = new Uint8Array([0, 1, 127, 128, 255]);
    const outs = [];
    await withV2((op, _id, input) => {
      if (op === 1) return stepCall(1, (w) => w.u32(16));
      outs.push(decodeOutcome(input));
      if (outs.length === 1) return stepCall(1, (w) => w.u32(16)); // second read -> AlreadyUsed
      return replyText(200, "ok");
    }, {}, async (w) => {
      await w.fetch(new Request("https://example.test/b", { method: "POST", body: bin }));
    });
    assert.equal(outs[0].ok, true);
    assert.deepEqual(outs[0].v, bin);
    assert.deepEqual(outs[1], { ok: false, err: "AlreadyUsed" });

    const tooBig = await oneCall(stepCall(1, (w) => w.u32(3)), {
      request: new Request("https://example.test/b", { method: "POST", body: "abcd" }),
    });
    assert.deepEqual(tooBig, { ok: false, err: "TooLarge" });

    // ReadFormData + R2PutBlob (and handle does not leak into next request).
    const fd = new FormData();
    fd.append("title", "hello");
    fd.append("file", new File([new Uint8Array([10, 20, 30, 40])], "doc.bin", { type: "application/octet-stream" }));
    let savedBlob = null;
    let savedHandle = 0;
    const bucket = {
      async put(key, val, opts) {
        savedBlob = { key, bytes: new Uint8Array(await val.arrayBuffer()), opts };
        return { key, size: savedBlob.bytes.length, etag: "e1", httpEtag: '"e1"', uploaded: new Date(1000), httpMetadata: opts.httpMetadata };
      },
    };
    let step = 0;
    await withV2((op, _id, input) => {
      if (op === 1) { step = 1; return stepCall(2, (w) => w.u64(10_000n)); }
      const o = decodeOutcome(input);
      if (step === 1) {
        assert.equal(o.ok, true);
        assert.deepEqual(o.v.fields, [["title", "hello"]]);
        assert.equal(o.v.files.length, 1);
        assert.equal(o.v.files[0].name, "doc.bin");
        assert.equal(o.v.files[0].size, 4n);
        savedHandle = o.v.files[0].handle;
        step = 2;
        return stepCall(14, (w) => w.str("B").str("uploads/doc.bin").u32(savedHandle).r2PutOpts({ contentType: "application/octet-stream" }));
      }
      assert.equal(o.ok, true);
      assert.equal(o.v.key, "uploads/doc.bin");
      return replyText(200, "uploaded");
    }, {}, async (w) => {
      const r = await w.fetch(new Request("https://example.test/up", { method: "POST", body: fd }), { B: bucket });
      assert.equal(await r.text(), "uploaded");
    });
    assert.deepEqual([...savedBlob.bytes], [10, 20, 30, 40]);

    // Stale handle in a separate request fails cleanly.
    const stale = await oneCall(stepCall(14, (w) => w.str("B").str("x").u32(savedHandle).r2PutOpts()), { env: { B: bucket } });
    assert.deepEqual(stale, { ok: false, err: "unknown_blob_handle" });

    // ReadFormData content-length guard.
    const fdBig = await oneCall(stepCall(2, (w) => w.u64(5n)), {
      request: new Request("https://example.test/up", { method: "POST", headers: { "content-length": "100" }, body: "x" }),
    });
    assert.deepEqual(fdBig, { ok: false, err: "TooLarge" });

    // ReadFormData streaming guard without content-length stops before buffering full stream.
    let fdPulls = 0;
    let fdCancelled = false;
    const hugeFormStream = new ReadableStream({
      pull(ctl) {
        fdPulls++;
        if (fdPulls > 10) { ctl.close(); return; }
        ctl.enqueue(new Uint8Array(64).fill(0x61));
      },
      cancel() { fdCancelled = true; },
    }, { highWaterMark: 0 });
    const fdStreamBig = await oneCall(stepCall(2, (w) => w.u64(100n)), {
      request: new Request("https://example.test/up", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: hugeFormStream,
        duplex: "half",
      }),
    });
    assert.deepEqual(fdStreamBig, { ok: false, err: "TooLarge" });
    assert.ok(fdPulls <= 3, `expected bounded pulls, got ${fdPulls}`);
    assert.equal(fdCancelled, true);

    // ReadFormData with maxBytes > Number.MAX_SAFE_INTEGER clamps safely.
    const fdHugeCap = await oneCall(stepCall(2, (w) => w.u64(18446744073709551615n)), {
      request: new Request("https://example.test/up", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "a=1&b=2",
      }),
    });
    assert.deepEqual(fdHugeCap, { ok: true, v: { fields: [["a", "1"], ["b", "2"]], files: [] } });
  }

  // 8. Fetch binary + cacheTtlS + timeout + maxBytes.
  {
    const origFetch = globalThis.fetch;
    try {
      let lastCf = "unset";
      globalThis.fetch = async (url, init) => {
        if (url.endsWith("/slow")) {
          return new Promise((_res, rej) => {
            init.signal.addEventListener("abort", () => rej(init.signal.reason || new Error("aborted")));
          });
        }
        lastCf = init.cf;
        if (init.method === "POST") {
          assert.deepEqual([...init.body], [9, 0, 8]);
          return new Response(new Uint8Array([0xff, 0x00, 0x7f]), { status: 201, headers: { "x-up": "yes" } });
        }
        return new Response("ok", { status: 200 });
      };
      const ok = await oneCall(stepCall(4, (w) =>
        w.str("POST").str("https://up.test/bin").pairs([["x-in", "1"]]).bytes(new Uint8Array([9, 0, 8])).u32(1000).u32(100).u32(60)));
      assert.equal(ok.status, 201);
      assert.equal(lastCf, undefined);
      assert.deepEqual([...ok.body], [0xff, 0x00, 0x7f]);
      assert.equal(ok.error, "");

      for (const m of ["GET", "HEAD"]) {
        await oneCall(stepCall(4, (w) =>
          w.str(m).str("https://up.test/pub").pairs([["accept", "text/plain"]]).bytes(new Uint8Array(0)).u32(1000).u32(100).u32(60)));
        assert.deepEqual(lastCf, { cacheTtl: 60 });
        for (const hdr of ["Authorization", "Cookie", "Proxy-Authorization", "X-Api-Key"]) {
          await oneCall(stepCall(4, (w) =>
            w.str(m).str("https://up.test/priv").pairs([[hdr, "secret"]]).bytes(new Uint8Array(0)).u32(1000).u32(100).u32(60)));
          assert.equal(lastCf, undefined, `${m} with ${hdr} must not set init.cf`);
        }
      }

      const to = await oneCall(stepCall(4, (w) =>
        w.str("GET").str("https://up.test/slow").pairs([]).bytes(new Uint8Array(0)).u32(20).u32(0).u32(0)));
      assert.equal(to.status, 0);
      assert.ok(to.error.length > 0);

      const big = await oneCall(stepCall(4, (w) =>
        w.str("POST").str("https://up.test/bin").pairs([]).bytes(new Uint8Array([9, 0, 8])).u32(1000).u32(2).u32(60)));
      assert.equal(big.status, 0);
      assert.match(big.error, /too large/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // 9. D1 run / first / all / batch / error + unsafe i64 & Blob binding.
  {
    const seen = [];
    const db = {
      prepare(sql) {
        const st = {
          sql,
          args: [],
          bind(...a) { st.args = a; return st; },
          async run() { seen.push(st); if (sql === "BOOM") throw new Error("sql fail"); return { success: true, meta: { changes: 3, last_row_id: 42 } }; },
          async first() { seen.push(st); return sql === "NONE" ? null : { id: 1, name: "a" }; },
          async all() { seen.push(st); return { success: true, results: [{ id: 1 }, { id: 2 }], meta: { changes: 0, last_row_id: 0 } }; },
        };
        return st;
      },
      async batch(stmts) {
        if (stmts[0].sql === "BOOM") throw new Error("batch fail");
        return stmts.map((s) => s.sql === "INS"
          ? { success: true, results: [], meta: { changes: 1, last_row_id: 9 } }
          : { success: true, results: [{ k: "v" }], meta: { changes: 0, last_row_id: 0 } });
      },
    };
    const rRun = await oneCall(stepCall(8, (w) => w.str("DB").d1Stmt({
      sql: "INS",
      params: [null, { t: "i", v: 7n }, { t: "i", v: 9007199254740999n }, { t: "f", v: 2.5 }, { t: "s", v: "hi" }, { t: "b", v: new Uint8Array([1, 2]) }],
      mode: 0,
    })), { env: { DB: db } });
    assert.deepEqual(rRun, { ok: true, changes: 3n, lastRowId: 42n, rowsJson: "", error: "" });
    assert.equal(seen[0].args[0], null);
    assert.equal(seen[0].args[1], 7);
    assert.equal(seen[0].args[2], "9007199254740999");
    assert.equal(seen[0].args[3], 2.5);
    assert.equal(seen[0].args[4], "hi");
    assert.deepEqual([...seen[0].args[5]], [1, 2]);

    // Leading U+FEFF BOM is preserved in BinReader.str().
    await oneCall(stepCall(8, (w) => w.str("DB").d1Stmt({
      sql: "INS",
      params: [{ t: "s", v: "\uFEFFbom-text" }],
      mode: 0,
    })), { env: { DB: db } });
    assert.equal(seen[1].args[0], "\uFEFFbom-text");

    const rFirst = await oneCall(stepCall(8, (w) => w.str("DB").d1Stmt({ sql: "ONE", mode: 1 })), { env: { DB: db } });
    assert.equal(rFirst.rowsJson, '{"id":1,"name":"a"}');
    const rNone = await oneCall(stepCall(8, (w) => w.str("DB").d1Stmt({ sql: "NONE", mode: 1 })), { env: { DB: db } });
    assert.equal(rNone.rowsJson, "");
    const rAll = await oneCall(stepCall(8, (w) => w.str("DB").d1Stmt({ sql: "ALL", mode: 2 })), { env: { DB: db } });
    assert.equal(rAll.rowsJson, '[{"id":1},{"id":2}]');
    const rErr = await oneCall(stepCall(8, (w) => w.str("DB").d1Stmt({ sql: "BOOM", mode: 0 })), { env: { DB: db } });
    assert.equal(rErr.ok, false);
    assert.equal(rErr.error, "sql fail");

    const rBatch = await oneCall(stepCall(9, (w) => w.str("DB").u32(3)
      .d1Stmt({ sql: "INS", mode: 0 }).d1Stmt({ sql: "SEL", mode: 1 }).d1Stmt({ sql: "SEL", mode: 2 })), { env: { DB: db } });
    assert.equal(rBatch.length, 3);
    assert.equal(rBatch[0].rowsJson, "");
    assert.equal(rBatch[0].lastRowId, 9n);
    assert.equal(rBatch[1].rowsJson, '{"k":"v"}');
    assert.equal(rBatch[2].rowsJson, '[{"k":"v"}]');

    const rBatchErr = await oneCall(stepCall(9, (w) => w.str("DB").u32(2)
      .d1Stmt({ sql: "BOOM", mode: 0 }).d1Stmt({ sql: "SEL", mode: 2 })), { env: { DB: db } });
    assert.equal(rBatchErr.length, 2);
    assert.equal(rBatchErr[0].ok, false);
    assert.equal(rBatchErr[1].error, "batch fail");
  }

  // 10. R2 operations + multipart + zero-copy R2PutRequest + R2Stream (200/206/304/412/416/404/HEAD/cache).
  {
    const store = new Map();
    const mpStore = new Map();
    const deletes = [];
    let lastPutWasStream = false;
    let headCancelled = false;
    const toU8 = async (v) => {
      if (v instanceof Uint8Array) return v.slice();
      return new Uint8Array(await new Response(v).arrayBuffer());
    };
    const mkMeta = (key, rec) => ({
      key, size: rec.data.length, etag: rec.etag, httpEtag: `"${rec.etag}"`,
      uploaded: new Date(1_700_000_000_000), httpMetadata: rec.hm || {}, customMetadata: rec.cm || {},
    });
    const mkStream = (bytes) => new ReadableStream({
      start(c) { c.enqueue(bytes.slice()); c.close(); },
      cancel() { headCancelled = true; },
    });
    const B = {
      async put(key, val, opts = {}) {
        lastPutWasStream = val && typeof val.getReader === "function";
        if (opts.onlyIf?.etagDoesNotMatch === "*" && store.has(key)) return null;
        const data = await toU8(val);
        const rec = { data, etag: `e${data.length}`, hm: opts.httpMetadata, cm: opts.customMetadata };
        store.set(key, rec);
        return mkMeta(key, rec);
      },
      async head(key) { const r = store.get(key); return r ? mkMeta(key, r) : null; },
      async get(key, opts = {}) {
        const r = store.get(key);
        if (!r) return null;
        const meta = mkMeta(key, r);
        if (opts.onlyIf) {
          const inm = opts.onlyIf.get("if-none-match");
          if (inm && inm === meta.httpEtag) return meta; // metadata-only
          const im = opts.onlyIf.get("if-match");
          if (im && im !== meta.httpEtag) return meta; // metadata-only
        }
        if (opts.range) {
          const rh = opts.range.get("range");
          if (rh === "bytes=2-5") {
            const slice = r.data.slice(2, 6);
            return { ...meta, range: { offset: 2, length: 4 }, body: mkStream(slice), async arrayBuffer() { return slice.buffer; } };
          }
          if (rh === "bytes=-3") {
            const slice = r.data.slice(-3);
            return { ...meta, range: { suffix: 3 }, body: mkStream(slice), async arrayBuffer() { return slice.buffer; } };
          }
          if (rh === "bytes=999-") {
            return { ...meta, range: { offset: 999 }, body: mkStream(new Uint8Array(0)) };
          }
          if (rh === "bytes=500-") {
            throw new Error("get: The requested range is not satisfiable. (10039)");
          }
          if (rh === "bytes=501-") {
            store.delete(key);
            throw new Error("get: The requested range is not satisfiable. (10039)");
          }
          if (rh === "bytes=502-") {
            throw new Error("get: internal failure (10001)");
          }
        }
        return { ...meta, body: mkStream(r.data), async arrayBuffer() { return r.data.slice().buffer; } };
      },
      async delete(k) {
        deletes.push(k);
        for (const x of Array.isArray(k) ? k : [k]) store.delete(x);
      },
      async list(opts) {
        const objs = [...store.entries()].filter(([k]) => !opts.prefix || k.startsWith(opts.prefix)).map(([k, r]) => mkMeta(k, r));
        return { objects: objs, truncated: false, cursor: "", delimitedPrefixes: opts.delimiter ? ["p/"] : [] };
      },
      async createMultipartUpload(key, opts) {
        mpStore.set("u1", { key, opts, parts: new Map(), aborted: false });
        return { uploadId: "u1" };
      },
      resumeMultipartUpload(key, uploadId) {
        const mp = mpStore.get(uploadId);
        return {
          async uploadPart(num, val) {
            assert.equal(typeof val.getReader, "function", "multipart uploadPart should receive stream");
            const data = await toU8(val);
            mp.parts.set(num, data);
            return { etag: `p${num}` };
          },
          async complete(parts) {
            const chunks = parts.map((p) => mp.parts.get(p.partNumber));
            const total = chunks.reduce((a, c) => a + c.length, 0);
            const all = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { all.set(c, off); off += c.length; }
            return B.put(key, all, mp.opts);
          },
          async abort() { mp.aborted = true; },
        };
      },
    };

    const put1 = await oneCall(stepCall(12, (w) => w.str("B").str("a.txt").bytes(te.encode("0123456789")).r2PutOpts({ contentType: "text/plain", custom: [["k", "v"]] })), { env: { B } });
    assert.equal(put1.ok, true);
    assert.equal(put1.v.size, 10n);
    assert.deepEqual(put1.v.custom, [["k", "v"]]);

    // onlyIf precondition failure -> Ok(null).
    const putDup = await oneCall(stepCall(12, (w) => w.str("B").str("a.txt").bytes(te.encode("x")).r2PutOpts({ etagDoesNotMatch: "*" })), { env: { B } });
    assert.deepEqual(putDup, { ok: true, v: null });

    const head1 = await oneCall(stepCall(11, (w) => w.str("B").str("a.txt")), { env: { B } });
    assert.equal(head1.v.httpEtag, '"e10"');
    const get1 = await oneCall(stepCall(10, (w) => w.str("B").str("a.txt").u32(100)), { env: { B } });
    assert.equal(td.decode(get1.v.body), "0123456789");
    const getBig = await oneCall(stepCall(10, (w) => w.str("B").str("a.txt").u32(4)), { env: { B } });
    assert.deepEqual(getBig, { ok: false, err: "too_large" });

    // Zero-copy R2PutRequest + too_large.
    const putReq = await oneCall(stepCall(13, (w) => w.str("B").str("req.bin").u64(100n).r2PutOpts()), {
      request: new Request("https://example.test/u", { method: "PUT", headers: { "content-length": "5" }, body: "hello" }),
      env: { B },
    });
    assert.equal(putReq.ok, true);
    assert.equal(putReq.v.size, 5n);
    assert.equal(lastPutWasStream, true);
    const putReqBig = await oneCall(stepCall(13, (w) => w.str("B").str("req2.bin").u64(2n).r2PutOpts()), {
      request: new Request("https://example.test/u", { method: "PUT", headers: { "content-length": "5" }, body: "hello" }),
      env: { B },
    });
    assert.deepEqual(putReqBig, { ok: false, err: "too_large" });
    const putReqNoLen = await oneCall(stepCall(13, (w) => w.str("B").str("req3.bin").u64(100n).r2PutOpts()), {
      request: new Request("https://example.test/u", { method: "PUT", body: mkStream(te.encode("hello")), duplex: "half" }),
      env: { B },
    });
    assert.deepEqual(putReqNoLen, { ok: false, err: "length_required" });
    const putReqBadLen = await oneCall(stepCall(13, (w) => w.str("B").str("req4.bin").u64(100n).r2PutOpts()), {
      request: new Request("https://example.test/u", { method: "PUT", headers: { "content-length": "abc" }, body: mkStream(te.encode("hello")), duplex: "half" }),
      env: { B },
    });
    assert.deepEqual(putReqBadLen, { ok: false, err: "length_required" });
    const putReqEmpty = await oneCall(stepCall(13, (w) => w.str("B").str("empty.bin").u64(100n).r2PutOpts()), {
      request: new Request("https://example.test/u", { method: "PUT" }),
      env: { B },
    });
    assert.equal(putReqEmpty.ok, true);
    assert.equal(putReqEmpty.v.size, 0n);

    // Leading U+FEFF BOM preserved in R2 key.
    const bomPut = await oneCall(stepCall(12, (w) => w.str("B").str("\uFEFFkey.txt").bytes(te.encode("b")).r2PutOpts()), { env: { B } });
    assert.equal(bomPut.ok, true);
    assert.equal(store.has("\uFEFFkey.txt"), true);
    store.delete("\uFEFFkey.txt");

    // Copy + Sha256 + List + Delete.
    const cp = await oneCall(stepCall(15, (w) => w.str("B").str("a.txt").str("p/copy.txt").r2PutOpts()), { env: { B } });
    assert.equal(cp.v.size, 10n);
    const hash = await oneCall(stepCall(16, (w) => w.str("B").str("a.txt")), { env: { B } });
    assert.deepEqual(hash, { ok: true, v: await sha256Hex("0123456789") });
    const list = await oneCall(stepCall(18, (w) => w.str("B").str("p/").str("").u32(10).str("/")), { env: { B } });
    assert.equal(list.v.objects.length, 1);
    assert.deepEqual(list.v.delimitedPrefixes, ["p/"]);
    await oneCall(stepCall(17, (w) => w.str("B").strs(["p/copy.txt"])), { env: { B } });
    await oneCall(stepCall(17, (w) => w.str("B").strs(["req.bin", "nope"])), { env: { B } });
    assert.equal(deletes[0], "p/copy.txt");
    assert.deepEqual(deletes[1], ["req.bin", "nope"]);

    // Multipart create / uploadPart / complete / abort.
    const mpc = await oneCall(stepCall(19, (w) => w.str("B").str("mp.bin").r2PutOpts()), { env: { B } });
    assert.deepEqual(mpc, { ok: true, v: "u1" });
    const mppNoLen = await oneCall(stepCall(20, (w) => w.str("B").str("mp.bin").str("u1").u32(1).u64(100n)), {
      request: new Request("https://example.test/mp", { method: "PUT", body: mkStream(te.encode("part1")), duplex: "half" }),
      env: { B },
    });
    assert.deepEqual(mppNoLen, { ok: false, err: "length_required" });
    const mpp = await oneCall(stepCall(20, (w) => w.str("B").str("mp.bin").str("u1").u32(1).u64(100n)), {
      request: new Request("https://example.test/mp", { method: "PUT", headers: { "content-length": "5" }, body: "part1" }),
      env: { B },
    });
    assert.deepEqual(mpp, { ok: true, v: "p1" });
    const mpDone = await oneCall(stepCall(21, (w) => w.str("B").str("mp.bin").str("u1").u32(1).u32(1).str("p1")), { env: { B } });
    assert.equal(mpDone.v.size, 5n);
    const mpAbort = await oneCall(stepCall(22, (w) => w.str("B").str("mp.bin").str("u1")), { env: { B } });
    assert.deepEqual(mpAbort, { ok: true });
    assert.equal(mpStore.get("u1").aborted, true);

    // R2Stream: 200 (+ cache put/hit), 206, 416, 304, 412, 404, HEAD.
    const r2Reply = (key, opts = {}) => stepReply(4, (w) =>
      w.str("B").str(key).pairs(opts.headers || [])
        .bool(opts.range ?? true).bool(opts.cond ?? true)
        .str(opts.cacheKey || "").u64(opts.maxCache ?? 0n).u16(opts.nf ?? 404));
    const origCaches = globalThis.caches;
    const mc = makeMockCaches();
    globalThis.caches = mc.api;
    try {
      const waits = [];
      const ctx = { waitUntil: (p) => waits.push(p) };
      await withV2(() => r2Reply("a.txt", { cacheKey: "https://cache.test/a.txt", maxCache: 100n, headers: [["x-c", "1"]] }), {}, async (w) => {
        const r200 = await w.fetch(new Request("https://example.test/a"), { B }, ctx);
        assert.equal(r200.status, 200);
        assert.equal(r200.headers.get("etag"), '"e10"');
        assert.equal(r200.headers.get("accept-ranges"), "bytes");
        assert.equal(r200.headers.get("content-length"), "10");
        assert.equal(r200.headers.get("x-c"), "1");
        assert.equal(await r200.text(), "0123456789");
        await Promise.all(waits);
        assert.equal(mc.puts, 1);

        // Cache hit on second GET.
        const rHit = await w.fetch(new Request("https://example.test/a"), { B }, ctx);
        assert.equal(rHit.status, 200);
        assert.equal(await rHit.text(), "0123456789");
      });

      await withV2(() => r2Reply("a.txt"), {}, async (w) => {
        const r206 = await w.fetch(new Request("https://example.test/a", { headers: { range: "bytes=2-5" } }), { B });
        assert.equal(r206.status, 206);
        assert.equal(r206.headers.get("content-range"), "bytes 2-5/10");
        assert.equal(r206.headers.get("content-length"), "4");
        assert.equal(await r206.text(), "2345");

        const rSuf = await w.fetch(new Request("https://example.test/a", { headers: { range: "bytes=-3" } }), { B });
        assert.equal(rSuf.status, 206);
        assert.equal(rSuf.headers.get("content-range"), "bytes 7-9/10");
        assert.equal(await rSuf.text(), "789");

        const r416 = await w.fetch(new Request("https://example.test/a", { headers: { range: "bytes=999-" } }), { B });
        assert.equal(r416.status, 416);
        assert.equal(r416.headers.get("content-range"), "bytes */10");

        const r304 = await w.fetch(new Request("https://example.test/a", { headers: { "if-none-match": '"e10"' } }), { B });
        assert.equal(r304.status, 304);
        assert.equal(r304.headers.get("etag"), '"e10"');

        const r412 = await w.fetch(new Request("https://example.test/a", { headers: { "if-match": '"wrong"' } }), { B });
        assert.equal(r412.status, 412);

        headCancelled = false;
        const rHead = await w.fetch(new Request("https://example.test/a", { method: "HEAD" }), { B });
        assert.equal(rHead.status, 200);
        assert.equal(await rHead.text(), "");
        assert.equal(headCancelled, true);
      });

      // Cache hit overlays current opts.headers and preserves status.
      await withV2(() => r2Reply("a.txt", { cacheKey: "https://cache.test/a.txt", maxCache: 100n, headers: [["x-c", "2"], ["x-new", "yes"]] }), {}, async (w) => {
        const rHit2 = await w.fetch(new Request("https://example.test/a"), { B }, ctx);
        assert.equal(rHit2.status, 200);
        assert.equal(rHit2.headers.get("x-c"), "2");
        assert.equal(rHit2.headers.get("x-new"), "yes");
        assert.equal(rHit2.headers.get("etag"), '"e10"');
        assert.equal(await rHit2.text(), "0123456789");
      });

      // Cache match only forwards range when hasRange, and conditionals when forwardConditional.
      mc.matchedHeaders.length = 0;
      await withV2(() => r2Reply("a.txt", { cacheKey: "https://cache.test/a.txt", range: false, cond: false }), {}, async (w) => {
        await w.fetch(new Request("https://example.test/a", {
          headers: { range: "bytes=2-5", "if-none-match": '"e10"', "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT" },
        }), { B });
      });
      assert.equal(mc.matchedHeaders[0].has("range"), false);
      assert.equal(mc.matchedHeaders[0].has("if-none-match"), false);
      assert.equal(mc.matchedHeaders[0].has("if-modified-since"), false);

      mc.matchedHeaders.length = 0;
      await withV2(() => r2Reply("a.txt", { cacheKey: "https://cache.test/a.txt", range: true, cond: true }), {}, async (w) => {
        const rHeadRange = await w.fetch(new Request("https://example.test/a", {
          method: "HEAD",
          headers: { range: "bytes=2-5", "if-none-match": '"e10"' },
        }), { B });
        assert.equal(rHeadRange.status, 200);
      });
      assert.equal(mc.matchedHeaders[0].has("range"), false);
      assert.equal(mc.matchedHeaders[0].get("if-none-match"), '"e10"');

      // Invalid / non-absolute cacheKey disables caching instead of throwing on cache.put.
      const putsBefore = mc.puts;
      for (const badKey of ["/relative/a.txt", "not a url"]) {
        await withV2(() => r2Reply("a.txt", { cacheKey: badKey, maxCache: 100n }), {}, async (w) => {
          const r = await w.fetch(new Request("https://example.test/a"), { B }, ctx);
          assert.equal(r.status, 200);
          assert.equal(await r.text(), "0123456789");
        });
      }
      assert.equal(mc.puts, putsBefore);

      // If-Range and HEAD+Range return full 200 (not 206).
      await withV2(() => r2Reply("a.txt"), {}, async (w) => {
        const rIfRange = await w.fetch(new Request("https://example.test/a", {
          headers: { range: "bytes=2-5", "if-range": '"e10"' },
        }), { B });
        assert.equal(rIfRange.status, 200);
        assert.equal(await rIfRange.text(), "0123456789");

        const rHeadR = await w.fetch(new Request("https://example.test/a", {
          method: "HEAD",
          headers: { range: "bytes=2-5" },
        }), { B });
        assert.equal(rHeadR.status, 200);
        assert.equal(rHeadR.headers.get("content-length"), "10");
        assert.equal(rHeadR.headers.has("content-range"), false);
      });

      // Error-safe headers on 404 / 412 / 416 (fallback and throwing (10039)).
      const noisyHeaders = [
        ["cache-control", "public, max-age=31536000"],
        ["etag", '"caller"'],
        ["last-modified", "Wed, 21 Oct 2015 07:28:00 GMT"],
        ["content-type", "application/octet-stream"],
        ["content-encoding", "gzip"],
        ["content-disposition", "attachment"],
        ["x-keep", "ok"],
      ];
      const assertErrHeaders = (res, expectRange = null) => {
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(res.headers.has("etag"), false);
        assert.equal(res.headers.has("last-modified"), false);
        assert.equal(res.headers.has("content-type"), false);
        assert.equal(res.headers.has("content-encoding"), false);
        assert.equal(res.headers.has("content-disposition"), false);
        assert.equal(res.headers.get("x-keep"), "ok");
        assert.equal(res.headers.get("content-range"), expectRange);
      };

      await withV2(() => r2Reply("missing.txt", { nf: 404, headers: noisyHeaders }), {}, async (w) => {
        const r404 = await w.fetch(new Request("https://example.test/m"), { B });
        assert.equal(r404.status, 404);
        assertErrHeaders(r404);
      });

      await withV2(() => r2Reply("a.txt", { headers: noisyHeaders }), {}, async (w) => {
        const r412 = await w.fetch(new Request("https://example.test/a", { headers: { "if-match": '"wrong"' } }), { B });
        assert.equal(r412.status, 412);
        assertErrHeaders(r412);

        const r416Fallback = await w.fetch(new Request("https://example.test/a", { headers: { range: "bytes=999-" } }), { B });
        assert.equal(r416Fallback.status, 416);
        assertErrHeaders(r416Fallback, "bytes */10");

        const r416Throw = await w.fetch(new Request("https://example.test/a", { headers: { range: "bytes=500-" } }), { B });
        assert.equal(r416Throw.status, 416);
        assertErrHeaders(r416Throw, "bytes */10");

        await assert.rejects(
          () => w.fetch(new Request("https://example.test/a", { headers: { range: "bytes=502-" } }), { B }),
          /10001/,
        );
      });

      // (10039) when head() returns null -> notFoundStatus with error-safe headers.
      store.set("vanish.txt", { data: te.encode("abc"), etag: "ev", hm: {} });
      await withV2(() => r2Reply("vanish.txt", { nf: 410, headers: noisyHeaders }), {}, async (w) => {
        const r410 = await w.fetch(new Request("https://example.test/v", { headers: { range: "bytes=501-" } }), { B });
        assert.equal(r410.status, 410);
        assertErrHeaders(r410);
      });

      // 304 preserves obj.httpMetadata.cacheControl unless caller overrides it.
      store.set("cc.txt", { data: te.encode("abc"), etag: "ecc", hm: { cacheControl: "public, max-age=120" } });
      await withV2(() => r2Reply("cc.txt"), {}, async (w) => {
        const r304 = await w.fetch(new Request("https://example.test/cc", { headers: { "if-none-match": '"ecc"' } }), { B });
        assert.equal(r304.status, 304);
        assert.equal(r304.headers.get("cache-control"), "public, max-age=120");
      });
      await withV2(() => r2Reply("cc.txt", { headers: [["cache-control", "private, max-age=5"]] }), {}, async (w) => {
        const r304 = await w.fetch(new Request("https://example.test/cc", { headers: { "if-none-match": '"ecc"' } }), { B });
        assert.equal(r304.status, 304);
        assert.equal(r304.headers.get("cache-control"), "private, max-age=5");
      });

      // R2Stream sets encodeBody: "manual" for pre-compressed content-encoding (origin and cache hit).
      store.set("gz.txt", { data: te.encode("gzdata"), etag: "egz", hm: { contentEncoding: "gzip", contentType: "text/plain" } });
      {
        const OrigResponse = globalThis.Response;
        const seenEncode = [];
        globalThis.Response = class extends OrigResponse {
          constructor(body, init) {
            if (init && "encodeBody" in init) seenEncode.push(init.encodeBody);
            super(body, init);
          }
        };
        try {
          const gzWaits = [];
          await withV2(() => r2Reply("gz.txt", { cacheKey: "https://cache.test/gz.txt", maxCache: 100n }), {}, async (w) => {
            const r1 = await w.fetch(new Request("https://example.test/gz"), { B }, { waitUntil: (p) => gzWaits.push(p) });
            await r1.text();
            await Promise.all(gzWaits);
            const r2 = await w.fetch(new Request("https://example.test/gz"), { B });
            await r2.text();
          });
          await withV2(() => r2Reply("a.txt"), {}, async (w) => {
            const r3 = await w.fetch(new Request("https://example.test/a"), { B });
            await r3.text();
          });
        } finally {
          globalThis.Response = OrigResponse;
        }
        assert.deepEqual(seenEncode, ["manual", "manual", "manual", "automatic"]);
      }
    } finally {
      if (origCaches === undefined) delete globalThis.caches;
      else globalThis.caches = origCaches;
    }
  }

  // 11. PipelineSend (effect + awaited + missing binding) and Log effect.
  {
    const sent = [];
    const waits = [];
    const PIPE = { async send(recs) { sent.push(recs); } };
    const origLog = console.log;
    const logs = [];
    console.log = (m) => logs.push(m);
    try {
      await withV2(() => replyText(200, "ok", [], [
        { t: "log", level: 0, msg: "hello-log" },
        { t: "pipe", binding: "PIPE", records: ['{"a":1}', '{"a":2}'] },
        { t: "pipe", binding: "ABSENT", records: ['{"x":1}'] },
      ]), {}, async (w) => {
        await w.fetch(new Request("https://example.test/"), { PIPE }, { waitUntil: (p) => waits.push(p) });
      });
      await Promise.all(waits);
      assert.deepEqual(logs, ["hello-log"]);
      assert.deepEqual(sent, [[{ a: 1 }, { a: 2 }]]);
    } finally {
      console.log = origLog;
    }
    const pOk = await oneCall(stepCall(23, (w) => w.str("PIPE").strs(['{"b":3}'])), { env: { PIPE } });
    assert.deepEqual(pOk, { ok: true, v: true });
    const pMiss = await oneCall(stepCall(23, (w) => w.str("NOPE").strs(['{"b":3}'])), { env: {} });
    assert.deepEqual(pMiss, { ok: true, v: false });
  }

  // 12. scheduled() cron + noRetry + v1 throws clear error.
  {
    let seenSched = null;
    let noRetryCalls = 0;
    await withV2((op, _id, input) => {
      if (op === 2) { seenSched = decodeSchedEv(input); return stepCall(6); }
      return stepReply(5, (w) => w.bool(true));
    }, { envKeys: ["MODE"] }, async (w) => {
      await w.scheduled({ cron: "*/10 * * * *", scheduledTime: 1_700_000_000_000, noRetry() { noRetryCalls++; } }, { MODE: "prod" });
    });
    assert.equal(seenSched.cron, "*/10 * * * *");
    assert.equal(seenSched.scheduledTimeMs, 1_700_000_000_000n);
    assert.deepEqual(seenSched.env, [["MODE", "prod"]]);
    assert.equal(noRetryCalls, 1);

    // v1 module rejects scheduled().
    const origInst = WebAssembly.instantiate;
    WebAssembly.instantiate = async () => ({ exports: makeStubExports(() => "REPLY 200\n\nok") });
    try {
      const w = createWorker(EMPTY_MOD);
      await assert.rejects(() => w.scheduled({ cron: "* * * * *" }), /bw_worker_call/);
    } finally {
      WebAssembly.instantiate = origInst;
    }
  }

  // 13. WebCrypto: RS256 JWT (real key, JWKS cache hit, unknown-kid refresh, cooldown, claim/alg/sig rejections),
  //     HMAC-SHA256 sign/verify, SHA-256.
  {
    const kp1 = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const kp2 = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const jwk1 = { ...(await crypto.subtle.exportKey("jwk", kp1.publicKey)), kid: "k1" };
    const jwk2 = { ...(await crypto.subtle.exportKey("jwk", kp2.publicKey)), kid: "k2" };

    const origFetch = globalThis.fetch;
    const origNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    let jwksKeys = [jwk1];
    let jwksFetches = 0;
    const jwksUrl = `https://auth.test/jwks-${encodeURIComponent(modPath)}.json`;
    let jwksHandler = null;
    globalThis.fetch = async (url, init) => {
      assert.equal(init.headers.accept, "application/json");
      assert.equal(init.redirect, "manual");
      assert.ok(init.signal instanceof AbortSignal);
      if (jwksHandler) return jwksHandler(url, init);
      assert.equal(url, jwksUrl);
      jwksFetches++;
      return new Response(JSON.stringify({ keys: jwksKeys }), { status: 200 });
    };
    const verify = (token, opts = {}) => oneCall(stepCall(24, (w) =>
      w.str(token).str(opts.url ?? jwksUrl).str("https://auth.test").str("my-api")
        .u32(opts.skew ?? 60).u32(opts.maxLife ?? 0).u32(opts.ttl ?? 3_600_000).u32(opts.cooldown ?? 60_000)));
    try {
      const nowS = Math.floor(now / 1000);
      const base = { iss: "https://auth.test", aud: "my-api", sub: "u1", iat: nowS, exp: nowS + 300 };
      const tok1 = await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, base);
      const v1 = await verify(tok1);
      assert.equal(v1.ok, true);
      assert.equal(JSON.parse(v1.v).sub, "u1");
      assert.equal(jwksFetches, 1);

      // Cache hit (and array aud).
      const tokArr = await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, aud: ["other", "my-api"] });
      assert.equal((await verify(tokArr)).ok, true);
      assert.equal(jwksFetches, 1);

      // Unknown kid within cooldown does NOT refresh.
      jwksKeys = [jwk1, jwk2];
      const tok2 = await signJwt(kp2.privateKey, { alg: "RS256", kid: "k2" }, base);
      now += 10_000;
      assert.deepEqual(await verify(tok2), { ok: false, err: "unknown_kid" });
      assert.equal(jwksFetches, 1);

      // After cooldown, unknown kid triggers a single refresh and succeeds.
      now += 60_000;
      const v2 = await verify(tok2);
      assert.equal(v2.ok, true);
      assert.equal(jwksFetches, 2);

      // Rejections: expired, bad aud, bad iss, bad alg, bad sig, max_lifetime, nbf, bad UTF-8.
      const curS = Math.floor(now / 1000);
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: curS - 500, exp: curS - 120 })), { ok: false, err: "token_expired" });
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: curS, exp: curS + 300, aud: "wrong" })), { ok: false, err: "invalid_audience" });
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: curS, exp: curS + 300, iss: "https://evil.test" })), { ok: false, err: "invalid_issuer" });
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "HS256", kid: "k1" }, { ...base, iat: curS, exp: curS + 300 })), { ok: false, err: "invalid_alg" });
      assert.deepEqual(await verify(await signJwt(kp2.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: curS, exp: curS + 300 })), { ok: false, err: "invalid_signature" });
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: curS, exp: curS + 300 }), { maxLife: 100 }), { ok: false, err: "token_lifetime_exceeded" });
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: curS, exp: curS + 300, nbf: curS + 200 })), { ok: false, err: "token_not_yet_valid" });
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, new Uint8Array([0xff, 0xfe]))), { ok: false, err: "invalid_json" });

      // Reject crit header (even empty array).
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1", crit: ["exp"] }, { ...base, iat: curS, exp: curS + 300 })), { ok: false, err: "unsupported_crit" });
      assert.deepEqual(await verify(await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1", crit: [] }, { ...base, iat: curS, exp: curS + 300 })), { ok: false, err: "unsupported_crit" });

      // Reject non-https / invalid jwksUrl without fetching.
      const beforeBadUrl = jwksFetches;
      const validTok = await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: curS, exp: curS + 300 });
      for (const bad of ["http://auth.test/jwks.json", "ftp://auth.test/jwks.json", "not-a-url"]) {
        assert.deepEqual(await verify(validTok, { url: bad }), { ok: false, err: "invalid_jwks_url" });
      }
      assert.equal(jwksFetches, beforeBadUrl);

      // JWK use / alg / key_ops validation.
      const tag = encodeURIComponent(modPath);
      const filterUrl = `https://auth.test/filter-${tag}.json`;
      jwksHandler = async () => new Response(JSON.stringify({
        keys: [
          { ...jwk1, kid: "enc", use: "enc" },
          { ...jwk1, kid: "rs384", alg: "RS384" },
          { ...jwk1, kid: "ops-bad", key_ops: ["encrypt"] },
          { ...jwk1, kid: "ops-str", key_ops: "verify" },
          { ...jwk1, kid: "good", use: "sig", alg: "RS256", key_ops: ["verify"] },
        ],
      }), { status: 200 });
      for (const badKid of ["enc", "rs384", "ops-bad", "ops-str"]) {
        const t = await signJwt(kp1.privateKey, { alg: "RS256", kid: badKid }, { ...base, iat: curS, exp: curS + 300 });
        assert.deepEqual(await verify(t, { url: filterUrl }), { ok: false, err: "unknown_kid" });
      }
      const tGood = await signJwt(kp1.privateKey, { alg: "RS256", kid: "good" }, { ...base, iat: curS, exp: curS + 300 });
      assert.equal((await verify(tGood, { url: filterUrl })).ok, true);

      // Oversized JWKS (> 256 KiB) rejected.
      const bigUrl = `https://auth.test/big-${tag}.json`;
      jwksHandler = async () => new Response(new Uint8Array(256 * 1024 + 1).fill(0x20), { status: 200 });
      const rBig = await verify(validTok, { url: bigUrl });
      assert.equal(rBig.ok, false);
      assert.match(rBig.err, /too large/i);

      // Cold failure records lastAttemptAt and enforces cooldown.
      const failUrl = `https://auth.test/fail-${tag}.json`;
      let failCalls = 0;
      let shouldFail = true;
      jwksHandler = async () => {
        failCalls++;
        if (shouldFail) return new Response("err", { status: 503 });
        return new Response(JSON.stringify({ keys: [jwk1] }), { status: 200 });
      };
      assert.deepEqual(await verify(validTok, { url: failUrl, cooldown: 60_000 }), { ok: false, err: "jwks_http_503" });
      assert.equal(failCalls, 1);
      now += 10_000;
      assert.deepEqual(await verify(validTok, { url: failUrl, cooldown: 60_000 }), { ok: false, err: "jwks_cooldown" });
      assert.equal(failCalls, 1);
      now += 60_000;
      shouldFail = false;
      const tokAfter = await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 300 });
      assert.equal((await verify(tokAfter, { url: failUrl, cooldown: 60_000 })).ok, true);
      assert.equal(failCalls, 2);

      // Concurrent in-flight deduplication per URL.
      const dedupUrl = `https://auth.test/dedup-${tag}.json`;
      let dedupCalls = 0;
      let releaseDedup;
      const gate = new Promise((r) => { releaseDedup = r; });
      jwksHandler = async () => {
        dedupCalls++;
        await gate;
        return new Response(JSON.stringify({ keys: [jwk1] }), { status: 200 });
      };
      const dedupFrame = stepCall(24, (w) =>
        w.str(tokAfter).str(dedupUrl).str("https://auth.test").str("my-api")
          .u32(60).u32(0).u32(3_600_000).u32(60_000));
      const dedupOuts = new Map();
      await withV2((op, reqId, input) => {
        if (op === 1) return dedupFrame;
        dedupOuts.set(reqId, decodeOutcome(input));
        return replyText(200, "done");
      }, {}, async (w) => {
        const p1 = w.fetch(new Request("https://example.test/1"));
        const p2 = w.fetch(new Request("https://example.test/2"));
        await new Promise((r) => setTimeout(r, 0));
        releaseDedup();
        await Promise.all([p1, p2]);
      });
      assert.equal(dedupOuts.size, 2);
      for (const out of dedupOuts.values()) assert.equal(out.ok, true);
      assert.equal(dedupCalls, 1);

      // Stale grace window on failed refresh (and expiry beyond 24h).
      const staleUrl = `https://auth.test/stale-${tag}.json`;
      let staleCalls = 0;
      let staleFail = false;
      jwksHandler = async () => {
        staleCalls++;
        if (staleFail) return new Response("down", { status: 502 });
        return new Response(JSON.stringify({ keys: [jwk1] }), { status: 200 });
      };
      assert.equal((await verify(tokAfter, { url: staleUrl, ttl: 1000, cooldown: 60_000 })).ok, true);
      assert.equal(staleCalls, 1);
      staleFail = true;
      now += 61_000; // past ttl (1s) and cooldown (60s), within 24h stale grace
      const tokStale = await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 300 });
      assert.equal((await verify(tokStale, { url: staleUrl, ttl: 1000, cooldown: 60_000 })).ok, true);
      assert.equal(staleCalls, 2);
      now += 5_000; // within cooldown: serves stale without refetching
      assert.equal((await verify(tokStale, { url: staleUrl, ttl: 1000, cooldown: 60_000 })).ok, true);
      assert.equal(staleCalls, 2);
      now += 86_400_000; // past MAX_STALE_MS
      const tokOld = await signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...base, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 300 });
      assert.deepEqual(await verify(tokOld, { url: staleUrl, ttl: 1000, cooldown: 60_000 }), { ok: false, err: "jwks_http_502" });
      assert.equal(staleCalls, 3);

      // jwksCache capped at 64 entries (oldest evicted).
      const evictCounts = new Map();
      jwksHandler = async (u) => {
        evictCounts.set(u, (evictCounts.get(u) || 0) + 1);
        return new Response(JSON.stringify({ keys: [jwk1] }), { status: 200 });
      };
      for (let i = 0; i < 65; i++) {
        const u = `https://auth.test/cap-${tag}-${i}.json`;
        assert.equal((await verify(tokOld, { url: u })).ok, true);
      }
      // Entry 64 is still cached; entry 0 was evicted.
      assert.equal((await verify(tokOld, { url: `https://auth.test/cap-${tag}-64.json` })).ok, true);
      assert.equal(evictCounts.get(`https://auth.test/cap-${tag}-64.json`), 1);
      assert.equal((await verify(tokOld, { url: `https://auth.test/cap-${tag}-0.json` })).ok, true);
      assert.equal(evictCounts.get(`https://auth.test/cap-${tag}-0.json`), 2);
    } finally {
      Date.now = origNow;
      globalThis.fetch = origFetch;
    }

    // HMAC-SHA256 + SHA-256.
    const key = te.encode("secret-key");
    const data = te.encode("message");
    const sig = await oneCall(stepCall(25, (w) => w.bytes(key).bytes(data)));
    assert.equal(sig.ok, true);
    assert.equal(sig.v.length, 32);
    assert.deepEqual(await oneCall(stepCall(26, (w) => w.bytes(key).bytes(data).bytes(sig.v))), { ok: true, v: true });
    const badSig = sig.v.slice(); badSig[0] ^= 1;
    assert.deepEqual(await oneCall(stepCall(26, (w) => w.bytes(key).bytes(data).bytes(badSig))), { ok: true, v: false });
    const digest = await oneCall(stepCall(27, (w) => w.bytes(data)));
    assert.equal([...digest.v].map((b) => b.toString(16).padStart(2, "0")).join(""), await sha256Hex("message"));
  }

  // 14. Custom action + v2 trap-retirement (init, fetch, resume).
  {
    const actions = {
      echo: async (p) => p,
      str: async () => "hi",
      empty: async () => null,
      boom: async () => { throw new Error("action fail"); },
    };
    const c1 = await oneCall(stepCall(28, (w) => w.str("echo").bytes(new Uint8Array([3, 4]))), { options: { actions } });
    assert.deepEqual([...c1.v], [3, 4]);
    const c2 = await oneCall(stepCall(28, (w) => w.str("str").bytes(new Uint8Array(0))), { options: { actions } });
    assert.equal(td.decode(c2.v), "hi");
    const c3 = await oneCall(stepCall(28, (w) => w.str("empty").bytes(new Uint8Array(0))), { options: { actions } });
    assert.equal(c3.v.length, 0);
    const c4 = await oneCall(stepCall(28, (w) => w.str("boom").bytes(new Uint8Array(0))), { options: { actions } });
    assert.deepEqual(c4, { ok: false, err: "action fail" });
    const c5 = await oneCall(stepCall(28, (w) => w.str("missing").bytes(new Uint8Array(0))), { options: { actions } });
    assert.equal(c5.ok, false);
    for (const proto of ["toString", "constructor", "hasOwnProperty", "valueOf"]) {
      const cp = await oneCall(stepCall(28, (w) => w.str(proto).bytes(new Uint8Array(0))), { options: { actions } });
      assert.deepEqual(cp, { ok: false, err: `unknown action: ${proto}` });
    }

    for (const trapOp of [0, 1, 3]) {
      const origInst = WebAssembly.instantiate;
      let instCount = 0;
      let reentered = 0;
      WebAssembly.instantiate = async () => {
        instCount++;
        const shouldTrap = instCount === 1;
        let trapped = false;
        const { ex: base } = makeV2Stub((op) => (op === 1 && trapOp === 3 ? stepCall(6) : replyText(200, "ok")));
        return {
          exports: {
            memory: base.memory,
            stelc_alloc: (c) => { if (trapped) reentered++; return base.stelc_alloc(c); },
            stelc_free: () => { if (trapped) reentered++; },
            bw_worker_call: (op, ...rest) => {
              if (trapped) { reentered++; throw new WebAssembly.RuntimeError("re-entered after trap"); }
              if (shouldTrap && op === trapOp) { trapped = true; throw new WebAssembly.RuntimeError(`v2 trap ${trapOp}`); }
              return base.bw_worker_call(op, ...rest);
            },
          },
        };
      };
      try {
        const w = createWorker(EMPTY_MOD);
        await assert.rejects(() => w.fetch(new Request("https://example.test/")), new RegExp(`v2 trap ${trapOp}`));
        assert.equal(reentered, 0, `${modPath}: v2 trap at op=${trapOp} must not re-enter Wasm`);
        const r = await w.fetch(new Request("https://example.test/"));
        assert.equal(await r.text(), "ok");
        assert.equal(instCount, 2);
      } finally {
        WebAssembly.instantiate = origInst;
      }
    }
  }
}
await runSuite("./stelc-worker.js");
await runSuite("./stelc-worker.min.js");
await runV2Suite("./stelc-worker.js");
await runV2Suite("./stelc-worker.min.js");
console.log("ok: test-worker.mjs (14/14 groups passed on .js and .min.js: 5 v1 + 9 v2)");
