// Reproducible zero-dependency JS minifier/bundler for stelframe (uses Bun.build).
// Usage: bun scripts/build-js.mjs [--all]
//
// Produces:
//   js/stelc-tap.min.js     Tier 1 declarative runtime (0 WASM)
//   js/stelc-motion.min.js  Lazy motion chunk
//   js/stelc-net.min.js     Lazy net/SSE/timer/route/shortcut chunk
//   js/stelc-core.min.js    Core BWOP v4 runtime (lazy-imports *.min.js chunks)
//   js/stelc-boot.min.js             Single-request boot + core bundle (dev/HMR + lazy *.min.js)
//   js/stelc-boot-prod.min.js        Production boot + core (no HMR swap, TRAP_NAMES, or emitTrace)
//   js/stelc-boot-slots-pure.min.js  Pure web.slots boot (prod minus VDOM ops, net/motion/cap glue & interact replay)
// With --all, also rebuilds stelc-{worker,canvas2d,gpu,audio,worklet}.min.js.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const all = process.argv.includes("--all");
const lazyPlugin = {
  name: "bw-lazy-chunks",
  setup(build) {
    build.onResolve({ filter: /^\.\/stelc-(motion|net|host)\.js$/ }, (args) => ({
      path: args.path.replace(/\.js$/, ".min.js"),
      external: true,
    }));
  },
};

function stripFlagDecls(path, flags) {
  let src = readFileSync(path, "utf8");
  for (const k of Object.keys(flags)) {
    const needle = `const ${k} = true;`;
    if (!src.includes(needle)) {
      throw new Error(`build-js: missing flag declaration "${needle}" in ${path}`);
    }
    src = src.replace(needle, "");
  }
  return { contents: src, loader: "js" };
}

function flagsPlugin(coreFlags, bootFlags) {
  return {
    name: "bw-flags",
    setup(build) {
      if (coreFlags) {
        build.onLoad({ filter: /stelc-core\.js$/ }, (args) => stripFlagDecls(args.path, coreFlags));
      }
      if (bootFlags) {
        build.onLoad({ filter: /stelc-boot\.js$/ }, (args) => stripFlagDecls(args.path, bootFlags));
      }
    },
  };
}

async function buildOne(entry, outfile, keepLazy = false, flags = undefined, bootFlags = undefined) {
  const plugins = [];
  if (flags || bootFlags) plugins.push(flagsPlugin(flags, bootFlags));
  if (keepLazy || flags?.BW_EXT === false) plugins.push(lazyPlugin);
  const define = {};
  for (const [k, v] of Object.entries({ ...flags, ...bootFlags })) define[k] = String(v);
  const res = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
    define,
    plugins,
  });
  if (!res.success) {
    for (const log of res.logs) console.error(log);
    throw new Error(`build-js failed for ${entry}`);
  }
  let code = await res.outputs[0].text();
  if (keepLazy && (!code.includes("./stelc-motion.min.js") || !code.includes("./stelc-net.min.js") || !code.includes("./stelc-host.min.js"))) {
    throw new Error(`${outfile}: expected external lazy imports for stelc-motion.min.js, stelc-net.min.js, and stelc-host.min.js`);
  }
  if (!keepLazy && flags?.BW_EXT === false && (code.includes("stelc-motion") || code.includes("stelc-net") || code.includes("stelc-host"))) {
    throw new Error(`${outfile}: unexpected lazy motion/net/host import retained`);
  }
  if (bootFlags?.BW_REPLAY === false && code.includes("__bwReplayed")) {
    throw new Error(`${outfile}: unexpected interact replay helper retained`);
  }
  if (!code.endsWith("\n")) code += "\n";
  writeFileSync(outfile, code, "utf8");
  const buf = Buffer.from(code, "utf8");
  const gz = gzipSync(buf, { level: 9 }).byteLength;
  const br = brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).byteLength;
  console.log(`${outfile.padEnd(33)} raw=${String(buf.byteLength).padStart(6)}  gz9=${String(gz).padStart(5)}  br11=${String(br).padStart(5)}`);
}

const FULL = { BW_DEV: true, BW_VDOM: true, BW_EXT: true };
const PROD = { BW_DEV: false, BW_VDOM: true, BW_EXT: true };
const SLOTS_PURE = { BW_DEV: false, BW_VDOM: false, BW_EXT: false };

await buildOne("js/stelc-tap.js", "js/stelc-tap.min.js");
await buildOne("js/stelc-motion.js", "js/stelc-motion.min.js");
await buildOne("js/stelc-net.js", "js/stelc-net.min.js");
await buildOne("js/stelc-host.js", "js/stelc-host.min.js");
await buildOne("js/stelc-core.js", "js/stelc-core.min.js", true, FULL);
await buildOne("js/stelc-boot.js", "js/stelc-boot.min.js", true, FULL, { BW_REPLAY: true });
await buildOne("js/stelc-boot.js", "js/stelc-boot-prod.min.js", true, PROD, { BW_REPLAY: true });
await buildOne("js/stelc-boot.js", "js/stelc-boot-slots-pure.min.js", false, SLOTS_PURE, { BW_REPLAY: false });

if (all) {
  for (const name of ["worker", "canvas2d", "gpu", "audio", "worklet"]) {
    await buildOne(`js/stelc-${name}.js`, `js/stelc-${name}.min.js`);
  }
}

function sha256Short(text) {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function stelcRawString(text) {
  if (text.includes("\r")) {
    throw new Error("writeRuntimeAssets: unexpected CR (\\r) in minified JS bundle");
  }
  let k = 1;
  while (text.includes(`"${"#".repeat(k)}`)) k += 1;
  const hashes = "#".repeat(k);
  return `r${hashes}"${text}"${hashes}`;
}

function writeRuntimeAssets() {
  const read = (slug) => readFileSync(`js/stelc-${slug}.min.js`, "utf8");
  const leaves = [
    ["TAP", "tap"],
    ["MOTION", "motion"],
    ["NET", "net"],
    ["HOST", "host"],
    ["BOOT_SLOTS_PURE", "boot-slots-pure"],
  ].map(([id, slug]) => {
    const body = read(slug);
    const hash = sha256Short(body);
    return {
      id,
      slug,
      name: `stelc-${slug}.min.js`,
      hashedName: `stelc-${slug}.${hash}.js`,
      hash,
      len: Buffer.byteLength(body, "utf8"),
      body,
    };
  });
  const bySlug = new Map(leaves.map((x) => [x.slug, x]));
  const lazyRewrites = ["motion", "net", "host"].map((slug) => ({
    from: `./stelc-${slug}.min.js`,
    to: `./${bySlug.get(slug).hashedName}`,
  }));

  const boots = [
    ["BOOT", "boot"],
    ["BOOT_PROD", "boot-prod"],
  ].map(([id, slug]) => {
    const body = read(slug);
    const rawHash = sha256Short(body);
    let hashedBody = body;
    for (const { from, to } of lazyRewrites) {
      if (!hashedBody.includes(from)) {
        throw new Error(`writeRuntimeAssets: expected ${from} in js/stelc-${slug}.min.js`);
      }
      hashedBody = hashedBody.replaceAll(from, to);
      if (hashedBody.includes(from) || !hashedBody.includes(to)) {
        throw new Error(`writeRuntimeAssets: failed to rewrite ${from} -> ${to} in js/stelc-${slug}.min.js`);
      }
    }
    const hash = sha256Short(hashedBody);
    return {
      id,
      slug,
      name: `stelc-${slug}.min.js`,
      hashedName: `stelc-${slug}.${hash}.js`,
      rawHash,
      rawLen: Buffer.byteLength(body, "utf8"),
      hash,
      hashedLen: Buffer.byteLength(hashedBody, "utf8"),
      body,
      hashedBody,
    };
  });

  const lines = [
    "// Generated by scripts/build-js.mjs — do not edit by hand.",
    "/// Embedded minified `stelframe` JS runtime bundles and 12-char SHA-256 content hashes.",
    "namespace web.runtime",
    "",
  ];

  for (const a of leaves) {
    lines.push(`pub const ${a.id}_NAME: str = "${a.name}"`);
    lines.push(`pub const ${a.id}_HASH: str = "${a.hash}"`);
    lines.push(`pub const ${a.id}_HASHED_NAME: str = "${a.hashedName}"`);
    lines.push(`pub const ${a.id}_LEN: u64 = ${a.len}u64`);
    lines.push(`pub const ${a.id}_JS: str = ${stelcRawString(a.body)}`);
    lines.push("");
  }

  for (const b of boots) {
    lines.push(`pub const ${b.id}_NAME: str = "${b.name}"`);
    lines.push(`pub const ${b.id}_RAW_HASH: str = "${b.rawHash}"`);
    lines.push(`pub const ${b.id}_RAW_LEN: u64 = ${b.rawLen}u64`);
    lines.push(`pub const ${b.id}_HASH: str = "${b.hash}"`);
    lines.push(`pub const ${b.id}_HASHED_LEN: u64 = ${b.hashedLen}u64`);
    lines.push(`pub const ${b.id}_HASHED_NAME: str = "${b.hashedName}"`);
    lines.push(`pub const ${b.id}_JS: str = ${stelcRawString(b.body)}`);
    lines.push(`pub const ${b.id}_HASHED_JS: str = ${stelcRawString(b.hashedBody)}`);
    lines.push("");
  }

  mkdirSync("pkg/web/runtime", { recursive: true });
  writeFileSync("pkg/web/runtime/assets.stelc", lines.join("\n"), "utf8");
}

writeRuntimeAssets();
