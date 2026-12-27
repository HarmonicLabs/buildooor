import {
    Address, Credential, Hash28, Script, ScriptType, StakeAddress, UTxO, Value,
    defaultProtocolParameters,
    certificateFromCertificateLike,
    CertificateType
} from "@harmoniclabs/cardano-ledger-ts";
import { DataI } from "@harmoniclabs/plutus-data";
import { UPLCEncoder, UPLCProgram, parseUPLCText } from "@harmoniclabs/uplc";
import { TxBuilder, defaultMainnetGenesisInfos } from "..";

// The ledger's value conservation (Conway, `consumed == produced`):
//
//     inputs + withdrawals + refunds + mint  ==  outputs + fee + deposits + treasury donation
//
// The change output is what makes the two sides equal. A donation is on the produced side:
// it used to be left out, the change came out too big by exactly the donation, and the ledger
// refused the transaction (`ValueNotConservedUTxO`).
describe("treasury donation balancing", () => {

    const addr0 = Address.fromString(
        "addr_test1qzq55vqf303tduqa0f6r4rmamt2lxw5c98yp5rcyekl6aupgrkxchwfa7uzxtc4sssn4hdp8pdhpe0gvnl3tec8yzjsq5enqa4"
    );
    const addr1 = Address.fromString(
        "addr_test1qzq55vqf303tduqa0f6r4rmamt2lxw5c98yp5rcyekl6aupgrkxchwfa7uzxtc4sssn4hdp8pdhpe0gvnl3tec8yzjsq5enqa4"
    );
    const ownerPkh = addr0.paymentCreds.hash.toBuffer();

    const utxoFor = ( lovelace: number ): UTxO => new UTxO({
        utxoRef: { id: "ab".repeat( 32 ), index: 0 },
        resolved: { address: addr0, value: Value.lovelaces( lovelace ) }
    });

    const newBuilder = () => new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos );

    /** lovelace on each side of the ledger's balance, from the transaction alone */
    const sides = ( tx: any, inputLovelaces: bigint ) => ({
        consumed: inputLovelaces,
        produced: ( tx.body.outputs as any[] ).reduce( ( sum, o ) => sum + o.value.lovelaces, 0n )
            + tx.body.fee
            + BigInt( tx.body.donation ?? 0 ),
    });

    test( "the donation comes out of the change", () => {
        const inputLovelaces = 30_000_000;
        const donation = 5_000_000n;

        const tx = newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            changeAddress: addr0,
            requiredSigners: [ ownerPkh ],
            paymentToTreasury: donation
        });

        expect( tx.body.donation ).toBe( donation );
        expect( tx.body.outputs ).toHaveLength( 1 ); // only the change output
        // change == inputs - fee - donation
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( BigInt( inputLovelaces ) - tx.body.fee - donation );

        const { consumed, produced } = sides( tx, BigInt( inputLovelaces ) );
        expect( produced ).toBe( consumed );
    });

    test( "with outputs too: both sides of the ledger's balance are equal", () => {
        const inputLovelaces = 50_000_000;
        const donation = 7_000_000n;

        const tx = newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            outputs: [{ address: addr1, value: Value.lovelaces( 12_000_000 ) }],
            changeAddress: addr0,
            requiredSigners: [ ownerPkh ],
            paymentToTreasury: donation
        });

        expect( tx.body.outputs ).toHaveLength( 2 );
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( 12_000_000n );
        const { consumed, produced } = sides( tx, BigInt( inputLovelaces ) );
        expect( produced ).toBe( consumed );
    });

    test( "next to a registration deposit", () => {
        const inputLovelaces = 40_000_000;
        const donation = 3_000_000n;
        const deposit = 2_000_000n;

        const tx = newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            certificates: [{
                cert: certificateFromCertificateLike({
                    certType: CertificateType.RegistrationDeposit,
                    stakeCredential: Credential.keyHash( new Hash28( "00".repeat( 28 ) ) ),
                    deposit
                })
            }],
            changeAddress: addr0,
            requiredSigners: [ ownerPkh ],
            paymentToTreasury: donation
        });

        // change == inputs - fee - deposit - donation
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe(
            BigInt( inputLovelaces ) - tx.body.fee - deposit - donation
        );
    });

    test( "a donation the inputs cannot pay for is refused", () => {
        expect( () => newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( 10_000_000 ) }],
            changeAddress: addr0,
            requiredSigners: [ ownerPkh ],
            paymentToTreasury: 10_000_000n
        }) ).toThrow();
    });

    test( "no donation: the change is what it was", () => {
        const inputLovelaces = 30_000_000;
        const tx = newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            changeAddress: addr0,
            requiredSigners: [ ownerPkh ]
        });
        expect( tx.body.donation ).toBeUndefined();
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( BigInt( inputLovelaces ) - tx.body.fee );
    });

    // (the async `build` goes through the same balance)
    test( "`build` balances it as `buildSync` does", async () => {
        const inputLovelaces = 30_000_000;
        const donation = 5_000_000n;
        const tx = await newBuilder().build({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            changeAddress: addr0,
            requiredSigners: [ ownerPkh ],
            paymentToTreasury: donation
        });
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( BigInt( inputLovelaces ) - tx.body.fee - donation );
    });

    void StakeAddress;
});

// The other side of the same balance: rewards withdrawn are consumed, so they go to the
// change. A withdrawal of zero (the usual way to run a script) never showed it.
describe("withdrawn rewards balancing", () => {

    const addr0 = Address.fromString(
        "addr_test1qzq55vqf303tduqa0f6r4rmamt2lxw5c98yp5rcyekl6aupgrkxchwfa7uzxtc4sssn4hdp8pdhpe0gvnl3tec8yzjsq5enqa4"
    );
    const rewardAccount = new StakeAddress({
        network: "testnet",
        credentials: addr0.stakeCreds!.hash as any,
        type: "stakeKey"
    } as any);
    const utxoFor = ( lovelace: number ): UTxO => new UTxO({
        utxoRef: { id: "ab".repeat( 32 ), index: 0 },
        resolved: { address: addr0, value: Value.lovelaces( lovelace ) }
    });
    const newBuilder = () => new TxBuilder( defaultProtocolParameters, defaultMainnetGenesisInfos );

    test( "the rewards withdrawn go to the change", () => {
        const inputLovelaces = 30_000_000;
        const withdrawn = 5_000_000n;
        const tx = newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            changeAddress: addr0,
            withdrawals: [{ withdrawal: { rewardAccount, amount: withdrawn } }]
        });
        // change == inputs + withdrawn - fee
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( BigInt( inputLovelaces ) + withdrawn - tx.body.fee );
    });

    test( "a withdrawal of zero changes nothing", () => {
        const inputLovelaces = 30_000_000;
        const tx = newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            changeAddress: addr0,
            withdrawals: [{ withdrawal: { rewardAccount, amount: 0 } }]
        });
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( BigInt( inputLovelaces ) - tx.body.fee );
    });

    test( "withdrawn and donated in one transaction", () => {
        const inputLovelaces = 30_000_000;
        const withdrawn = 5_000_000n;
        const donation = 2_000_000n;
        const tx = newBuilder().buildSync({
            inputs: [{ utxo: utxoFor( inputLovelaces ) }],
            changeAddress: addr0,
            withdrawals: [{ withdrawal: { rewardAccount, amount: withdrawn } }],
            paymentToTreasury: donation
        });
        // change == inputs + withdrawn - fee - donation
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe(
            BigInt( inputLovelaces ) + withdrawn - tx.body.fee - donation
        );
    });
});

// From Dijkstra (protocol 12) a Plutus V1-V3 transaction accepts a withdrawal of exactly 0
// whatever the reward account holds. A nonzero withdrawal must drain the account exactly and
// can be invalidated by a direct deposit, so script withdrawals are written as zero.
describe( "script withdrawals after Dijkstra", () => {

    const addr0 = Address.fromString(
        "addr_test1qzq55vqf303tduqa0f6r4rmamt2lxw5c98yp5rcyekl6aupgrkxchwfa7uzxtc4sssn4hdp8pdhpe0gvnl3tec8yzjsq5enqa4"
    );
    const withdrawalScript = new Script(
        ScriptType.PlutusV2,
        UPLCEncoder.compile(
            new UPLCProgram(
                [1,0,0],
                parseUPLCText( "(lam a (lam b (con unit)))" )
            )
        )
    );
    const rewardAccount = new StakeAddress({
        network: "testnet",
        credentials: withdrawalScript.hash as any,
        type: "script"
    } as any);
    const utxoFor = ( lovelace: number, id: string ): UTxO => new UTxO({
        utxoRef: { id, index: 0 },
        resolved: { address: addr0, value: Value.lovelaces( lovelace ) }
    });
    const buildWith = ( major: number ) => new TxBuilder(
        { ...defaultProtocolParameters, protocolVersion: { major, minor: 0 } },
        defaultMainnetGenesisInfos
    ).buildSync({
        inputs: [{ utxo: utxoFor( 30_000_000, "ab".repeat( 32 ) ) }],
        collaterals: [ utxoFor( 5_000_000, "cd".repeat( 32 ) ) ],
        changeAddress: addr0,
        withdrawals: [{
            withdrawal: { rewardAccount, amount: 5_000_000n },
            script: { inline: withdrawalScript, redeemer: new DataI( 0 ) }
        }]
    });

    test( "protocol 11 keeps the requested withdrawal amount", () => {
        const tx = buildWith( 11 );
        expect( tx.body.withdrawals!.map[ 0 ].amount ).toBe( 5_000_000n );
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( 30_000_000n + 5_000_000n - tx.body.fee );
    });

    test( "protocol 12 writes a literal zero and balances without the reward", () => {
        const tx = buildWith( 12 );
        expect( tx.body.withdrawals!.map[ 0 ].amount ).toBe( 0n );
        expect( tx.body.outputs[ 0 ].value.lovelaces ).toBe( 30_000_000n - tx.body.fee );
    });
});
