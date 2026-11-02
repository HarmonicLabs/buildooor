# Source maps

When a script fails while a transaction is built, buildooor tells where it failed in the
script's source: file, line, column, and the function calls that were open.

## Setup

Compilers write a source map next to the compiled script; Pebble writes `out/out.flat.map`
next to `out/out.flat` (the `sourceMap` option, on by default). Pass the maps to the builder:

```ts
import { TxBuilder } from "@harmoniclabs/buildooor";

const txBuilder = new TxBuilder( protocolParameters, genesisInfos, {
    sourceMaps: [
        readFileSync( "escrow/out/out.flat.map", "utf8" ),   // JSON text
        vestingMap                                          // or parsed
    ]
});

// or later
txBuilder.addSourceMap( otherMap );
```

A map matches its script whether or not parameters were applied to it (the map describes the
script as compiled; buildooor finds it under the applied parameters), so a parameterized
contract needs one map however it is instantiated. An invalid map is rejected when it is given.

## What you get

Without `onScriptInvalid`, a failing script throws; the error gains the location:

```text
script '0d5b...' consumed with Spend redeemer and index '0'
failed at src/index.pebble:42:9
    assert tx.signedBy( seller ) else "missing seller signature";
    ^^^^^^
    at refund (src/index.pebble:42:9)
    at spend (src/index.pebble:12:5)

called with data arguments:
...
```

The failing line is shown when the map includes the sources (Pebble: `sourceMapContent: true`).

With callbacks, the location comes as a trailing argument, `undefined` when no map matches:

```ts
txBuilder.buildSync( args, {
    onScriptInvalid: ( rdmr, logs, callArgs, tx, failure ) => {
        console.log( failure?.location );   // { source, line, column, endLine, endColumn }
        console.log( failure?.stack );      // [ { functionName, location }, ... ], innermost first
    }
});
```

`onScriptResult` receives it as its last argument for failed scripts, and each result of
`validatePhaseTwoVerbose` has a `failure` field.

## Cost

Nothing when a script succeeds, and nothing without source maps. A failing script with a
matching map is evaluated a second time, on a separate machine with the same cost model and
budget, to follow it; the builder's own evaluation, fees and execution units are unchanged.

The map format is `@harmoniclabs/plutus-machine`'s (version 1); any compiler can emit it.
