import { Address, Credential, Script, UTxO, Value, defaultProtocolParameters } from "@harmoniclabs/cardano-ledger-ts";
import { UPLCEncoder, UPLCProgram, UPLCTerm, parseUPLCText } from "@harmoniclabs/uplc";
import { DataConstr, DataI } from "@harmoniclabs/plutus-data";
import { CEKError, parseSavedEvaluation, recordEvaluation, savedEvaluationTerm, SavedEvaluationJson } from "@harmoniclabs/plutus-machine";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TxBuilder, defaultMainnetGenesisInfos } from "..";

/**
 * saveFailedEvaluations: a failing script is saved, so a debugger can run it again.
 */

const VERSION: [ number, number, number ] = [ 1, 1, 0 ];

/** a PlutusV2 spending script: datum, redeemer, context; fails when the redeemer is 0 */
const failingBody = (): UPLCTerm => parseUPLCText(
    "(lam d (lam r (lam c (force [ [ [ (force (builtin ifThenElse)) [ [ (builtin equalsInteger) (con integer 0) ] [ (builtin unIData) r ] ] ] (delay (error)) ] (delay (con unit ())) ]))))"
);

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

function build( txBuilder: TxBuilder, inputs: ReturnType<typeof spendFrom>[] )
{
    return txBuilder.buildSync({
        inputs: [ ...inputs, { utxo: otherUtxo } ],
        collaterals: [ otherUtxo ],
        changeAddress: Address.fake
    });
}

describe("TxBuilder saveFailedEvaluations", () => {

    const script = scriptOf( failingBody() );

    test("a function receives every failing evaluation; it replays the same way", () => {
        const saved: SavedEvaluationJson[] = [];
        const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, {
            saveFailedEvaluations: ev => saved.push( ev )
        });
        expect( () => build( txBuilder, [ spendFrom( script, 0, "bb" ) ] ) ).toThrow( /consumed with Spend redeemer/ );

        expect( saved.length ).toBe( 1 );
        const [ json ] = saved;
        expect( json.type ).toBe( "plutus-script-evaluation" );
        expect( json.purpose ).toBe( "spend" );
        expect( json.scriptHash ).toBe( script.hash.toString() );
        expect( json.error ).toBe( "explicit error from uplc" );
        // datum, redeemer, context
        expect( json.args.length ).toBe( 3 );

        const ev = parseSavedEvaluation( JSON.parse( JSON.stringify( json ) ) );
        const replay = recordEvaluation( savedEvaluationTerm( ev ), { costModel: ev.costModel as any, budget: ev.budget } );
        expect( replay.result ).toBeInstanceOf( CEKError );
    });

    test("a directory gets one file per failing script, named in the error", () => {
        const dir = mkdtempSync( join( tmpdir(), "buildooor-failed-" ) );
        try {
            const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, { saveFailedEvaluations: dir } );
            let message = "";
            try { build( txBuilder, [ spendFrom( script, 0, "bb" ) ] ); }
            catch( e ) { message = ( e as Error ).message; }

            // <purpose>-<redeemer index>-<script hash>: the other input sorts first
            const files = readdirSync( dir );
            expect( files ).toEqual([ `spend-1-${script.hash.toString().slice( 0, 16 )}.json` ]);
            const file = join( dir, files[0] );
            expect( message ).toContain( `evaluation saved to ${file} (replay it: pebble debug --eval ${file})` );
            const ev = parseSavedEvaluation( readFileSync( file, "utf8" ) );
            expect([ ev.purpose, ev.index ]).toEqual([ "spend", 1 ]);
        }
        finally {
            rmSync( dir, { recursive: true, force: true } );
        }
    });

    test("successful scripts save nothing and evaluate as without the option", () => {
        const saved: SavedEvaluationJson[] = [];
        const withOption = build(
            new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos, { saveFailedEvaluations: ev => saved.push( ev ) }),
            [ spendFrom( script, 7, "cc" ) ]
        );
        const without = build( new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos ), [ spendFrom( script, 7, "cc" ) ] );
        expect( saved ).toEqual( [] );
        const units = ( tx: typeof without ) => tx.witnesses.redeemers!.map( r => [ r.execUnits.cpu.toString(), r.execUnits.mem.toString() ] );
        expect( units( withOption ) ).toEqual( units( without ) );
    });
});
