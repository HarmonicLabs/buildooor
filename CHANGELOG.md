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
- `calcMinFee` counts reference scripts on spent inputs as the ledger does (`txNonDistinctRefScriptsSize` over inputs ∪ refInputs, tiered once); fixes `FeeTooSmallUTxO` when a spent UTxO carries a reference script. (Was 0.2.11 on `main`, never published on its own.)
- **Division is costed as the network's protocol version costs it** (`@harmoniclabs/plutus-machine`
  3.1.0). From protocol version 11 a node charges `divideInteger` and
  `modInteger` the quadratic of the larger and the smaller size where it charged a constant for a
  first argument of fewer words; the machine kept the constant, so a transaction whose script
  reduces a small number modulo a large one declared 55,376 steps too few for each such call and
  was refused as over its budget. The builder now tells its machine the version its protocol
  parameters name (`protocolVersion`; the latest the machine knows, 11, when they name none), and
  its budgets are again the ledger's own, to the unit
  (`cardano-cli conway transaction calculate-plutus-script-cost online`).
- **The BLS builtins `compress`, `uncompress` and `hashToGroup` have Plutus' numbers**
  (`@harmoniclabs/uplc` 2.0.8, required now). uplc had them in the order Plutus declares them
  (hashToGroup 58, compress 59, uncompress 60; 65, 66, 67 for G2) and Plutus encodes them compress,
  uncompress, hashToGroup. The machine reads the same enum, so a script written with the wrong
  numbers evaluated here as its source says and ran other builtins on a node: the builder gave
  a budget to, and accepted, a transaction the node refused ("failed unexpectedly"). A script
  that uses one of the six and was serialised with an earlier uplc must be compiled again.
- **Required signers are a set.** The ledger keeps them as a set and hands a script its
  signatories in ascending order, each once, whatever order the body lists them in
  (`txInfoSignatories` is `Set.toList`). The builder evaluated scripts with the caller's order,
  so a script that searches the list was measured with another budget than a node's: a few
  thousand steps too few when its key sorted last, and the transaction was refused on chain for
  overspending. The body and the script context both have them in ascending order now
  (`TxBuilder`, `getTxInfos`; test `TxBuilder.build.signers_and_empties.test.ts`).
- **Ed25519 verification answers as a node does.** `@harmoniclabs/crypto` up to 0.3.1 threw
  ("point isn't on curve") on a signature whose first half is no point of the curve; a node
  (libsodium, `verifyEd25519Signature_V2`) answers `False`, and fails only on a wrong length. So
  the machine failed a script that a node runs to the end, and `verifyEd25519Signature_sync`
  crashed off-chain code on bytes anyone can put on L1. This package requires
  `@harmoniclabs/crypto` ^0.3.2, which has the node's answers (test
  `crypto.ed25519.node_semantics.test.ts`).
- **A field that would be empty is not written.** `mints: []`, `certificates: []`,
  `withdrawals: []` and `requiredSigners: []` put an empty field in the body: Conway's body has
  none (each is a non-empty set or map), and a node refused the transaction — a mint of nothing
  (`09 00`) as not well formed, an empty withdrawals map (`05 a0`) as a transaction of an earlier
  era. They are left out (same test).
- **An input whose datum is given by hash is validated with its datum.** `validatePhaseTwo`
  (and `validatePhaseTwoVerbose`) took the datum of a spent output only when it was inline: for
  an output holding a datum HASH a PlutusV3 script was shown no datum, so a transaction `build`
  had just accepted failed when it was validated again. The datum is now found among the
  transaction's witnesses by its hash, as a node finds it (`getSpendingScript`; test
  `TxBuilder.datumHash.test.ts`). Needs `@harmoniclabs/cardano-ledger-ts` with `Hash32.clone`
  returning a `Hash32`: before it, an output with a datum hash could not be built at all
  ("invalid 'datum' field", from `TxOut.clone`).
- ⚠ Requires `@harmoniclabs/uplc` 2.0.7. With 2.0.6 a script holding an integer constant from
  2^31 up to 2^53 was written back with ANOTHER constant whenever it was serialised again —
  after applying a parameter, for one — so what went on chain was not the script that was
  compiled: `amount >= 10000000000` became `amount >= 1410065408`, silently. Scripts with no
  such constant are unaffected; one that has any should be built again and its hash compared.
- Requires `@harmoniclabs/cbor` 2.0.2: with 2.0.1 every integer above 2^64 in a datum or a
  redeemer (a field element, say) was encoded right but dumped to the console with a warning
  ("big positive int encountered but `bigNumEncoding` is not set"), each time it was encoded.
- `validatePhaseTwoVerbose` resets the machine first: it evaluated with whatever budget and
  logs the previous build had left.
- The script failure message spells "redeemer".
- The change output balances the whole of the ledger's value conservation. Rewards withdrawn
  (`withdrawals` with a non-zero amount) and a treasury donation (`paymentToTreasury`) were left
  out: the change was short by what was withdrawn and too big by what was donated, and the
  ledger refused either transaction with `ValueNotConservedUTxO`. A withdrawal of zero, the
  usual way to run a script, was never affected. A donation the inputs cannot pay for is
  refused when building.

### Dependencies
- `@harmoniclabs/plutus-machine` ^3.1.0, `@harmoniclabs/uplc` ^2.0.8, `@harmoniclabs/plutus-data` ^2.1.1,
  `@harmoniclabs/crypto` ^0.3.2, `@harmoniclabs/bigint-utils` ^1.0.1 and
  `@harmoniclabs/cardano-ledger-ts` ^0.6.1, its first release with `Hash32.clone`; all published.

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
