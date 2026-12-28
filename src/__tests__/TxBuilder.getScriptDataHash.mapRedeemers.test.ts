import { TxWitnessSet } from "@harmoniclabs/cardano-ledger-ts";
import { Cbor, CborArray, CborMap, CborObj, CborUInt } from "@harmoniclabs/cbor";
import { blake2b_256 } from "@harmoniclabs/crypto";
import { toHex } from "@harmoniclabs/uint8array-utils";
import { getScriptDataHash } from "../TxBuilder";

const exUnits = () => new CborArray([ new CborUInt( 1_000 ), new CborUInt( 2_000 ) ]);

// { [ mint, 0 ] => [ 42, [ 1000, 2000 ] ] }
const REDEEMERS_MAP = new CborMap([{
    k: new CborArray([ new CborUInt( 1 ), new CborUInt( 0 ) ]),
    v: new CborArray([ new CborUInt( 42 ), exUnits() ])
}]);

// [ [ mint, 0, 42, [ 1000, 2000 ] ] ]
const REDEEMERS_LIST = new CborArray([
    new CborArray([ new CborUInt( 1 ), new CborUInt( 0 ), new CborUInt( 42 ), exUnits() ])
]);

const DATUMS = new CborArray([ new CborUInt( 7 ) ]);

// the hash takes these bytes as they are
const LANGUAGE_VIEWS = new Uint8Array([ 0xa1, 0x02, 0x80 ]);

function witnessSet( redeemers: CborObj, datums?: CborObj ): TxWitnessSet
{
    return TxWitnessSet.fromCbor( toHex( Cbor.encode( new CborMap([
        ...( datums === undefined ? [] : [{ k: new CborUInt( 4 ), v: datums }] ),
        { k: new CborUInt( 5 ), v: redeemers },
    ]) ) ) );
}

function hashOf( ...parts: Uint8Array[] ): string
{
    return toHex( Uint8Array.from( blake2b_256( Uint8Array.from( parts.flatMap( part => Array.from( part ) ) ) ) ) );
}

describe( "getScriptDataHash with redeemers written as a map", () => {

    test( "covers the map, the datums and the language views", () => {
        const hash = getScriptDataHash( witnessSet( REDEEMERS_MAP, DATUMS ), LANGUAGE_VIEWS );
        expect( hash?.toString() ).toBe( hashOf( Cbor.encode( REDEEMERS_MAP ), Cbor.encode( DATUMS ), LANGUAGE_VIEWS ) );
    });

    test( "covers the map and the language views when there are no datums", () => {
        const hash = getScriptDataHash( witnessSet( REDEEMERS_MAP ), LANGUAGE_VIEWS );
        expect( hash?.toString() ).toBe( hashOf( Cbor.encode( REDEEMERS_MAP ), LANGUAGE_VIEWS ) );
    });

    test( "differs from the hash of the same redeemers written as a list", () => {
        const asList = getScriptDataHash( witnessSet( REDEEMERS_LIST, DATUMS ), LANGUAGE_VIEWS );
        expect( asList?.toString() ).toBe( hashOf( Cbor.encode( REDEEMERS_LIST ), Cbor.encode( DATUMS ), LANGUAGE_VIEWS ) );
        expect( asList?.toString() ).not.toBe( getScriptDataHash( witnessSet( REDEEMERS_MAP, DATUMS ), LANGUAGE_VIEWS )?.toString() );
    });
});
