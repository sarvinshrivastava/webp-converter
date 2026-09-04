# to-webp

A small Bun-based CLI that converts images (single files or whole directories) to WebP. Parallel by default, non-destructive output naming, optional `--delete-originals`.

## Install (on a new machine)

```bash
git clone https://github.com/sarvinshrivastava/webp-converter.git ~/tools/to-webp
cd ~/tools/to-webp
bun install
bun link
```

After `bun link`, the `to-webp` command is available globally (symlinked into `~/.bun/bin`). Make sure `~/.bun/bin` is on your `$PATH`.

## Usage

```bash
# Single file
to-webp photo.jpg

# Many files
to-webp photo1.jpg photo2.png screenshot.gif

# Whole directory (recursive; each .webp lands beside its source)
to-webp ./images

# Quality / encoding mode
to-webp -q 95 hero.jpg
to-webp --lossless diagram.png

# Tune parallelism (default = number of CPU cores)
to-webp --concurrency 16 ./big-folder

# Replace originals after successful conversion (DESTRUCTIVE)
to-webp --delete-originals ./images

# Help
to-webp --help
```

## Supported input types

`.jpg` `.jpeg` `.png` `.gif` `.tif` `.tiff` `.bmp` `.avif` `.heic` `.heif` `.svg`

Unsupported files and existing `.webp` files are skipped (not counted as errors). Files that fail to convert are reported per-file with a plain-English reason.

Animated GIFs keep every frame — they are not flattened to frame 1.

## Output location

Every `.webp` is written **next to its source**: same directory, same base name
(`photos/trip/a.png` → `photos/trip/a.webp`). Directory inputs are walked
recursively and each output stays in its source's own subfolder.

Re-runs are idempotent: if the target `.webp` already sits beside a source, that
source is skipped. Delete the `.webp` to force a redo. Within one run, two
sources that map to the same name (`a.png` + `a.jpg`) are de-collided with a
numeric suffix (`a.webp`, `a-1.webp`) — nothing is ever overwritten.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | All inputs converted (or cleanly skipped) |
| `1` | One or more files failed to convert |
| `2` | Usage error (bad flag, no inputs, invalid quality, etc.) |

## Tech

- [Bun](https://bun.com) — runtime
- [sharp](https://sharp.pixelplumbing.com) — native libvips bindings for fast WebP encoding

## Update on this machine

```bash
cd ~/tools/to-webp && git pull && bun install
```

No re-link needed — `bun link` symlinks to `index.js` directly, so edits and pulls take effect on the next invocation.

<!-- Repo configured for SSH via github-personal alias on 2026-05-19 -->
