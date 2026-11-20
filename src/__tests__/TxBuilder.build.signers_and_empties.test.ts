import {
    Address, Hash28, Tx, UTxO, Value,
    defaultProtocolParameters,
} from "@harmoniclabs/cardano-ledger-ts";
import { Cbor, CborMap, CborUInt } from "@harmoniclabs/cbor";
import { DataB, DataConstr, DataList } from "@harmoniclabs/plutus-data";
import { TxBuilder, defaultMainnetGenesisInfos } from "..";
import { getTxInfos } from "../toOnChain/getTxInfos";

// Two things a node sees differently from what a builder may write.
//
// 1. REQUIRED SIGNERS ARE A SET. The ledger keeps them as `Set (KeyHash 'Witness)` and hands a
//    script `txInfoSignatories = Set.toList ...`: ascending, each once, whatever order the body
//    lists them in. A script that searches the list pays for where its key is in it, so a builder
//    that evaluated with the caller's order measured another budget than the node's — a few
//    thousand steps too few, and the transaction was refused on chain for overspending. The body
//    and the script context both have them sorted now.
//
// 2. A FIELD THAT WOULD BE EMPTY IS NOT WRITTEN. Conway's body has no empty mint, certificates,
//    withdrawals or required signers: `mints: []` used to be written as a mint of nothing
//    (`09 00`), which a node refuses as not well formed, and `withdrawals: []` as an empty map
//    (`05 a0`), which makes the transaction read as one of an earlier era.
describe( "what a node reads: required signers as a set, no empty fields", () => {

    const addr0 = Address.fromString(
        "addr_test1qzq55vqf303tduqa0f6r4rmamt2lxw5c98yp5rcyekl6aupgrkxchwfa7uzxtc4sssn4hdp8pdhpe0gvnl3tec8yzjsq5enqa4"
    );
    const utxo = new UTxO({
        utxoRef: { id: "ab".repeat( 32 ), index: 0 },
        resolved: { address: addr0, value: Value.lovelaces( 30_000_000 ) }
    });
    const newBuilder = () => new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos );

    const low = new Hash28( "01".repeat( 28 ) );
    const mid = new Hash28( "7f".repeat( 28 ) );
    const high = new Hash28( "fe".repeat( 28 ) );
    const hexes = ( hs: { toString(): string }[] | undefined ) => ( hs ?? [] ).map( h => h.toString() );

    test( "the body lists them in ascending order, each once", () => {
        const tx = newBuilder().buildSync({
            inputs: [{ utxo }],
            changeAddress: addr0,
            requiredSigners: [ high, low, mid, low ]
        });
        expect( hexes( tx.body.requiredSigners ) ).toEqual( hexes([ low, mid, high ]) );
    });

    test( "a script is shown them in ascending order, whatever order a transaction body has them in", () => {
        // a body somebody else wrote, with the signers out of order: still a valid transaction
        const built = newBuilder().buildSync({ inputs: [{ utxo }], changeAddress: addr0, requiredSigners: [ low ] });
        const body = built.body as any;
        const unsorted = new Tx({
            ...built,
            body: new ( body.constructor )({ ...body, inputs: body.inputs, outputs: body.outputs, fee: body.fee, requiredSigners: [ high, low, mid, low ] }),
        } as any );
        expect( hexes( unsorted.body.requiredSigners ) ).toEqual( hexes([ high, low, mid, low ]) );

        const { v3 } = getTxInfos( unsorted, defaultMainnetGenesisInfos );
        // TxInfo (V3): inputs, reference inputs, outputs, fee, mint, certs, withdrawals, range, signatories, ...
        const signatories = ( v3 as DataConstr ).fields[ 8 ] as DataList;
        const bytesOf = ( d: unknown ): Uint8Array => { const raw: any = ( d as DataB ).bytes; return raw instanceof Uint8Array ? raw : raw.toBuffer(); };
        expect( signatories.list.map( d => Buffer.from( bytesOf( d ) ).toString( "hex" ) ) ).toEqual( hexes([ low, mid, high ]) );
    });

    test( "no required signers, no field", () => {
        const tx = newBuilder().buildSync({ inputs: [{ utxo }], changeAddress: addr0, requiredSigners: [] });
        expect( tx.body.requiredSigners ).toBeUndefined();
        // key 14 of the body map is absent from the bytes a node reads
        expect( Tx.fromCbor( tx.toCbor() ).body.requiredSigners ).toBeUndefined();
    });

    test( "empty lists of mints, certificates and withdrawals leave their fields out of the body", () => {
        const tx = newBuilder().buildSync({
            inputs: [{ utxo }],
            changeAddress: addr0,
            mints: [],
            certificates: [],
            withdrawals: []
        });
        expect( tx.body.mint ).toBeUndefined();
        expect( tx.body.certs ).toBeUndefined();
        expect( tx.body.withdrawals ).toBeUndefined();

        // ...and from its bytes: the body is a map with the inputs (0), the outputs (1) and the fee (2) only
        const read = Tx.fromCbor( tx.toCbor() );
        expect( read.body.mint ).toBeUndefined();
        expect( read.body.certs ).toBeUndefined();
        expect( read.body.withdrawals ).toBeUndefined();
        const keys = ( Cbor.parse( tx.body.toCborBytes() ) as CborMap ).map.map( entry => Number( ( entry.k as CborUInt ).num ) );
        // certificates (4), withdrawals (5), mint (9), required signers (14)
        for( const key of [ 4, 5, 9, 14 ] ) expect( keys ).not.toContain( key );
        expect( keys ).toEqual( expect.arrayContaining([ 0, 1, 2 ]) );
    });
});
