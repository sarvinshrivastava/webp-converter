# sharp cannot decode HEIC or >8-bit AVIF — retry through macOS `sips`

## Symptom

Any iPhone photo fails, and so does a 10/12-bit AVIF, with one identical error:

```
Conversion failed: HEIC/HEIF support is not enabled in your installed sharp/libvips build
```

## Why

- sharp 0.33.5 bundles libvips 8.15.3, whose prebuilt binaries carry **no HEVC
  decoder** — HEVC is patent-encumbered, so it is deliberately left out. Every
  `.heic` off an iPhone is HEVC-coded, so every one of them fails.
- `sharp.format.heif.input.fileSuffix` is `[".avif"]`, i.e. the HEIF container is
  only readable when the payload is AV1. Do not read that as "HEIC works".
- The same error also fires on genuine AVIF (`ftypavif`) at **12-bit depth**,
  which is easy to produce by accident — `magick ... out.avif` writes 12-bit
  unless you pass `-depth 8`. 8-bit AVIF decodes fine.

## Fix

macOS decodes both natively, so on `darwin` retry the failed input through
`sips -s format png` into a temp dir and re-run the sharp pipeline on that PNG.

- Make it a **retry, not an upfront route**: keyed off the error, not the file
  extension. Ordinary formats (8-bit AVIF included) keep the direct fast path,
  and a `.heic` that happens to hold AV1 also stays on it.
- The retry pipeline needs `.rotate()`. `sips` bakes EXIF orientation into the
  pixels and drops the tag, so `.rotate()` is a no-op there — but PNG can legally
  carry an `eXIf` chunk, so leaving it out would silently mis-orient portrait
  photos if that ever changes. Verified against an EXIF-orientation-6 source:
  800x400 stored → 400x800 out, no double rotation.
- `sips` writes stderr across several lines and the **last** one is the useless
  `Try 'sips --help' for help using this tool`. Take the **first** line, which is
  the real reason (`Error: Cannot extract image from file.`).

## Gotchas found while testing

- `friendlyError()` matched any message containing `heic`/`heif` and rewrote it
  to "support is not enabled in your installed sharp/libvips build". Once sips is
  the decoder that string is a lie — a corrupt file blamed the sharp build. Match
  the sips failure **before** that branch.
- The obvious alternative — `brew install vips` plus rebuilding sharp against it
  with `SHARP_FORCE_GLOBAL_LIBVIPS=1` — needs a C++ toolchain and breaks on the
  next `bun install`. `sips` is in every macOS install and needs nothing.
- ImageMagick's `-orient RightTop` does **not** write an EXIF orientation tag to
  a JPEG that has no EXIF profile yet; `identify` reports `Undefined`. To test
  orientation you have to splice an APP1/EXIF segment in by hand.
