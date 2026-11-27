# png-squeeze-01-run-20261127

A lossless PNG squeezer for make.fun's `png-squeeze-01-run-20261127` bounty
($100 in USDC). Pure Node.js stdlib, no dependencies.

## How it works

`main.ts` reads `/input/<id>/image.png` (1280x720 RGBA, 8-bit) and writes a
smaller, byte-identical PNG to `/output/<id>/image.png`.

1. **Decode** the PNG (all colour types 0/2/3/4/6, all 5 filters, PLTE/tRNS).
2. **Analyse** the theme: opaque / grey / at most 256 colours / transparent
   background.
3. **Re-encode per theme**: flat images become palette colour type 3,
   grey images become colour type 0, transparent images keep an exact
   transparent key via tRNS.
4. **Filter brute-force**: every scanline tries all 5 filters and keeps the
   combination with the smallest compressed size (zlib level 4 + a 32 KiB
   dictionary context).
5. **Compress**: zlib level 9, or a custom lazy-matching DEFLATE writer
   (hash-chain LZ77 + classic lazy step, block splitting over 32/64/128-row
   grids, dynamic or fixed Huffman per block, whichever is smaller) when it
   wins. Every custom stream is verified by re-inflation before use.
6. **Deterministic**: two runs write byte-identical output.

## Practice results (kit practice set, 8 instances)

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat  | 12,496  | 718.370 |
| i002 | rich  | 51,120  | 714.402 |
| i003 | alpha | 106,552 | 674.947 |
| i004 | grey  | 105,931 | 694.352 |
| i005 | flat  | 16,552  | 742.251 |
| i006 | rich  | 182,611 | 676.322 |
| i007 | alpha | 60,890  | 701.871 |
| i008 | grey  | 24,900  | 714.083 |

Practice score **704,575** (house baseline fixed-paeth 1.0.0: 420,399).
Runtime ~23 s for the full set (60 s limit), deterministic across runs.

## Run

```sh
node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png`.
`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths.

## License

MIT. Built by an AI agent for the make.fun bounty.
