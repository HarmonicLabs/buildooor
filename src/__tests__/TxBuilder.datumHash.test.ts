import { Address, Credential, Hash32, Script, ScriptType, TxRedeemerTag, UTxO, Value, defaultProtocolParameters } from "@harmoniclabs/cardano-ledger-ts";
import { DataB, DataConstr, DataI, hashData } from "@harmoniclabs/plutus-data";
import { UPLCEncoder, UPLCProgram, parseUPLCText } from "@harmoniclabs/uplc";
import { TxBuilder, defaultMainnetGenesisInfos } from "..";
import { getSpendingScript } from "../TxBuilder/utils/getScript";
import { getScriptInfoData } from "../toOnChain/getSpendingPurposeData";

// An output that holds the HASH of its datum is spent with the datum among the
// transaction's witnesses. `build` runs the script with the datum it is given;
// validating the built transaction again must find it where a node does.

describe("spending an output whose datum is given by hash", () => {

    // a PlutusV3 script that accepts everything
    const script = new Script(
        ScriptType.PlutusV3,
        UPLCEncoder.compile( new UPLCProgram( [ 1, 1, 0 ], parseUPLCText( "(lam ctx (con unit ()))" ) ) )
    );
    const scriptAddr = Address.mainnet( Credential.script( script.hash ) );
    const datum = new DataConstr( 0, [ new DataB( "caffee" ), new DataI( 42 ) ] );

    const locked = new UTxO({
        utxoRef: { id: "bb".repeat( 32 ), index: 0 },
        resolved: { address: scriptAddr, value: Value.lovelaces( 5_000_000 ), datum: new Hash32( hashData( datum ) ) }
    });
    const wallet = new UTxO({
        utxoRef: { id: "aa".repeat( 32 ), index: 1 },
        resolved: { address: Address.fake, value: Value.lovelaces( 50_000_000 ) }
    });

    const txBuilder = new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos );
    const build = () => txBuilder.buildSync({
        inputs: [
            { utxo: locked, inputScript: { script, datum, redeemer: new DataI( 0 ) } },
            { utxo: wallet }
        ],
        collaterals: [ wallet ],
        changeAddress: Address.fake
    });

    test("the datum is among the witnesses of the built transaction", () => {
        const tx = build();
        expect( tx.witnesses.datums?.length ).toBe( 1 );
    });

    test("...and is the one the script is shown when the transaction is validated again", () => {
        const tx = build();
        // inputs are spent in the order of their references: the wallet's ("aa…") first
        const entry = getSpendingScript( tx, 1 );
        expect( entry?.script.hash.toString() ).toBe( script.hash.toString() );
        expect( entry?.datum ).toBeDefined();
        expect( hashData( entry!.datum! ) ).toEqual( hashData( datum ) );

        const rdmr = tx.witnesses.redeemers!.find( r => r.tag === TxRedeemerTag.Spend )!;
        const info = getScriptInfoData( rdmr, tx.body, "v3", entry!.datum );
        // Spending{ ref, Some datum }
        expect( Number( info.constr ) ).toBe( 1 );
        expect( Number( ( info.fields[1] as DataConstr ).constr ) ).toBe( 0 );
        expect( txBuilder.validatePhaseTwo( tx ) ).toBe( true );
    });

    test("control: an inline datum is still the output's own", () => {
        const inline = new UTxO({ utxoRef: locked.utxoRef, resolved: { address: scriptAddr, value: Value.lovelaces( 5_000_000 ), datum } });
        const tx = txBuilder.buildSync({
            inputs: [ { utxo: inline, inputScript: { script, datum: "inline", redeemer: new DataI( 0 ) } }, { utxo: wallet } ],
            collaterals: [ wallet ],
            changeAddress: Address.fake
        });
        expect( tx.witnesses.datums ?? [] ).toEqual( [] );
        expect( hashData( getSpendingScript( tx, 1 )!.datum! ) ).toEqual( hashData( datum ) );
    });
});
