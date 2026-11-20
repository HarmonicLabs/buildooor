import { getEd25519Signature_sync, deriveEd25519PublicKey_sync, verifyEd25519Signature_sync } from "@harmoniclabs/crypto";
import { Machine } from "@harmoniclabs/plutus-machine";
import { Application, Builtin, UPLCConst } from "@harmoniclabs/uplc";

// A node verifies an Ed25519 signature with libsodium, and a Plutus script's
// `verifyEd25519Signature` is that verification (PlutusCore.Crypto.Ed25519,
// `verifyEd25519Signature_V2`): it FAILS only when the key is not 32 bytes or the signature not
// 64, and otherwise ANSWERS — `False` for a signature whose first half is no point of the curve,
// like any other signature that does not verify.
//
// `@harmoniclabs/crypto` up to 0.3.1 threw "point isn't on curve" there, so the machine failed a
// script that a node runs to the end, and anything off chain that mirrors a script — a ledger
// checking a forced transaction's signature — crashed on bytes anyone can put on L1. 0.3.2 has
// the node's answers; this package requires it.
describe( "Ed25519 verification answers as a node does", () => {

    const key = new Uint8Array( 32 ).fill( 3 );
    const publicKey = deriveEd25519PublicKey_sync( key );
    const message = new Uint8Array([ 1, 2, 3, 4 ]);
    const good = getEd25519Signature_sync( message, key );
    // 64 bytes whose first 32 are not the encoding of a point
    const noPoint = new Uint8Array( 64 ).fill( 7 );

    test( "off chain: false, not an exception", () => {
        expect( verifyEd25519Signature_sync( good, message, publicKey ) ).toBe( true );
        expect( verifyEd25519Signature_sync( noPoint, message, publicKey ) ).toBe( false );
        // a key that is no point either
        expect( verifyEd25519Signature_sync( good, message, new Uint8Array( 32 ).fill( 0xee ) ) ).toBe( false );
        // one bit of a good signature flipped, in each half
        for( const at of [ 0, 40 ] )
        {
            const bad = good.slice(); bad[ at ] ^= 1;
            expect( verifyEd25519Signature_sync( bad, message, publicKey ) ).toBe( false );
        }
    });

    const run = ( k: Uint8Array, m: Uint8Array, s: Uint8Array ) => Machine.evalSimple(
        new Application( new Application( new Application(
            Builtin.verifyEd25519Signature,
            UPLCConst.byteString( k ) ),
            UPLCConst.byteString( m ) ),
            UPLCConst.byteString( s ) )
    );

    test( "in a script: the builtin returns False for it, and fails only on a wrong length", () => {
        expect( ( run( publicKey, message, good ) as any ).value ).toBe( true );
        expect( ( run( publicKey, message, noPoint ) as any ).value ).toBe( false );
        expect( ( run( new Uint8Array( 32 ).fill( 0xee ), message, good ) as any ).value ).toBe( false );
        // lengths are the only thing the builtin fails on
        expect( ( run( publicKey, message, good.slice( 0, 63 ) ) as any ).value ).toBeUndefined();
        expect( ( run( publicKey.slice( 0, 31 ), message, good ) as any ).value ).toBeUndefined();
    });
});
