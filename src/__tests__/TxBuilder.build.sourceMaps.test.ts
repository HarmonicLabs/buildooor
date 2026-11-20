import { Address, Credential, Script, UTxO, Value, defaultProtocolParameters } from "@harmoniclabs/cardano-ledger-ts";
import { Application, UPLCConst, UPLCEncoder, UPLCProgram, UPLCTerm, parseUPLCText } from "@harmoniclabs/uplc";
import { DataConstr, DataI } from "@harmoniclabs/plutus-data";
import { indexProgram, programHashOf, ScriptFailure, UPLCSourceMap } from "@harmoniclabs/plutus-machine";
import { TxBuilder, defaultMainnetGenesisInfos } from "..";

/**
 * Source maps: a failing script reports where it failed in its source.
 */

const VERSION: [ number, number, number ] = [ 1, 1, 0 ];

/** a PlutusV2 spending script: datum, redeemer, context; fails when the redeemer is 0 */
const failingBody = (): UPLCTerm => parseUPLCText(
    "(lam d (lam r (lam c (force [ [ [ (force (builtin ifThenElse)) [ [ (builtin equalsInteger) (con integer 0) ] [ (builtin unIData) r ] ] ] (delay (error)) ] (delay (con unit ())) ]))))"
);

/** the map a compiler would write for `body`, the `error` term at `line` */
function mapFor( body: UPLCTerm, line: number ): UPLCSourceMap
{
    const index = indexProgram( body );
    const errorIdx = index.terms.findIndex( t => t.tag === 6 /* Error */ );
    return {
        version: 1,
        programHash: programHashOf( body, "1.1.0" ),
        programVersion: "1.1.0",
        termCount: index.terms.length,
        sources: [ "src/index.pebble" ],
        sourcesContent: [ "contract C {\n    spend refund() {\n        assert false;\n    }\n}\n" ],
        names: [ "refund" ],
        mappings: [ [ errorIdx, 0, line, 9, line, 22 ] ],
        functions: [],
        asserts: [],
    };
}

function scriptOf( body: UPLCTerm ): Script
{
    return new Script( "PlutusScriptV2", UPLCEncoder.compile( new UPLCProgram( VERSION, body ) ) );
}

function spendFrom( script: Script, redeemer: number, id: string )
{
    return {
        utxo: new UTxO({
            utxoRef: { id: id.repeat( 32 ), index: 0 },
            resolved: {
                address: Address.mainnet( Credential.script( script.hash ) ),
                value: Value.lovelaces( 5_000_000 ),
                datum: new DataConstr( 0, [] )
            }
        }),
        inputScript: { datum: "inline" as const, redeemer: new DataI( redeemer ), script }
    };
}

const otherUtxo = new UTxO({
    utxoRef: { id: "aa".repeat( 32 ), index: 1 },
    resolved: { address: Address.fake, value: Value.lovelaces( 20_000_000 ) }
});

function build( txBuilder: TxBuilder, inputs: ReturnType<typeof spendFrom>[], onScriptInvalid?: ( ...args: any[] ) => void )
{
    return txBuilder.buildSync(
        {
            inputs: [ ...inputs, { utxo: otherUtxo } ],
            collaterals: [ otherUtxo ],
            changeAddress: Address.fake
        },
        onScriptInvalid ? { onScriptInvalid } : {}
    );
}

describe("TxBuilder sourceMaps", () => {

    const body = failingBody();
    const script = scriptOf( body );

    test("the error says where the script failed, with the failing line", () => {
        const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, {
            sourceMaps: [ JSON.stringify( mapFor( body, 3 ) ) ]
        });
        expect( () => build( txBuilder, [ spendFrom( script, 0, "bb" ) ] ) ).toThrow(
            /consumed with Spend redeemer and index '\d+'\nfailed at src\/index\.pebble:3:9\n {12}assert false;\n {12}\^{13}\n/
        );
    });

    test("parameters applied to the script do not stop the map from matching", () => {
        // the script as compiled takes a parameter first; offchain code applies it at the root
        const compiled = parseUPLCText( "(lam p (lam d (lam r (lam c (error)))))" );
        const applied = scriptOf( new Application( compiled, UPLCConst.int( 42 ) ) );
        const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, {
            sourceMaps: [ mapFor( compiled, 3 ) ]
        });
        expect( () => build( txBuilder, [ spendFrom( applied, 1, "bb" ) ] ) ).toThrow( /failed at src\/index\.pebble:3:9/ );
    });

    test("traces the compiler removed come back in the logs, from the map", () => {
        // compiled with Pebble's `removeTraces`: the map keeps `assert ... else "redeemer is 0"`
        const index = indexProgram( body );
        const errorIdx = index.terms.findIndex( t => t.tag === 6 /* Error */ );
        const map: UPLCSourceMap = {
            ...mapFor( body, 3 ),
            traces: [ { kind: "assert", at: [ 0, 3, 9, 3, 22 ], message: "redeemer is 0" } ],
            tracePoints: [ [ errorIdx, 0, 2, -1 ] ],
        };
        const logsSeen: string[][] = [];
        const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, { sourceMaps: [ map ] });
        expect( () => build( txBuilder, [ spendFrom( script, 0, "bb" ) ] ) ).toThrow( /script execution logs: \[redeemer is 0\]/ );
        build( txBuilder, [ spendFrom( script, 0, "bb" ) ], ( _rdmr, logs ) => logsSeen.push( logs ) );
        expect( logsSeen ).toEqual([ [ "redeemer is 0" ] ]);
    });

    test("without a matching map the error is as before", () => {
        const other = parseUPLCText( "(lam d (lam r (lam c (error))))" );
        for( const options of [ {}, { sourceMaps: [ mapFor( other, 3 ) ] } ] )
        {
            const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, options );
            let message = "";
            try { build( txBuilder, [ spendFrom( script, 0, "bb" ) ] ); }
            catch( e ) { message = ( e as Error ).message; }
            expect( message ).toMatch( /^script '[0-9a-f]{56}' consumed with Spend redeemer and index '\d+'\n\ncalled with data arguments:/ );
            expect( message ).not.toContain( "failed at" );
        }
    });

    test("onScriptInvalid receives the failure; the other scripts evaluate as without maps", () => {
        // two script inputs: "bb" sorts first and fails, "cc" succeeds
        const inputs = () => [ spendFrom( script, 0, "bb" ), spendFrom( script, 7, "cc" ) ];
        const failures: ( ScriptFailure | undefined )[] = [];

        const withMaps = build(
            new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, { sourceMaps: [ mapFor( body, 3 ) ] }),
            inputs(),
            ( _rdmr, _logs, _args, _tx, failure ) => failures.push( failure )
        );
        const withoutMaps = build(
            new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos ),
            inputs(),
            () => {}
        );

        expect( failures.map( f => f?.location?.line ) ).toEqual([ 3 ]);
        expect( failures[0]?.message ).toBe( "explicit error from uplc" );
        const units = ( tx: typeof withMaps ) => tx.witnesses.redeemers!.map( r => [ r.execUnits.cpu.toString(), r.execUnits.mem.toString() ] );
        expect( units( withMaps ) ).toEqual( units( withoutMaps ) );
    });

    test("addSourceMap adds a map after construction; invalid maps are rejected", () => {
        const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos );
        txBuilder.addSourceMap( mapFor( body, 3 ) );
        expect( () => build( txBuilder, [ spendFrom( script, 0, "bb" ) ] ) ).toThrow( /failed at src\/index\.pebble:3:9/ );
        expect( () => txBuilder.addSourceMap({ version: 2 }) ).toThrow( /unsupported source map version/ );
        expect( () => new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, { sourceMaps: [ "{" ] }) ).toThrow( /not valid JSON/ );
    });

    test("validatePhaseTwoVerbose reports the failure", () => {
        const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, { sourceMaps: [ mapFor( body, 3 ) ] });
        const tx = build( txBuilder, [ spendFrom( script, 0, "bb" ) ], () => {} );
        const [ result ] = txBuilder.validatePhaseTwoVerbose( tx );
        expect( result.failure?.location ).toMatchObject({ source: "src/index.pebble", line: 3, column: 9 });
    });
});
