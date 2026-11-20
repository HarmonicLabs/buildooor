import { Application, Builtin, Lambda, UPLCConst, UPLCProgram, UPLCTerm, UPLCVar, UPLCVersion, compileUPLC, parseUPLC } from "@harmoniclabs/uplc";
import { CEKConst, Machine } from "@harmoniclabs/plutus-machine";

/**
 * A script is serialised again whenever something is done to it off chain: a parameter is
 * applied, it is wrapped as a `Script`. `@harmoniclabs/uplc` 2.0.6 wrote an integer constant
 * from 2^31 up to 2^53 back as ANOTHER integer (it encoded it with 32-bit operators), so a
 * script holding one — a minimum of 10,000 ada in lovelace, a delay of 100 days in
 * milliseconds — went on chain as a different script, silently: `amount >= 10000000000`
 * became `amount >= 1410065408`. 2.0.7 fixed it; this is here so that an install which
 * resolves an older one is noticed.
 */
describe("integer constants survive a script being serialised again", () => {

    const version = new UPLCVersion( 1, 1, 0 );
    const roundTrip = ( term: UPLCTerm ): UPLCTerm => parseUPLC( compileUPLC( new UPLCProgram( version, term ) ), "flat" ).body;

    const integers = [
        BigInt( 0 ), BigInt( 1 ), BigInt( 2 ) ** BigInt( 31 ) - BigInt( 1 ),
        // where 2.0.6 went wrong
        BigInt( 2 ) ** BigInt( 31 ), BigInt( 2 ) ** BigInt( 32 ) - BigInt( 1 ), BigInt( 2 ) ** BigInt( 32 ),
        BigInt( "8640000000" ), BigInt( "9999999999" ), BigInt( "10000000000" ),
        BigInt( 2 ) ** BigInt( 53 ) - BigInt( 1 ),
        // and beyond
        BigInt( 2 ) ** BigInt( 53 ), BigInt( 2 ) ** BigInt( 63 ), BigInt( 2 ) ** BigInt( 64 ) + BigInt( 12345 ),
    ];

    test.each( integers.flatMap( n => [ n, -n ] ) )("%s", ( n ) => {
        const back = roundTrip( UPLCConst.int( n ) );
        expect( ( back as UPLCConst ).value ).toBe( n );
    });

    test("a parameter applied to a script that compares with 10,000 ada leaves the comparison as it was", () => {
        const minBond = BigInt( "10000000000" );
        // \ param amount -> lessThanEqualsInteger 10000000000 amount
        const script = new Lambda( new Lambda(
            new Application( new Application( Builtin.lessThanEqualInteger, UPLCConst.int( minBond ) ), new UPLCVar( 0 ) )
        ) );
        // compiled, read back, a parameter applied, written and read again: what `on chain` is
        const compiled = roundTrip( script );
        const onChain = roundTrip( new Application( compiled, UPLCConst.int( 7 ) ) );

        const accepts = ( amount: bigint ): boolean => {
            const result = Machine.evalSimple( new Application( onChain, UPLCConst.int( amount ) ) );
            if( !( result instanceof CEKConst ) ) throw new Error( "the script failed" );
            return result.value as boolean;
        };
        expect( accepts( minBond ) ).toBe( true );
        expect( accepts( minBond - BigInt( 1 ) ) ).toBe( false );
        // (2.0.6 accepted 1,410.065408 ada)
        expect( accepts( BigInt( "1410065408" ) ) ).toBe( false );
        expect( accepts( BigInt( "5000000000" ) ) ).toBe( false );
    });
});
