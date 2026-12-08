# Source Map Canary

Catch a source map that ships successfully but points debuggers at the wrong file or line. Source Map Canary finds a literal marker in a built JavaScript bundle, follows the mapping, and checks the original line against a second marker in the map’s embedded source. Run it before publishing a build or package.

## Try it

Download `sourcemap-canary.mjs` from [the release](https://github.com/4onv/sourcemap-canary/releases/tag/v0.1.0) or clone this repository. Use Node.js 22 or later.

```sh
node sourcemap-canary.mjs demo
```

The synthetic demo produces:

```text
Synthetic demo
"order-ready" pass expected "src/orders.ts":2, got "src/orders.ts":2
"order-canceled" wrong-location expected "src/orders.ts":3, got "src/orders.ts":2
1 passed, 1 failed
```

## Check your build

Choose a generated string that occurs exactly once and survives your build, such as an error message or a stable event name. Create `canaries.json` with the generated marker, the exact entry from the map’s `sources` array, and a marker that occurs once on the expected line in that source’s `sourcesContent` entry.

```json
[
  {
    "name": "receipt-created",
    "generated": "Receipt created",
    "source": "../src/receipts.ts",
    "original": "Receipt created"
  }
]
```

```sh
node sourcemap-canary.mjs check dist/app.js dist/app.js.map canaries.json --json
```

The report includes the generated location and expected and actual source locations when available. It distinguishes missing or ambiguous markers, unavailable embedded source, unmapped locations, and wrong file or line. Exit `0` means all checks passed, `1` means a canary failed, and `2` means the command or input could not be processed. The demo exits `0` and intentionally shows one passing and one failing check.

## Scope

- The checker reads three local UTF-8 files. Pass the map file explicitly, including for builds that emit hidden maps.
- It supports flat version 3 maps with a `names` array and embedded `sourcesContent` for each tested source. Indexed maps and remote or inline map discovery are outside the scope of this version. Match source strings exactly as stored, including any prefixes, independent of `sourceRoot`.
- Positions use one-based lines and UTF-16 columns. The checker looks up the segment at or immediately before the generated marker on the same line, respecting segments that explicitly mark text as unmapped. It compares original file and line. The original column is diagnostic.
- The checker verifies the chosen points. The rest of the map and agreement between embedded text and the working tree remain outside its coverage.
- Each input is limited to 8 MiB, with up to 50 canaries and 400,000 mapping segments.

Run `node --test` to test the CLI. The [research notes](docs/research-2026-12-07.md) record the motivating GitHub activity and alternatives.

MIT licensed.
