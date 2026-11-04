# Changelog

## 0.3.0

### Source maps
- New `TxBuilder` option `sourceMaps` and method `addSourceMap`: when a script fails, the thrown
  error says where it failed in its source (`failed at <file>:<line>:<column>`, the failing line
  when the map holds the sources, and the open function calls). Maps are those written by Pebble
  0.6.0 (`out/out.flat.map`), in `@harmoniclabs/plutus-machine`'s format; a map matches its script
  with or without applied parameters. See `docs/SOURCE_MAPS.md`.
- `onScriptInvalid` and `onScriptResult` get the location as a new last argument, and
  `validatePhaseTwoVerbose` results a `failure` field (`undefined` without a matching map).
- A failed script with a matching map is evaluated again on a separate machine; nothing changes
  for scripts that succeed or builders without maps.
- A script compiled without its traces (Pebble's `removeTraces`) fails with them back in its
  logs (the error's and `onScriptInvalid`'s), from the map.

### Saved failed evaluations
- New `TxBuilder` option `saveFailedEvaluations`: every script that fails is saved (to a
  directory, as `<purpose>-<index>-<script hash>.json`, or given to a function), and the error
  names the file. `pebble debug --eval <file>` (and the VS Code debugger) replays it statement
  by statement with the variables' values. The format is `@harmoniclabs/plutus-machine`'s saved
  evaluation. See `docs/SOURCE_MAPS.md`.

### Fixes
- `validatePhaseTwoVerbose` resets the machine first: it evaluated with whatever budget and
  logs the previous build had left.
- The script failure message spells "redeemer".

### Dependencies
- `@harmoniclabs/plutus-machine` ^3.1.0.

## 0.2.10

Fixes found by three projects (Gravity, Mandala, Gerolamo) that were running patched builds of 0.2.9.

### Fees
- Conway tiered reference-script fee: reference scripts are priced in 25,600-byte tiers, 1.2x per tier, as `tierRefScriptFee` in cardano-ledger. 0.2.9 charged a flat rate, so transactions with more than one tier of reference scripts failed with `FeeTooSmallUTxO`.
- New optional `TxBuilder` constructor argument `{ feeMargin, exUnitsMargin }` (default 1, no change without it). The script fee is computed from the declared execution units.

### Building
- Native-script minting policies get no redeemer. 0.2.9 failed with "missing script for Mint redeemer N".
- `TxBuilderRunner.attachMemo` is registered; it was `undefined` at runtime.

### Script context (local evaluation now matches the ledger)
- Validity interval: the lower bound and infinite bounds are inclusive; the ttl is exclusive from protocol 9 (Conway). `getTxIntervalData` / `getTxInfos` take `upperBoundClosed` for earlier protocol versions.
- TxInfo redeemers are ordered by (tag, index).
- V1/V2 Rewarding purpose wraps the credential in `StakingHash`.

### Compatibility
No breaking API change: the new parameters are optional. Fees for transactions with large reference scripts rise to what the ledger requires.
