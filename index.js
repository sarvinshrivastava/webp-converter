#!/usr/bin/env bun
import sharp from "sharp";
import { existsSync, statSync, readdirSync } from "node:fs";
import { unlink, mkdtemp, rm } from "node:fs/promises";
import { extname, basename, resolve, join, relative, dirname } from "node:path";
import { cpus, tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const SUPPORTED = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".tif",
  ".tiff",
  ".bmp",
  ".avif",
  ".heic",
  ".heif",
  ".svg",
]);

// sharp's prebuilt libvips has no HEVC decoder (so every iPhone .heic fails)
// and rejects >8-bit AVIF, both reported as "HEIC/HEIF support is not enabled".
// macOS decodes both natively, so retry those through a throwaway lossless PNG.
const SIPS_FAILED = "macOS could not decode this file";
const run = promisify(execFile);

const sipsCanRetry = (err) =>
  process.platform === "darwin" && /heif|heic/i.test(err?.message ?? "");

async function sipsToTempPng(inputPath) {
  const dir = await mkdtemp(join(tmpdir(), "to-webp-"));
  const path = join(dir, `${basename(inputPath, extname(inputPath))}.png`);
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await run("sips", ["-s", "format", "png", inputPath, "--out", path]);
  } catch (e) {
    await cleanup();
    const why = (e.stderr || e.message || "").trim().split("\n")[0];
    throw new Error(`${SIPS_FAILED}${why ? ` — ${why}` : ""}`);
  }
  return { path, cleanup };
}

const c = {
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function printHelp() {
  console.log(`
${c.bold("to-webp")} — Convert image files (or whole directories) to WebP.

${c.bold("Usage:")}
  to-webp <file-or-dir> [more...]
  to-webp --quality 90 photo.jpg
  to-webp --lossless screenshot.png
  to-webp ./images                  ${c.dim("# walks the directory recursively")}
  to-webp --concurrency 16 ./pics
  to-webp --delete-originals ./pics ${c.dim("# DESTRUCTIVE: removes source files on success")}

${c.bold("Options:")}
  -q, --quality <0-100>     WebP quality for lossy mode (default: 80)
      --lossless            Use lossless encoding (ignores --quality)
      --concurrency <N>     Parallel conversions (default: number of CPU cores)
      --delete-originals    Remove each source file after a successful convert
  -h, --help                Show this help

${c.bold("Supported input types:")}
  ${[...SUPPORTED].join(" ")}

${c.bold("Output rules:")}
  • Output is always written ${c.bold("next to the source")} — same directory, same
    base name, .webp extension (photo.png → photo.webp, right beside it).
  • Directory inputs are walked recursively; each .webp lands in the same
    subfolder as its source. Unsupported files (.DS_Store, .txt) are ignored.
  • If the target .webp already exists, the source is skipped (idempotent —
    safe to re-run on a folder). Use a fresh source or remove the .webp to redo.
  • Within a single run, two sources mapping to one name (a.png + a.jpg) are
    de-collided with a numeric suffix (a.webp, a-1.webp). Nothing is overwritten.

${c.bold("--delete-originals safety:")}
  • Only deletes a source after its WebP was successfully written.
  • Never deletes skipped files (.webp, unsupported types, etc.).
  • Never deletes on conversion failure.
`);
}

function friendlyError(err) {
  const raw = err && err.message ? err.message : String(err);
  if (raw.includes("ENOENT"))
    return "File could not be read (does the path exist and have read permission?)";
  if (raw.includes("EACCES"))
    return "Permission denied — check read access on the file and write access in this directory";
  if (raw.includes("EISDIR")) return "Path is a directory, not a file";
  if (
    raw.includes("unsupported image format") ||
    raw.includes("Input buffer contains unsupported image format")
  )
    return "File extension looks like an image, but the contents are not a valid image (corrupt or wrong type)";
  if (raw.startsWith(SIPS_FAILED)) return raw;
  if (raw.toLowerCase().includes("heif") || raw.toLowerCase().includes("heic"))
    return "HEIC/HEIF support is not enabled in your installed sharp/libvips build";
  if (raw.includes("Input file is missing"))
    return "sharp could not load the file (missing or unreadable)";
  return raw;
}

function walkDirectory(rootDir) {
  const tasks = [];
  function recurse(currentDir) {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (e) {
      console.log(
        `${c.red("✖")} ${c.bold(currentDir)} — Cannot read directory: ${friendlyError(e)}`,
      );
      return;
    }
    for (const entry of entries) {
      const full = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        recurse(full);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (SUPPORTED.has(ext)) {
          tasks.push({
            inputPath: full,
            relativeFromRoot: relative(rootDir, full),
            sourceRoot: rootDir,
          });
        }
      }
    }
  }
  recurse(rootDir);
  return tasks;
}

function pickUniqueOutputPath(outDir, baseNoExt, claimed) {
  let outName = `${baseNoExt}.webp`;
  let outPath = join(outDir, outName);
  let suffix = 1;
  while (existsSync(outPath) || claimed.has(outPath)) {
    outName = `${baseNoExt}-${suffix}.webp`;
    outPath = join(outDir, outName);
    suffix++;
  }
  claimed.add(outPath);
  return { outName, outPath };
}

// The canonical in-place target for a source: same dir, same base, .webp ext.
function canonicalWebpTarget(inputPath) {
  const dir = dirname(inputPath);
  const baseNoExt = basename(inputPath, extname(inputPath));
  return join(dir, `${baseNoExt}.webp`);
}

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0;
  async function pull() {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  }
  const lanes = Array.from({ length: Math.min(limit, items.length) }, pull);
  await Promise.all(lanes);
}

const argv = process.argv.slice(2);

if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
  printHelp();
  process.exit(argv.length === 0 ? 1 : 0);
}

let quality = 80;
let lossless = false;
let concurrency = Math.max(1, cpus().length);
let deleteOriginals = false;
const inputs = [];

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-q" || a === "--quality") {
    const next = argv[++i];
    const n = Number.parseInt(next, 10);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      console.error(
        c.red(`✖ Invalid --quality value "${next}". Must be an integer 0–100.`),
      );
      process.exit(2);
    }
    quality = n;
  } else if (a === "--lossless") {
    lossless = true;
  } else if (a === "--concurrency") {
    const next = argv[++i];
    const n = Number.parseInt(next, 10);
    if (!Number.isFinite(n) || n < 1) {
      console.error(
        c.red(
          `✖ Invalid --concurrency value "${next}". Must be a positive integer.`,
        ),
      );
      process.exit(2);
    }
    concurrency = n;
  } else if (a === "--delete-originals") {
    deleteOriginals = true;
  } else if (a.startsWith("-")) {
    console.error(
      c.red(`✖ Unknown option "${a}". Run \`to-webp --help\` for usage.`),
    );
    process.exit(2);
  } else {
    inputs.push(a);
  }
}

if (inputs.length === 0) {
  console.error(
    c.red(
      "✖ No input files or directories provided. Run `to-webp --help` for usage.",
    ),
  );
  process.exit(2);
}

// Build the task list: each task knows its input path, output dir, and display name.
// In all cases output dir = dirname(source), so the .webp lands beside its source.
//   1. Explicit file args   → output dir = source's folder, display = basename
//   2. Directory args walked → output dir = each source's own folder, display = relative path
const tasks = [];
let preflightFailed = 0;
let preflightSkipped = 0;
const claimedPaths = new Set();

for (const inputArg of inputs) {
  const absPath = resolve(inputArg);
  const displayName = basename(inputArg);

  if (!existsSync(absPath)) {
    console.log(
      `${c.red("✖")} ${c.bold(displayName)} — File not found at "${absPath}"`,
    );
    preflightFailed++;
    continue;
  }

  let stat;
  try {
    stat = statSync(absPath);
  } catch (e) {
    console.log(
      `${c.red("✖")} ${c.bold(displayName)} — Cannot stat path: ${friendlyError(e)}`,
    );
    preflightFailed++;
    continue;
  }

  if (stat.isDirectory()) {
    const found = walkDirectory(absPath);
    if (found.length === 0) {
      console.log(
        `${c.yellow("⊘")} ${c.bold(displayName)}/ — No supported image files found in this directory tree`,
      );
      preflightSkipped++;
      continue;
    }
    console.log(
      c.dim(
        `Found ${found.length} image(s) under ${displayName}/ → output: alongside each source`,
      ),
    );
    for (const f of found) {
      // Skip sources whose .webp already sits beside them — keeps re-runs idempotent.
      if (existsSync(canonicalWebpTarget(f.inputPath))) {
        console.log(
          `${c.yellow("⊘")} ${c.bold(f.relativeFromRoot)} — ${basename(canonicalWebpTarget(f.inputPath))} already exists, skipping`,
        );
        preflightSkipped++;
        continue;
      }
      tasks.push({
        inputPath: f.inputPath,
        outputDir: dirname(f.inputPath),
        displayName: f.relativeFromRoot,
      });
    }
    continue;
  }

  // It's a file. Validate extension here so we can emit the right log line.
  const ext = extname(inputArg).toLowerCase();
  if (ext === ".webp") {
    console.log(
      `${c.yellow("⊘")} ${c.bold(displayName)} — Already a .webp file, skipping`,
    );
    preflightSkipped++;
    continue;
  }
  if (!SUPPORTED.has(ext)) {
    console.log(
      `${c.yellow("⊘")} ${c.bold(displayName)} — Unsupported file type "${ext || "(no extension)"}", skipping`,
    );
    preflightSkipped++;
    continue;
  }

  // Skip if the .webp already sits beside the source — keeps re-runs idempotent.
  if (existsSync(canonicalWebpTarget(absPath))) {
    console.log(
      `${c.yellow("⊘")} ${c.bold(displayName)} — ${basename(canonicalWebpTarget(absPath))} already exists, skipping`,
    );
    preflightSkipped++;
    continue;
  }

  tasks.push({
    inputPath: absPath,
    outputDir: dirname(absPath),
    displayName,
  });
}

const mode = lossless ? "lossless" : `lossy q=${quality}`;
console.log();
console.log(
  c.dim(`Mode: ${mode} • Concurrency: ${concurrency} • Tasks: ${tasks.length}`),
);
if (deleteOriginals) {
  console.log(
    c.yellow(
      "⚠ DESTRUCTIVE MODE: --delete-originals is set. Source files will be removed after successful conversion.",
    ),
  );
}
console.log();

let ok = 0,
  failed = preflightFailed,
  skipped = preflightSkipped,
  deleted = 0;

await runWithConcurrency(tasks, concurrency, async (task) => {
  const { inputPath, outputDir, displayName } = task;
  const baseNoExt = basename(inputPath, extname(inputPath));
  const { outName, outPath } = pickUniqueOutputPath(
    outputDir,
    baseNoExt,
    claimedPaths,
  );

  try {
    const webpOpts = lossless
      ? { lossless: true, effort: 4 }
      : { quality, effort: 4 };
    // { animated: true } preserves all frames of animated GIF/WebP inputs;
    // it is a harmless no-op (single frame) for static images. autoOrient is
    // only for the sips retry, whose PNG has no EXIF left to orient by.
    const convert = (src, autoOrient) => {
      const pipeline = sharp(src, { animated: true });
      if (autoOrient) pipeline.rotate();
      return pipeline.webp(webpOpts).toFile(outPath);
    };

    let info;
    try {
      info = await convert(inputPath, false);
    } catch (err) {
      if (!sipsCanRetry(err)) throw err;
      const tmp = await sipsToTempPng(inputPath);
      try {
        info = await convert(tmp.path, true);
      } finally {
        await tmp.cleanup();
      }
    }
    const sizeKB = (info.size / 1024).toFixed(1);
    const printedOut = relative(process.cwd(), outPath) || outName;
    console.log(
      `${c.green("✓")} ${c.bold(displayName)} → ${c.cyan(printedOut)} ${c.dim(`(${info.width}×${info.height}, ${sizeKB} KB)`)}`,
    );
    ok++;

    if (deleteOriginals) {
      try {
        await unlink(inputPath);
        deleted++;
        console.log(
          `  ${c.dim(`↳ deleted original: ${relative(process.cwd(), inputPath) || inputPath}`)}`,
        );
      } catch (e) {
        console.log(
          `  ${c.yellow("⚠")} Could not delete original ${displayName}: ${friendlyError(e)}`,
        );
      }
    }
  } catch (err) {
    console.log(
      `${c.red("✖")} ${c.bold(displayName)} — Conversion failed: ${friendlyError(err)}`,
    );
    failed++;
  }
});

console.log();
const parts = [c.green(`${ok} converted`)];
if (skipped) parts.push(c.yellow(`${skipped} skipped`));
if (failed) parts.push(c.red(`${failed} failed`));
if (deleteOriginals) parts.push(c.dim(`${deleted} originals deleted`));
console.log(`${c.bold("Summary:")} ${parts.join(", ")}`);

process.exit(failed > 0 ? 1 : 0);
