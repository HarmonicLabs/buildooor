import { fromHex, fromUtf8, isUint8Array, lexCompare, toHex } from "@harmoniclabs/uint8array-utils";
import { keepRelevant } from "./keepRelevant";
import { GenesisInfos, NormalizedGenesisInfos, defaultMainnetGenesisInfos, defaultPreprodGenesisInfos, isGenesisInfos, isNormalizedGenesisInfos, normalizedGenesisInfos } from "./GenesisInfos";
import { isCostModelsV2, isCostModelsV1, costModelsToLanguageViewCbor, isCostModelsV3, defaultV3Costs, CostModelsToLanguageViewCborOpts } from "@harmoniclabs/cardano-costmodels-ts";
import { Tx, Value, TxOut, TxRedeemerTag, ScriptType, UTxO, VKeyWitness, Script, BootstrapWitness, TxRedeemer, Hash32, TxIn, Hash28, AuxiliaryData, TxWitnessSet, getNSignersNeeded, txRedeemerTagToString, ScriptDataHash, TxBody, CredentialType, canBeHash32, VotingProcedures, ProposalProcedure, InstantRewardsSource, LitteralScriptType, defaultProtocolParameters, ITxOut, TxMetadatumList, TxMetadatumMap, TxMetadatumText, TxMetadata, PlutusScriptType, ValueUnits, CertificateType } from "@harmoniclabs/cardano-ledger-ts";
import { CborString, Cbor, CborArray, CanBeCborString, CborPositiveRational, CborMap, CborUInt } from "@harmoniclabs/cbor";
import { blake2b_256 } from "@harmoniclabs/crypto";
import { Data, dataToCborObj, DataConstr, dataToCbor, DataI } from "@harmoniclabs/plutus-data";
import { Machine, ExBudget, CEKConst, CEKValue, CEKValueObj, CEKError, ScriptFailure, UPLCSourceMap, evaluateWithSourceMap, formatCodeFrame, formatFailureStack, formatSourceLocation, parseSourceMap, SavedEvaluationJson, savedEvaluationToJson } from "@harmoniclabs/plutus-machine";
import { UPLCTerm, UPLCDecoder, Application, UPLCConst, ErrorUPLC, parseUPLC, ConstTyTag, UPLCProgram } from "@harmoniclabs/uplc";
import { POSIXToSlot, getTxInfos, slotToPOSIX } from "../toOnChain";
import { ITxBuildArgs, ITxBuildOptions, ITxBuildInput, ITxBuildSyncOptions, txBuildOutToTxOut, normalizeITxBuildArgs, NormalizedITxBuildInput, NormalizedITxBuildArgs } from "../txBuild";
import { CanBeUInteger, forceBigUInt, canBeUInteger, unsafeForceUInt } from "../utils/ints";
import { freezeAll, defineReadOnlyProperty, definePropertyIfNotPresent, hasOwn, isObject } from "@harmoniclabs/obj-utils";
import { TxBuilderRunner } from "./TxBuilderRunner/TxBuilderRunner";
import { ITxRunnerProvider } from "./IProvider";
import { CanBeData, canBeData, forceData } from "../utils/CanBeData";
import { getScriptInfoData, getSpendingPurposeData } from "../toOnChain/getSpendingPurposeData";
import { TxBuilderProtocolParams, ValidatedTxBuilderProtocolParams, completeTxBuilderProtocolParams } from "./TxBuilderProtocolParams";
import { ChangeInfos } from "../txBuild/ChangeInfos/ChangeInfos";
import { estimateMaxSignersNeeded, scriptTypeToDataVersion } from "./utils";
import { cborFromRational } from "../utils/Rational";
import { tieredRefScriptFee } from "./utils/refScriptFee";
import { stringify } from "../utils/stringify";
import { getCeritficateScript, getMintingScript, getProposingScript, getSpendingScript, getVotingScript, getWithdrawalScript } from "./utils/getScript";

type ScriptLike = {
    hash: string,
    bytes: Uint8Array
}

// const scriptCache: { [x: string]: UPLCTerm } = {};

function getScriptLikeProgram( scriptLike: ScriptLike ): UPLCProgram
{
    return UPLCDecoder.parse(
        scriptLike.bytes,
        "flat"
    );
}

/** whether an evaluation result is an error (any copy of plutus-machine) */
function isEvaluationError( result: CEKValueObj ): boolean
{
    if( result instanceof CEKError || result instanceof ErrorUPLC ) return true;
    const keys = Object.keys( result );
    return keys.includes( "msg" ) && keys.includes( "addInfos" );
}

/**
 * Optional safety margins. Both default to 1, which is the exact behaviour without options.
 */
export interface TxBuilderOptions {
    /**
     * Multiplies the size-based part of the minimum fee (linear fee, reference-script fee,
     * expected witnesses). Use it when the fee estimate may come in short; overpaying by a
     * fraction of an ADA is cheaper than a rejected transaction.
     */
    feeMargin?: number
    /**
     * Bytes one expected vkey witness adds to the tx CBOR (map entry + set tag +
     * array + key/signature objects). Default 104 for an ed25519 pair. On PQ
     * networks set it to the CIP-0206 pair size (ML-DSA-44 object pair: 3753)
     * so calcMinFee charges the real witnesses.
     */
    assumedVkeyWitnessBytes?: number
    /**
     * Multiplies the execution units each redeemer declares. Local evaluation can differ
     * slightly from the node's; declaring exactly the measured budget then fails with
     * "overspending the budget". The script fee is computed from the declared units, so the
     * margin is always paid for.
     */
    exUnitsMargin?: number
    /**
     * Source maps of the scripts this builder runs (a Pebble project's `out/out.flat.map`,
     * as JSON text or parsed). When a script fails, the error and the `onScriptInvalid` /
     * `onScriptResult` callbacks say where it failed in the source. A map matches its script
     * with or without parameters applied; scripts without a map fail as before.
     */
    sourceMaps?: ( UPLCSourceMap | string | object )[]
    /**
     * Saves every script evaluation that fails, so a debugger can run it again
     * (`pebble debug --eval <file>`): a directory to write `<purpose>-<index>-<script hash>.json`
     * files to (Node.js only), or a function given each evaluation. The thrown error names the
     * file. Saving never changes the build's outcome.
     */
    saveFailedEvaluations?: string | ( ( evaluation: SavedEvaluationJson ) => void )
}

/** what `evalScript` knows about the evaluation it runs */
interface ScriptEvaluationInfo {
    purpose: string;
    index: number;
    scriptHash: string;
}

function normalizeMargin( m: number | undefined ): number
{
    return typeof m === "number" && Number.isFinite( m ) && m > 1 ? m : 1;
}

/** `ceil( n * margin )`; returns `n` unchanged when `margin` is 1 */
export function applyMargin( n: bigint, margin: number ): bigint
{
    if( margin === 1 ) return n;
    // scale through a fixed-point integer to stay exact for large values
    const SCALE = BigInt( 1_000_000 );
    const m = BigInt( Math.ceil( margin * 1_000_000 ) );
    return ( n * m + SCALE - BigInt( 1 ) ) / SCALE;
}

export function applyExUnitsMargin( budget: ExBudget, margin: number ): ExBudget
{
    if( margin === 1 ) return budget;
    return new ExBudget({
        mem: applyMargin( budget.mem, margin ),
        cpu: applyMargin( budget.cpu, margin )
    });
}

/** the major protocol version the parameters name, if they name one */
function protocolMajorOf( protocolParameters: unknown ): number | undefined
{
    const v: any = ( protocolParameters as any )?.protocolVersion;
    const major = Array.isArray( v ) ? v[0] : v?.major;
    const n = Number( major );
    return Number.isFinite( n ) && n > 0 ? n : undefined;
}

export class TxBuilder
{
    readonly protocolParamters!: ValidatedTxBuilderProtocolParams
    readonly genesisInfos?: NormalizedGenesisInfos
    readonly options!: Readonly<Required<TxBuilderOptions>>

    setGenesisInfos!: ( geneisInfos: GenesisInfos ) => void;

    runWithProvider( provider: Partial<ITxRunnerProvider> ): TxBuilderRunner
    {
        return new TxBuilderRunner( this, provider );
    }

    private cek: Machine;
    /** the machine's cost model, for evaluating a failed script again (`locateScriptFailure`) */
    private costModel: ConstructorParameters<typeof Machine>[0];
    private pp: ValidatedTxBuilderProtocolParams;
    private sourceMaps: UPLCSourceMap[];
    private protocolMajor: number | undefined;

    constructor(
        protocolParamters?: Readonly<TxBuilderProtocolParams>,
        genesisInfos?: GenesisInfos,
        options?: TxBuilderOptions
    )
    {
        // parsed once: an invalid map fails here, not in the middle of a build
        this.sourceMaps = ( options?.sourceMaps ?? [] ).map( m => parseSourceMap( m ) );
        const assumedVkeyWitnessBytes =
            Number.isInteger( options?.assumedVkeyWitnessBytes ) &&
            ( options!.assumedVkeyWitnessBytes! ) >= 0 ?
            ( options!.assumedVkeyWitnessBytes! ) : 104;
        defineReadOnlyProperty(
            this,
            "options",
            Object.freeze({
                feeMargin: normalizeMargin( options?.feeMargin ),
                exUnitsMargin: normalizeMargin( options?.exUnitsMargin ),
                assumedVkeyWitnessBytes,
                sourceMaps: Object.freeze( this.sourceMaps.slice() ) as UPLCSourceMap[],
                saveFailedEvaluations: options?.saveFailedEvaluations as any
            })
        );

        let _genesisInfos: NormalizedGenesisInfos | undefined = undefined;
        const _setGenesisInfos = ( genInfos: GenesisInfos ): void => {
            if( !isGenesisInfos( genInfos ) ) return;

            _genesisInfos = freezeAll( normalizedGenesisInfos( genInfos ) );
        }
        _setGenesisInfos( genesisInfos! );
        Object.defineProperties(
            this,
            {
                genesisInfos: {
                    get: () => _genesisInfos,
                    set: _setGenesisInfos,
                    enumerable: true,
                    configurable: false
                },
                setGenesisInfos: {
                    value: _setGenesisInfos,
                    writable: false,
                    enumerable: true,
                    configurable: false
                }
            }
        );

        const pp = completeTxBuilderProtocolParams( protocolParamters );
        this.pp = pp;
        this.protocolMajor = protocolMajorOf( protocolParamters );
        
        defineReadOnlyProperty(
            this,
            "protocolParamters",
            freezeAll( protocolParamters )
        );

        const costmdls = pp.costModels;
        const costs = isCostModelsV3( costmdls.PlutusScriptV3 ) ? costmdls.PlutusScriptV3 :
            isCostModelsV2( costmdls.PlutusScriptV2 ) ? costmdls.PlutusScriptV2 :
            isCostModelsV1( costmdls.PlutusScriptV1 ) ? costmdls.PlutusScriptV1 :
            defaultV3Costs;

        this.costModel = { ...costs };
        // The numbers are the cost model's; the functions they go into are the protocol version's
        // (at version 11 `divideInteger` and `modInteger` stopped costing a constant when their first
        // argument is the smaller one). Parameters that name no version get the latest the machine knows.
        this.cek = new Machine({ ...costs }, pp.maxTxExecutionUnits, { majorProtocolVersion: this.protocolMajor } );
    }

    /**
     * Adds the source map of a script (see the `sourceMaps` option): failures of that script
     * then say where they failed in its source.
     */
    addSourceMap( map: UPLCSourceMap | string | object ): void
    {
        this.sourceMaps.push( parseSourceMap( map ) );
    }

    /**
     * Evaluates `program` applied to `args`. When it fails and a source map describes it,
     * `failure` says where (see `locateScriptFailure`); without source maps nothing is added.
     * A failure is saved when `saveFailedEvaluations` says so (`savedTo`).
     */
    private evalScript( cek: Machine, program: UPLCProgram, args: Data[], info?: ScriptEvaluationInfo ): {
        result: CEKValueObj;
        budgetSpent: ExBudget;
        logs: string[];
        failure?: ScriptFailure;
        sourceMap?: UPLCSourceMap;
        savedTo?: string;
    }
    {
        let term: UPLCTerm = program.body;
        for( const arg of args ) term = new Application( term, UPLCConst.data( arg ) );

        const save = this.options.saveFailedEvaluations;
        const budgetBefore = this.sourceMaps.length > 0 || save !== undefined ? cek.remainingBudget.clone() : undefined;
        const evaluated = cek.eval( term );
        if( budgetBefore === undefined || !isEvaluationError( evaluated.result ) ) return evaluated;

        const located = this.sourceMaps.length > 0 ? this.locateScriptFailure( term, program, budgetBefore ) : undefined;
        const savedTo = save === undefined ? undefined : this.saveFailedEvaluation(
            save,
            program,
            args,
            budgetBefore,
            info,
            ( evaluated.result as any )?.msg,
            located?.failure
        );
        return {
            ...evaluated,
            ...( located ?? {} ),
            ...( savedTo !== undefined ? { savedTo } : {} )
        };
    }

    /**
     * Saves a failed evaluation (see `saveFailedEvaluations`); returns the file written, if any.
     * Saving is a courtesy: it never replaces the script's own error.
     */
    private saveFailedEvaluation(
        save: string | ( ( evaluation: SavedEvaluationJson ) => void ),
        program: UPLCProgram,
        args: Data[],
        budget: ExBudget,
        info: ScriptEvaluationInfo | undefined,
        error: string | undefined,
        failure: ScriptFailure | undefined
    ): string | undefined
    {
        try {
            const json = savedEvaluationToJson({
                program,
                args,
                budget,
                costModel: this.costModel,
                ...( info ?? {} ),
                ...( typeof error === "string" ? { error } : {} ),
                ...( failure?.location !== undefined ? { location: failure.location } : {} ),
            });
            if( typeof save === "function" )
            {
                save( json );
                return undefined;
            }
            const fs = nodeFs();
            if( fs === undefined ) return undefined;
            const dir = save.replace( /[\\/]+$/, "" );
            const name = info === undefined
                ? "evaluation.json"
                : `${info.purpose}-${info.index}-${info.scriptHash.slice( 0, 16 )}.json`;
            fs.mkdirSync( dir, { recursive: true } );
            const file = dir + "/" + name;
            fs.writeFileSync( file, JSON.stringify( json, undefined, 2 ) );
            return file;
        }
        catch {
            return undefined;
        }
    }

    /**
     * Where the failed evaluation of `term` (the script with its arguments applied) failed in
     * the source: the first source map that describes the script; `undefined` if none does.
     * When the compiler removed the script's traces (Pebble's `removeTraces`), `logs` has them
     * back, from the map. The script runs again on another machine, with the same cost model
     * and the budget that was left for it, so this builder's machine is left as it was.
     */
    private locateScriptFailure( term: UPLCTerm, program: UPLCProgram, budget: ExBudget ): { failure: ScriptFailure, sourceMap: UPLCSourceMap, logs?: string[] } | undefined
    {
        for( const sourceMap of this.sourceMaps )
        {
            try {
                const again = evaluateWithSourceMap({
                    term,
                    map: sourceMap,
                    version: program.version,
                    costModel: this.costModel,
                    budget
                });
                if( !again.mapped || again.failure === undefined ) continue;
                return {
                    failure: again.failure,
                    sourceMap,
                    ...( ( sourceMap.traces?.length ?? 0 ) > 0 ? { logs: again.logs } : {} )
                };
            }
            // locating is a courtesy: it never replaces the script's own error
            catch {}
        }
        return undefined;
    }

    /**
     * `true` when the protocol parameters name a protocol version before 9 (Conway).
     * Unknown versions count as Conway or later.
     */
    private isPreConway(): boolean
    {
        return this.protocolMajor !== undefined && this.protocolMajor < 9;
    }

    /**
     * From Dijkstra (protocol major 12) a transaction with Plutus V1-V3 scripts
     * accepts a withdrawal of exactly zero no matter the reward account's balance.
     * A script withdrawal that names an amount can be invalidated by a direct
     * deposit into the same reward account, so script withdrawals default to zero.
     */
    private isDijkstraOrLater(): boolean
    {
        return this.protocolMajor !== undefined && this.protocolMajor >= 12;
    }

    resetMachine(): void
    {
        this.cek.resetBudget( this.pp.maxTxExecutionUnits );
        this.cek.resetLogs();
    }

    keepRelevant(
        requestedOutputSet: Value | ValueUnits,
        initialUTxOSet: ITxBuildInput[],
        minimumLovelaceRequired: CanBeUInteger = 5_000_000,
    ): ITxBuildInput[]
    {
        return keepRelevant(
            requestedOutputSet,
            initialUTxOSet,
            minimumLovelaceRequired
        );
    }

    private calcLinearFee( tx: Tx | CborString ): bigint
    {
        return (
            forceBigUInt( this.protocolParamters.txFeePerByte ) *
            BigInt(
                (tx instanceof Tx ? tx.toCbor() : tx ).length
                + 2 // for good measure
            ) +
            forceBigUInt( this.protocolParamters.txFeeFixed )
        );
    }

    calcMinFee( tx: Tx, minimum?: CanBeUInteger | undefined ): bigint
    {
        // like txNonDistinctRefScriptsSize: spent and reference inputs as one set of outputs,
        // so a UTxO in both counts once, but the same script on two UTxOs counts twice
        const inputs = new Map<string, UTxO>();
        for( const utxo of [ ...tx.body.inputs, ...(tx.body.refInputs ?? []) ] )
            inputs.set( utxo.utxoRef.toString(), utxo );

        const totRefScriptBytes = [ ...inputs.values() ]
        .reduce((sum, utxo) => {
            if( utxo.resolved.refScript )
            return sum + BigInt(
                utxo.resolved.refScript.toCbor().length
                + 10 // second Cbor wrap
            );

            return sum;
        }, BigInt( 0 ) );

        const minRefScriptFee = tieredRefScriptFee(
            totRefScriptBytes,
            this.protocolParamters.minfeeRefScriptCostPerByte ??
            cborFromRational( defaultProtocolParameters.minfeeRefScriptCostPerByte )
        );

        const minFeeMultiplier = forceBigUInt( this.protocolParamters.txFeePerByte );
        
        const nVkeyWits = BigInt( estimateMaxSignersNeeded( tx ) );
      
        const minFee = this.calcLinearFee( tx ) +
            minRefScriptFee +
            // consider also vkeys witnesses to be added
            // each classical vkey witness has a fixed size of ~104 cbor bytes
            // (map key + set tag + array tag + 34 bytes of length 32 vkey + 67 bytes of length 64 signature);
            // on PQ networks `assumedVkeyWitnessBytes` carries the CIP-0206 pair size instead.
            // we also add 2 for possible unwanted encoding
            BigInt( this.options.assumedVkeyWitnessBytes ) * nVkeyWits * minFeeMultiplier +
            // we add some more bytes for the array tag
            BigInt( nVkeyWits < 24 ? 1 : (nVkeyWits < 256 ? 2 : 4) ) * minFeeMultiplier;

        const marginedFee = applyMargin( minFee, this.options.feeMargin );

        if( !canBeUInteger( minimum ) ) return marginedFee;

        const min = forceBigUInt( minimum );

        return marginedFee < min ? min : marginedFee;
    }

    getMinimumOutputLovelaces( tx_out: TxOut | CanBeCborString ): bigint
    {
        let size = BigInt( 0 );
        if( tx_out instanceof TxOut ) tx_out = tx_out.toCbor();

        if( typeof tx_out === "string" ) size = BigInt( Math.ceil( tx_out.length / 2 ) );
        else if( tx_out instanceof Uint8Array ) size = BigInt( tx_out.length );

        // Babbage-era min-UTxO rule (CIP-55): (160 + |serialized_output|) * coinsPerUTxOByte.
        // The constant 160-byte overhead accounts for the transaction input and the
        // entry in the UTxO map data structure (20 words * 8 bytes).
        // https://cips.cardano.org/cip/CIP-55
        return BigInt( this.protocolParamters.utxoCostPerByte ) * (size + BigInt(160));
    }

    addMinLovelacesIfMissing( txOut: TxOut ): TxOut
    {
        if( txOut.value.lovelaces > 0 ) return txOut.clone();

        return this.minimizeLovelaces({
            address: txOut.address,
            value: Value.add(
                // we add 1_000_000 lovelaces to the minimum output lovelaces to avoid rounding issues
                // this additional ADA is likely removed in `minimizeLovelaces`
                Value.lovelaces( this.getMinimumOutputLovelaces( txOut ) + BigInt( 1_000_000 ) ),
                txOut.value
            ),
            datum: txOut.datum,
            refScript: txOut.refScript
        });
    }

    minimizeLovelaces( out: ITxOut, increment: bigint | number = 0 ): TxOut
    {
        increment = BigInt(
            typeof increment === "number" ? increment :
            typeof increment === "bigint" ? increment :
            0
        );

        const o = out instanceof TxOut ? out : txBuildOutToTxOut( out )

        const zeroAdaValue = Value.sub( o.value, Value.lovelaces( o.value.lovelaces ) ); 
        // Measure size with the coin field forced to its 9-byte CBOR varint
        // worst case (`2^64 - 1`). This makes the result a true upper bound
        // on the size of the final TxOut once we write `minLovelaces` back
        // into the coin field, eliminating the coin-varint chicken-and-egg.
        // It also covers the 1-byte transition from bare-multiasset Value
        // (when input had `lovelaces == 0`) to `[coin, multiasset]` form.
        const measureOut = new TxOut({
            address: o.address,
            value: Value.add(
                zeroAdaValue,
                Value.lovelaces( BigInt( "0xffffffffffffffff" ) )
            ),
            datum: o.datum,
            refScript: o.refScript
        });
        const minLovelaces = this.getMinimumOutputLovelaces( measureOut );

        return new TxOut({
            address: o.address,
            value: 
            Value.add(
                zeroAdaValue,
                Value.lovelaces( minLovelaces + increment )
            ),
            datum: o.datum,
            refScript: o.refScript
        });
    }

    private balanceCertDeposits(
        certificates: NormalizedITxBuildArgs["certificates"],
        totInputValue: Value,
        requiredOutputValue: Value
    ): { balancedTotInputValue: Value, balancedRequiredOutputValue: Value }
    {
        let totRegistrationDeposit = BigInt( 0 );
        let totRefundedDeposit = BigInt( 0 );

        const ensureDeposit = ( name: "stakeAddressDeposit" | "drepDeposit" ): bigint => {
            const v = this.pp[ name ];
            if( v === undefined ) throw new Error(
                `missing protocolParamters.${name}; required to balance cert-bearing tx`
            );
            return BigInt( v );
        };

        for( const { cert } of (certificates ?? []) )
        {
            // Conway-era certs carry the deposit/refund on `deposit`
            // (the *Deposit certs) or `coin` (the *Deleg / *Drep certs)
            // — same semantic, different field name in cardano-ledger-ts.
            // CertPoolRegistration / CertPoolRetirement: out of scope — pool deposit
            // is paid only on first registration, and _initBuild can't disambiguate
            // first-vs-update without on-chain state. See CONWAY_CERT_DEPOSITS_TXBUILDER_FIX.md.
            // ConwayMoveInstantRewardsCert: no deposit, skip.
            switch( cert.certType )
            {
                case CertificateType.RegistrationDeposit:
                    totRegistrationDeposit += BigInt( cert.deposit );
                    break;
                case CertificateType.UnRegistrationDeposit:
                    totRefundedDeposit += BigInt( cert.deposit );
                    break;
                case CertificateType.StakeRegistrationDeleg:
                case CertificateType.VoteRegistrationDeleg:
                case CertificateType.StakeVoteRegistrationDeleg:
                case CertificateType.RegistrationDrep:
                    totRegistrationDeposit += BigInt( cert.coin );
                    break;
                case CertificateType.UnRegistrationDrep:
                    totRefundedDeposit += BigInt( cert.coin );
                    break;
                case CertificateType.StakeRegistration:
                    totRegistrationDeposit += ensureDeposit( "stakeAddressDeposit" );
                    break;
                case CertificateType.StakeDeRegistration:
                    totRefundedDeposit += ensureDeposit( "stakeAddressDeposit" );
                    break;
            }
        }

        return {
            balancedTotInputValue: totRefundedDeposit > BigInt( 0 )
                ? Value.add( totInputValue, Value.lovelaces( totRefundedDeposit ) )
                : totInputValue,
            balancedRequiredOutputValue: totRegistrationDeposit > BigInt( 0 )
                ? Value.add( requiredOutputValue, Value.lovelaces( totRegistrationDeposit ) )
                : requiredOutputValue
        };
    }

    /**
     * the consumed side of the ledger's balance with the rewards withdrawn, the produced
     * side with the treasury donation (see `_initBuild`)
     */
    private balanceWithdrawalsAndDonation(
        withdrawals: NormalizedITxBuildArgs["withdrawals"],
        paymentToTreasury: CanBeUInteger | undefined,
        totInputValue: Value,
        requiredOutputValue: Value
    ): { balancedTotInputValue: Value, balancedRequiredOutputValue: Value }
    {
        let totWithdrawn = BigInt( 0 );
        for( const { withdrawal } of ( withdrawals ?? [] ) ) totWithdrawn += forceBigUInt( withdrawal.amount );

        const donation = paymentToTreasury === undefined ? BigInt( 0 ) : forceBigUInt( paymentToTreasury );

        return {
            balancedTotInputValue: totWithdrawn > BigInt( 0 )
                ? Value.add( totInputValue, Value.lovelaces( totWithdrawn ) )
                : totInputValue,
            balancedRequiredOutputValue: donation > BigInt( 0 )
                ? Value.add( requiredOutputValue, Value.lovelaces( donation ) )
                : requiredOutputValue
        };
    }

    /**
     *
     * @param slotN number of the slot
     * @returns POSIX time in **milliseconds**
     */
    slotToPOSIX( slot: CanBeUInteger, genesisInfos?: GenesisInfos ): number
    {
        const gInfos = genesisInfos ? normalizedGenesisInfos( genesisInfos ) : this.genesisInfos;
        if( gInfos === undefined )
        {
            throw new Error("can't convert slot to POSIX time because genesis infos are missing");
        }

        return slotToPOSIX(
            unsafeForceUInt( slot ),
            gInfos
        );
    }

    /**
     * 
     * @param POSIX POSIX time in milliseconds
     */
    posixToSlot( POSIX: CanBeUInteger, genesisInfos?: GenesisInfos  ): number
    {
        const gInfos = genesisInfos ? normalizedGenesisInfos( genesisInfos ) : this.genesisInfos;
        if( gInfos === undefined )
        {
            throw new Error("can't convert POSIX to slot time because genesis infos are missing");
        }

        return POSIXToSlot(
            unsafeForceUInt( POSIX ),
            gInfos
        );
    }

    /**
     * here mainly for forward compability
     * 
     * internally calls `buildSync` so really what `build` is doing is wrapping it in a `Promise`
     * 
     * In future this method might implement multi-threading using `Worker`s
     */
    async build(
        buildArgs: ITxBuildArgs,
        buildOpts: ITxBuildOptions = {}
    ): Promise<Tx>
    {
        return this.buildSync( buildArgs, buildOpts );
    }

    /**
     * replaces the redeemers and clears vkeyWitnesses in the witness set
     * and re-computes the `scriptDataHash` in the body
     * 
     * the input transaction is readonly and is not modified
     * 
     * **A NEW TRANSACTION IS CREATED** with vkey witness set empty
     * (the new transaction is unsigned)
     * 
     * to summarize, the new transaction differs in:
     * 1) `tx.body.scriptDataHash`
     * 2) `tx.witnesses.redeemers`
     * 3) `tx.witnesses.vkeyWitnesses` (empty)
     */
    overrideTxRedeemers(
        tx: Tx,
        newRedeemers: TxRedeemer[],
        opts: CostModelsToLanguageViewCborOpts = { mustHaveV3: true }
    ): Tx
    {
        // the script data hash commits to the redeemers in the witness set,
        // so it must be computed from the witness set carrying `newRedeemers`
        const witnesses = new TxWitnessSet({
            ...tx.witnesses,
            vkeyWitnesses: [],
            redeemers: newRedeemers
        });
        return new Tx({
            ...tx,
            body: new TxBody({
                ...tx.body,
                scriptDataHash: getScriptDataHash(
                    witnesses,
                    costModelsToLanguageViewCbor(
                        this.protocolParamters.costModels,
                        opts
                    )
                )
            }),
            witnesses
        });
    }

    buildSync(
        buildArgs: ITxBuildArgs,
        {
            onScriptInvalid,
            onScriptResult,
            ...otps
        }: ITxBuildSyncOptions = {}
    ): Tx
    {
        const _initBuild = this.initTxBuild( buildArgs );

        const {
           // tx,
            scriptsToExec,
            datumsScriptData,
            languageViews,
            totInputValue,
            requiredOutputValue,
            outs,
            change
        } = _initBuild;

        let tx = _initBuild.tx;
        let minFee = _initBuild.minFee;

        const rdmrs = tx.witnesses.redeemers ?? [];
        const nRdmrs = rdmrs.length;

        if( nRdmrs === 0 ){
            this.assertMinOutLovelaces( tx.body.outputs );
            return tx;
        };

        let txOuts: TxOut[] = new Array( outs.length + 1 );

        this.resetMachine();
        const cek: Machine = this.cek;
        
        if( !(cek instanceof Machine) )
        throw new Error(
            "unable to construct transaction including scripts " +
            "if the protocol params are missing the script evaluation costs"
        )

        let executionUnitPrices = this.protocolParamters.executionUnitPrices;
        executionUnitPrices = Array.isArray( executionUnitPrices ) ? executionUnitPrices : [
            (executionUnitPrices as any).priceMemory,
            (executionUnitPrices as any).priceSteps,
        ] 
        let [ memRational, cpuRational ] = executionUnitPrices;
        memRational = typeof memRational === "number" ? CborPositiveRational.fromNumber( memRational ) : memRational;
        cpuRational = typeof cpuRational === "number" ? CborPositiveRational.fromNumber( cpuRational ) : cpuRational;

        // group by purpose so we can use the redeemer index to find the script
        const spendScriptsToExec =      scriptsToExec.filter( elem => elem.rdmrTag === TxRedeemerTag.Spend );
        const mintScriptsToExec =       scriptsToExec.filter( elem => elem.rdmrTag === TxRedeemerTag.Mint );
        const certScriptsToExec =       scriptsToExec.filter( elem => elem.rdmrTag === TxRedeemerTag.Cert );
        const withdrawScriptsToExec =   scriptsToExec.filter( elem => elem.rdmrTag === TxRedeemerTag.Withdraw );
        const voteScriptsToExec =       scriptsToExec.filter( elem => elem.rdmrTag === TxRedeemerTag.Voting );
        const proposeScriptsToExec =    scriptsToExec.filter( elem => elem.rdmrTag === TxRedeemerTag.Proposing );

        const maxRound = 3;
        const defaultRounds = 1;

        let _isScriptValid: boolean = true;
        let fee = minFee;
        let prevFee: bigint;
        const nRounds = (
            typeof otps.nScriptExecitionRounds === "number" ?
            Math.max( 0, Math.min( otps.nScriptExecitionRounds, maxRound ) )
            : defaultRounds
        );

        for( let round = 0; round < nRounds; round++ )
        {
            cek.resetBudget();
            cek.resetLogs();
            prevFee = fee;

            const { v1: txInfosV1, v2: txInfosV2, v3: txInfosV3 } = getTxInfos( tx, this.genesisInfos, { upperBoundClosed: this.isPreConway() } );

            let totExBudget = new ExBudget({ mem: 0, cpu: 0 });

            for( let i = 0 ; i < nRdmrs; i++)
            {
                const rdmr = rdmrs[i];
                const { tag, data: rdmrData, index: rdmr_idx } = rdmr;
                // "+ 1" because we keep track of lovelaces even if in mint values these are 0
                const index = rdmr_idx + (tag === TxRedeemerTag.Mint ? 1 : 0);
                // const spendingPurpose = getSpendingPurposeData( rdmr, tx.body );

                const onlyRedeemerArg = ( purposeScriptsToExec: ScriptToExecEntry[] ) =>
                {
                    const script = purposeScriptsToExec.find( ({ index: idx }) => idx === index )?.script;

                    if( script === undefined )
                    throw new Error(
                        "missing script for " + txRedeemerTagToString(tag) + " redeemer " + (index - 1)
                    );

                    const expectedVersion = scriptTypeToDataVersion( script.type );

                    if( typeof expectedVersion !== "string" )
                    throw new Error("unexpected redeemer for native script");

                    const ctxData = getCtx(
                        script.type,
                        getSpendingPurposeData( rdmr, tx.body, expectedVersion ),
                        getScriptInfoData( rdmr, tx.body, expectedVersion ),
                        rdmrData,
                        txInfosV1,
                        txInfosV2,
                        txInfosV3,
                    );

                    const isV2OrLess = (
                        script.type === ScriptType.PlutusV1 ||
                        script.type === ScriptType.PlutusV2 ||
                        script.type === ScriptType.NativeScript
                    );

                    const callArgs = isV2OrLess ? [ rdmrData, ctxData ] : [ ctxData ];
                    const { result, budgetSpent, logs, failure, sourceMap, savedTo } = this.evalScript(
                        cek,
                        getScriptLikeProgram( script ),
                        callArgs,
                        evaluationInfo( rdmr, script.hash.toString() )
                    );

                    _isScriptValid = onEvaluationResult(
                        i,
                        totExBudget,
                        rdmr,
                        result,
                        budgetSpent,
                        logs,
                        callArgs,
                        rdmrs,
                        script.hash.toString(),
                        tx,
                        onScriptResult,
                        onScriptInvalid,
                        this.options.exUnitsMargin,
                        failure,
                        sourceMap,
                        savedTo
                    );
                }

                if( tag === TxRedeemerTag.Spend )
                {
                    const entry = spendScriptsToExec.find( ({ index: idx }) => idx === index );

                    if( entry === undefined )
                    throw new Error(
                        "missing script for spend redeemer " + index
                    );

                    const { script, datum } = entry;

                    const isV2OrLess = script.type === ScriptType.PlutusV1 || script.type === ScriptType.PlutusV2;

                    if( datum === undefined && isV2OrLess )
                    throw new Error(
                        "missing datum for spend redeemer " + index
                    );

                    const expectedVersion = scriptTypeToDataVersion( script.type );

                    if( typeof expectedVersion !== "string" )
                    throw new Error("unexpected redeemer for native script");

                    const ctxData = getCtx(
                        script.type,
                        getSpendingPurposeData( rdmr, tx.body, expectedVersion ),
                        getScriptInfoData( rdmr, tx.body, expectedVersion, datum ),
                        rdmrData,
                        txInfosV1,
                        txInfosV2,
                        txInfosV3
                    );

                    const callArgs = isV2OrLess ? [ datum!, rdmrData, ctxData ] : [ ctxData ];
                    const { result, budgetSpent, logs, failure, sourceMap, savedTo } = this.evalScript(
                        cek,
                        getScriptLikeProgram( script ),
                        callArgs,
                        evaluationInfo( rdmr, script.hash.toString() )
                    );

                    _isScriptValid = onEvaluationResult(
                        i,
                        totExBudget,
                        rdmr,
                        result,
                        budgetSpent,
                        logs,
                        callArgs,
                        rdmrs,
                        script.hash.toString(),
                        tx,
                        onScriptResult,
                        onScriptInvalid,
                        this.options.exUnitsMargin,
                        failure,
                        sourceMap,
                        savedTo
                    );
                }
                else if( tag === TxRedeemerTag.Mint )       onlyRedeemerArg( mintScriptsToExec )
                else if( tag === TxRedeemerTag.Cert )       onlyRedeemerArg( certScriptsToExec )
                else if( tag === TxRedeemerTag.Withdraw )   onlyRedeemerArg( withdrawScriptsToExec )
                else if( tag === TxRedeemerTag.Voting )     onlyRedeemerArg( voteScriptsToExec )
                else if( tag === TxRedeemerTag.Proposing )  onlyRedeemerArg( proposeScriptsToExec )
                else throw new Error(
                    "unrecoignized redeemer tag " + tag
                )
            }

            minFee = this.calcMinFee( tx, buildArgs.fee );

            fee = minFee +
                ((totExBudget.mem * memRational.num) / memRational.den) +
                ((totExBudget.cpu * cpuRational.num) / cpuRational.den) +
                // bigint division truncates always towards 0;
                // we don't like that so we add `1n` for both divisions ( + 2n )
                BigInt(2);

            if( fee === prevFee ) break; // return last transaciton
            
            // reset for next loop
            
            // no need to reset if there's no next loop
            if( round === maxRound - 1 ) break;

            for( let i = 0; i < outs.length; i++ )
            {
                txOuts[i] = this.addMinLovelacesIfMissing( outs[i] ); 
            }
            txOuts[ txOuts.length - 1 ] = (
                new TxOut({
                    address: change.address,
                    value: Value.sub(
                        totInputValue,
                        Value.add(
                            requiredOutputValue,
                            Value.lovelaces( fee )
                        )
                    ),
                    datum: change.datum ? (
                        canBeHash32( change.datum ) ?
                        new Hash32( change.datum ) :
                        forceData( change.datum )
                    ): undefined,
                    refScript: change.refScript
                })
            );

            const nextWitnesses = new TxWitnessSet({
                ...tx.witnesses,
                redeemers: rdmrs,
            });

            tx = new Tx({
                ...tx,
                body: new TxBody({
                    ...tx.body,
                    outputs: txOuts.slice(),
                    fee: fee,
                    scriptDataHash: getScriptDataHash( nextWitnesses, languageViews )
                }),
                witnesses: nextWitnesses,
                isScriptValid: _isScriptValid
            });

            _isScriptValid = true;
            totExBudget = new ExBudget({ mem: 0, cpu: 0 });
            cek.resetBudget();
        }

        this.assertMinOutLovelaces( tx.body.outputs );

        return tx;
    }

    validatePhaseTwoVerbose( tx: Tx ):  {
        result: CEKValueObj;
        budgetSpent: ExBudget;
        logs: string[];
        rdmr: TxRedeemer;
        isV2OrLess: boolean;
        /** where a failed script failed in its source, when a source map describes it */
        failure?: ScriptFailure;
    }[]
    {
        const txBody = tx.body;
        const rdmrs = tx.witnesses.redeemers;

        if( !Array.isArray( rdmrs ) || rdmrs.length === 0 ) return [];

        const nRdmrs = rdmrs.length;

        const evalResults: {
            result: CEKValueObj;
            budgetSpent: ExBudget;
            logs: string[];
            rdmr: TxRedeemer;
            isV2OrLess: boolean;
            failure?: ScriptFailure;
        }[] = [];

        const cek: Machine = (this as any).cek;
        if( !(cek instanceof Machine) )
        throw new Error( "protocol params are missing the script evaluation costs" );
        // the whole transaction's budget, not what the last build left of it
        this.resetMachine();

        let executionUnitPrices = this.protocolParamters.executionUnitPrices;
        executionUnitPrices = Array.isArray( executionUnitPrices ) ? executionUnitPrices : [
            (executionUnitPrices as any).priceMemory,
            (executionUnitPrices as any).priceSteps,
        ] 
        let [ memRational, cpuRational ] = executionUnitPrices;
        memRational = typeof memRational === "number" ? CborPositiveRational.fromNumber( memRational ) : memRational;
        cpuRational = typeof cpuRational === "number" ? CborPositiveRational.fromNumber( cpuRational ) : cpuRational;

        const { v1: txInfosV1, v2: txInfosV2, v3: txInfosV3 } = getTxInfos( tx, this.genesisInfos, { upperBoundClosed: this.isPreConway() } );

        for( let i = 0 ; i < nRdmrs; i++)
        {
            const rdmr = rdmrs[i];
            const { tag, data: rdmrData, index: rdmr_idx } = rdmr;
            // "+ 1" because we keep track of lovelaces even if in mint values these are 0
            const index = rdmr_idx + (tag === TxRedeemerTag.Mint ? 1 : 0);

            const onlyRedeemerArg = ( script: Script<ScriptType> | undefined ): void =>
            {
                if(!( script instanceof Script ))
                {
                    evalResults.push({
                        result: new CEKError("missig script"),
                        budgetSpent: new ExBudget({ mem: 0, cpu: 0 }),
                        logs: [],
                        rdmr,
                        isV2OrLess: false
                    });
                    return;
                }

                const expectedVersion = scriptTypeToDataVersion( script.type );

                if( typeof expectedVersion !== "string" )
                throw new Error("unexpected redeemer for native script");

                const ctxData = getCtx(
                    script.type,
                    getSpendingPurposeData( rdmr, tx.body, expectedVersion ),
                    getScriptInfoData( rdmr, tx.body, expectedVersion ),
                    rdmrData,
                    txInfosV1,
                    txInfosV2,
                    txInfosV3,
                );

                const isV2OrLess = (
                    script.type === ScriptType.PlutusV1 ||
                    script.type === ScriptType.PlutusV2 ||
                    script.type === ScriptType.NativeScript
                );

                const { sourceMap, ...evaluated } = this.evalScript(
                    cek,
                    parseUPLC( script.bytes ),
                    isV2OrLess ? [ rdmrData, ctxData ] : [ ctxData ],
                    evaluationInfo( rdmr, script.hash.toString() )
                );
                evalResults.push({
                    ...evaluated,
                    rdmr,
                    isV2OrLess,
                });
            }

            if( tag === TxRedeemerTag.Spend )
            {
                const entry = getSpendingScript( tx, index );
                if( !entry ) {
                    evalResults.push({
                        result: new CEKError("missig script"),
                        budgetSpent: new ExBudget({ mem: 0, cpu: 0 }),
                        logs: [],
                        rdmr,
                        isV2OrLess: false
                    });
                    continue;
                };

                const { script, datum } = entry;
                
                // TODO: check if this is correct
                // I'm assuming native scripts are phase 1
                if( script.type === ScriptType.NativeScript ) continue; 

                const isV2OrLess = script.type === ScriptType.PlutusV1 || script.type === ScriptType.PlutusV2;

                if( datum === undefined && isV2OrLess )
                throw new Error(
                    "missing datum for spend redeemer " + index
                );

                const expectedVersion = scriptTypeToDataVersion( script.type as ScriptType );

                if( typeof expectedVersion !== "string" )
                throw new Error("unexpected redeemer for native script");

                const ctxData = getCtx(
                    script.type as ScriptType,
                    getSpendingPurposeData( rdmr, tx.body, expectedVersion ),
                    getScriptInfoData( rdmr, tx.body, expectedVersion, datum ),
                    rdmrData,
                    txInfosV1,
                    txInfosV2,
                    txInfosV3
                );

                const { sourceMap, ...evaluated } = this.evalScript(
                    cek,
                    parseUPLC( script.bytes ),
                    isV2OrLess ? [ datum!, rdmrData, ctxData ] : [ ctxData ],
                    evaluationInfo( rdmr, script.hash.toString() )
                );
                evalResults.push({
                    ...evaluated,
                    rdmr,
                    isV2OrLess
                });
                continue;
            }
            else if( tag === TxRedeemerTag.Mint )       onlyRedeemerArg( getMintingScript( tx, index ) )
            else if( tag === TxRedeemerTag.Cert )       onlyRedeemerArg( getCeritficateScript( tx, index ) )
            else if( tag === TxRedeemerTag.Withdraw )   onlyRedeemerArg( getWithdrawalScript( tx, index ) )
            else if( tag === TxRedeemerTag.Voting )     onlyRedeemerArg( getVotingScript( tx, index ) )
            else if( tag === TxRedeemerTag.Proposing )  onlyRedeemerArg( getProposingScript( tx, index ) )
            else continue;
        } // for loop over redeemers

        return evalResults;
    }

    validatePhaseTwo( tx: Tx ): boolean
    {
        const totExBudget = new ExBudget({ mem: 0, cpu: 0 });
        const results = this.validatePhaseTwoVerbose( tx );
        return results.every(({ result, budgetSpent, logs, isV2OrLess, rdmr }) => {
            const successExec = isV2OrLess ?
                !(result instanceof ErrorUPLC) :
                ( // v3 requires to return unit
                    result instanceof CEKConst
                    && Array.isArray( result.type )
                    && result.type.length === 1
                    && result.type[0] === ConstTyTag.unit
                    && result.value === undefined
                );

            if( !successExec ) return false
            if(
                budgetSpent.cpu > rdmr.execUnits.cpu
                || budgetSpent.mem > rdmr.execUnits.mem
            ) return false;

            totExBudget.add( rdmr.execUnits );   
            return true;     
        })
        && totExBudget.cpu <= this.protocolParamters.maxTxExecutionUnits.cpu
        && totExBudget.mem <= this.protocolParamters.maxTxExecutionUnits.mem
    }

    assertMinOutLovelaces( txOuts: TxOut[] ): void
    {
        for(let i = 0; i < txOuts.length; i++)
        {
            const out = txOuts[i];
            const minLovelaces = this.getMinimumOutputLovelaces( out );

            if( out.value.lovelaces < minLovelaces )
            throw new Error(
                `tx output at index ${i} did not have enough lovelaces to meet the minimum allowed by protocol parameters.\n` +
                `output size: ${out.toCbor().length} bytes\n` +
                `protocol paramters "utxoCostPerByte": ${this.protocolParamters.utxoCostPerByte}\n` +
                `minimum lovelaces required: ${minLovelaces.toString()}\n` +
                `output lovelaces          : ${out.value.lovelaces.toString()}\n` +
                `tx output: ${stringify( out.toJson(), undefined, 2 )}`
            );
        }
    }

    /**
     * extracts the important data from the input
     * and returns it in an easier way to opearte with
     * 
     * if the transaction is simple enough (aka. it doesn't include plutus scripts)
     * this is all that either `build` or `buildSync` needs to do
    **/
    protected initTxBuild(
        buildArgs: ITxBuildArgs
    ) : {
        tx: Tx,
        scriptsToExec: ScriptToExecEntry[],
        minFee: bigint,
        datumsScriptData: number[],
        languageViews: Uint8Array,
        totInputValue: Value,
        requiredOutputValue: Value,
        outs: TxOut[],
        change: ChangeInfos
    }
    {
        const {
            outputs,
            requiredSigners,
            mints,
            invalidAfter,
            certificates,
            withdrawals,
            memo,
            metadata,
            votingProcedures,
            proposalProcedures,
            currentTreasuryValue,
            paymentToTreasury,
            ...args
        } = normalizeITxBuildArgs( buildArgs );

        // mutable args
        let {
            inputs,
            changeAddress,
            change,
            invalidBefore,
            readonlyRefInputs,
            collaterals,
            collateralReturn
        } = args;

        if( change ) changeAddress = change.address;
        
        if( !changeAddress )
        throw new Error(
            "missing changAddress and change entry while constructing a transaciton; unable to balance inputs and outpus"
        );

        if( !change ) change = { address: changeAddress };

        const network = changeAddress.network;
        if( !isNormalizedGenesisInfos( this.genesisInfos ) )
        {
            this.setGenesisInfos(
                network === "mainnet" ?
                    defaultMainnetGenesisInfos :
                    defaultPreprodGenesisInfos
            );
        }

        const undef: undefined = void 0;

        // Dijkstra (12+) accepts a zero withdrawal even when the account holds a balance;
        // a nonzero withdrawal must still equal that balance exactly and can be invalidated
        // by a direct deposit. Rewrite script withdrawals (the withdraw-0 trick) to zero.
        const effectiveWithdrawals: NormalizedITxBuildArgs["withdrawals"] =
            this.isDijkstraOrLater() && Array.isArray( withdrawals ) ?
                withdrawals.map( entry =>
                    entry.script === undefined ? entry : {
                        ...entry,
                        withdrawal: { ...entry.withdrawal, amount: BigInt( 0 ) }
                    }
                ) :
                withdrawals;

        // filter inputs so that are unique
        inputs = inputs.reduce((accum, input) => {
            const samePresent = accum.some(({ utxo: accumUtxo }) => eqUTxOByRef( accumUtxo, input.utxo ) );
            if( !samePresent ) accum.push( input )
            return accum;
        }, [] as NormalizedITxBuildInput[]);

        // filter refIns so that are unique
        readonlyRefInputs = readonlyRefInputs?.reduce(( accum, utxo ) => {
            const samePresent = accum.some(( accumUtxo ) => eqUTxOByRef( accumUtxo, utxo ) );
            if( !samePresent ) accum.push( utxo )
            return accum;
        }, [] as UTxO[])

        let totInputValue = Value.zero;
        const refIns: UTxO[] = readonlyRefInputs ?? [];

        const outs = outputs ?? [];
        const requiredOutputValue = outs.reduce((acc, out) => Value.add( acc, out.value ), Value.zero );

        const vkeyWitnesses: VKeyWitness[] = [];
        const nativeScriptsWitnesses: Script<ScriptType.NativeScript>[] = [];
        const bootstrapWitnesses: BootstrapWitness[] = [];
        const plutusV1ScriptsWitnesses: Script<ScriptType.PlutusV1>[] = [];
        const datums: Data[] = []
        const plutusV2ScriptsWitnesses: Script<ScriptType.PlutusV2>[] = [];
        const plutusV3ScriptsWitnesses: Script<ScriptType.PlutusV3>[] = [];
        
        const dummyExecBudget = ExBudget.maxCborSize;

        const spendRedeemers: TxRedeemer[] = [];
        const mintRedeemers: TxRedeemer[] = [];
        const certRedeemers: TxRedeemer[] = [];
        const withdrawRedeemers: TxRedeemer[] = [];
        const voteRedeemers: TxRedeemer[] = [];
        const proposeRedeemers: TxRedeemer[] = [];

        const scriptsToExec: ScriptToExecEntry[] = [];
        
        /**
         * needed in `getScriptDataHash` to understand whoich cost model to transform in language view
         */
        let _hasV1Scripts = false;
        /**
         * needed in `getScriptDataHash` to understand whoich cost model to transform in language view
         */
        let _hasV2Scripts = false;
        /**
         * needed in `getScriptDataHash` to understand whoich cost model to transform in language view
         */
        let _hasV3Scripts = false;

        function pushScriptToExec( idx: number, tag: TxRedeemerTag, script: Script, datum?: Data )
        {
            if( script.type == ScriptType.NativeScript ) return;

            // keep track of exsisting csript versions
            if( !_hasV1Scripts && script.type === "PlutusScriptV1" )
            {
                _hasV1Scripts = true;
            }
            else if( !_hasV2Scripts && script.type === "PlutusScriptV2" )
            {
                _hasV2Scripts = true;
            }
            else if( !_hasV3Scripts && script.type === "PlutusScriptV3" )
            {
                _hasV3Scripts = true;
            }

            scriptsToExec.push({
                index: idx,
                rdmrTag: tag,
                script: {
                    type: script.type as any,
                    bytes: script.bytes,
                    hash: script.hash.toString()
                },
                datum
            });
        }
        function pushWitScript( script : Script ): void
        {
            const t = script.type;
            
            if( t === "NativeScript"  )         pushUniqueScript( nativeScriptsWitnesses  , script as any );
            else if( t === "PlutusScriptV1" )   pushUniqueScript( plutusV1ScriptsWitnesses, script as any );
            else if( t === "PlutusScriptV2" )   pushUniqueScript( plutusV2ScriptsWitnesses, script as any );
            else if( t === "PlutusScriptV3" )   pushUniqueScript( plutusV3ScriptsWitnesses, script as any );
        }

        /**
         * @returns `Script` to execute
         */
        function checkScriptAndPushIfInline( script: { inline: Script } | { ref: UTxO } ): Script
        {
            if( hasOwn( script, "inline" ) )
            {
                if( hasOwn( script, "ref" ) )
                throw new Error(
                    "multiple scripts specified"
                );

                pushWitScript( script.inline );

                return script.inline;
            }
            if( hasOwn( script, "ref" ) )
            {
                if( hasOwn( script, "inline" ) )
                throw new Error(
                    "multiple scripts specified"
                );

                const refScript = (script.ref as UTxO)?.resolved?.refScript;

                if( refScript === (void 0) )
                throw new Error(
                    "script was specified to be a reference script " +
                    "but the provided utxo is missing any attached script"
                );

                if( !refIns.some( u => eqUTxOByRef( u, script.ref )) )
                {
                    refIns.push( script.ref );
                } 
                return refScript;
            }

            throw new Error("unexpected execution flow 'checkScriptAndPushIfInline' in TxBuilder");
        }

        /**
         * 
         * @param datum 
         * @param inlineDatum 
         * @returns the `Data` of the datum
         */
        function pushWitDatum(
            datum: CanBeData | "inline" | undefined,
            inlineDatum: CanBeData | Hash32 | undefined,
            scriptType: LitteralScriptType
        ): Data | undefined
        {
            if( scriptType === ScriptType.NativeScript ) return undef;

            if( datum === "inline" ) datum = undef;

            if(
                scriptType === ScriptType.PlutusV1 ||
                scriptType === ScriptType.PlutusV2
            )
            {
                if( datum === undef )
                {
                    if( !canBeData( inlineDatum ) )
                    throw new Error(
                        "datum was specified to be inline; but inline datum is missing"
                    );
    
                    // no need to push to witnesses
    
                    return forceData( inlineDatum );
                }
                else
                {
                    const dat = forceData( datum );
    
                    // add datum to witnesses
                    // the node finds it trough the datum hash (on the utxo)
                    datums.push( dat );
    
                    return dat;
                }
            }

            if( datum === undef )
            {
                if( canBeData( inlineDatum ) )
                {
                    // no need to push to witnesses
                    return forceData( inlineDatum );
                }

                if( inlineDatum instanceof Hash32 )
                throw new Error("datum hash specified on spending utxo, but resolved datum is missing");

                return undef
            }
            else if( inlineDatum instanceof Hash32 )
            {
                const dat = forceData( datum );

                // add datum to witnesses
                // the node finds it trough the datum hash (on the utxo)
                datums.push( dat );

                return dat;
            }

            return undef;
        }

        let isScriptValid: boolean = true;

        // `sort` mutates the array; so we `slice` (clone) first
        const sortedIns = inputs.slice().sort((a,b) => {
            const ord = lexCompare( a.utxo.utxoRef.id.toBuffer(), b.utxo.utxoRef.id.toBuffer() );
            // if equal tx id order based on tx output index
            if( ord === 0 ) return a.utxo.utxoRef.index - b.utxo.utxoRef.index;
            // else order by tx id
            return ord;
            
        });

        const _inputs = inputs.map( (input) =>
        {
            const {
                utxo,
                referenceScript,
                inputScript,
                nativeScript
            } = input;
            
            const addr = utxo.resolved.address;

            totInputValue =  Value.add( totInputValue, utxo.resolved.value );

            if(
                addr.paymentCreds.type === CredentialType.Script &&
                referenceScript === undef &&
                inputScript === undef &&
                nativeScript === undef
            )
            throw new Error(
                "spending script utxo \"" + utxo.utxoRef.toString() + "\" without script source"
            );

            if( referenceScript !== undef )
            {
                if( inputScript !== undef || nativeScript !== undef )
                throw new Error(
                    "invalid input; multiple scripts specified"
                );

                const {
                    datum,
                    redeemer,
                    refUtxo
                } = referenceScript;

                const refScript = refUtxo.resolved.refScript;

                if( refScript === undefined )
                throw new Error(
                    "reference utxo specified (" + refUtxo.toString() + ") is missing an attached reference Script"
                )

                const sameRefPresent = refIns.find( u => eqUTxOByRef( u, refUtxo ) )
                if( sameRefPresent === undef )
                {
                    refIns.push( refUtxo );
                }

                const dat = pushWitDatum( datum, utxo.resolved.datum, refScript.type );

                const i = sortedIns.indexOf( input );
                if( i < 0 ) throw new Error("input missing in sorted");

                spendRedeemers.push(new TxRedeemer({
                    data: forceData( redeemer ),
                    index: i,
                    execUnits: dummyExecBudget.clone(),
                    tag: TxRedeemerTag.Spend
                }));

                pushScriptToExec( i, TxRedeemerTag.Spend, refScript, dat );
            }
            if( inputScript !== undefined )
            {
                if( referenceScript !== undefined || nativeScript !== undef )
                throw new Error(
                    "invalid input; multiple scripts specified"
                );

                const {
                    datum,
                    redeemer,
                    script
                } = inputScript;

                pushWitScript( script );

                const dat = pushWitDatum( datum, utxo.resolved.datum, script.type ); 

                const i = sortedIns.indexOf( input );
                if( i < 0 ) throw new Error("input missing in sorted");

                spendRedeemers.push(new TxRedeemer({
                    data: forceData( redeemer ),
                    index: i,
                    execUnits: dummyExecBudget.clone(),
                    tag: TxRedeemerTag.Spend
                }));
                
                pushScriptToExec( i, TxRedeemerTag.Spend, script, dat );
            }
            if( nativeScript instanceof Script && nativeScript.type === ScriptType.NativeScript )
            {
                if( referenceScript !== undefined || inputScript !== undef )
                throw new Error(
                    "invalid input; multiple scripts specified"
                );

                pushWitScript( nativeScript );
            }

            return new TxIn( utxo )
        }) as [TxIn, ...TxIn[]];
        
        // good luck spending more than 4294.967295 ADA in fees
        // also 16.777215 ADA (3 bytes) is a lot; but CBOR only uses 2 or 4 bytes integers
        // and 2 are ~0.06 ADA (too low) so go for 4;
        const dummyFee = BigInt( "0xffffffff" );
        const dummyOuts = outs.map( txO => txO.clone() );

        // add dummy change address output
        dummyOuts.push(
            new TxOut({
                address: change.address,
                // this value obviously doesn't make sense
                // however now we are not able to calculate it
                // because we are missing the minted value and eventual
                // values associated with certificates
                value: totInputValue.clone(),
                datum: change.datum ? (
                    change.datum instanceof Hash32 ?
                    change.datum :
                    forceData( change.datum )
                ): undef,
                refScript: change.refScript
            })
        );

        // index to be modified
        const dummyMintRedeemers: [ Hash32, Script, TxRedeemer ][] = [];

        const _mint: Value | undefined = mints?.reduce( (accum, {
                script,
                value
            }, i ) => {

                const redeemer = script.redeemer;
                const policyId = value.policy;

                const toExec = checkScriptAndPushIfInline( script );

                dummyMintRedeemers.push([
                    policyId,
                    toExec,
                    new TxRedeemer({
                        data: forceData( redeemer ),
                        index: i, // to be modified as `indexOfPolicy( policyId )`
                        execUnits: dummyExecBudget.clone(),
                        tag: TxRedeemerTag.Mint
                    })
                ]);

                return Value.add( accum, new Value([ value ]) );   
            },
            Value.zero
        );

        totInputValue = _mint instanceof Value ? Value.add( totInputValue, _mint ) : totInputValue; 

        function indexOfPolicy( policy: Hash32 ): number
        {
            const policyStr = policy.toString();
            return _mint?.map.findIndex( entry => entry.policy.toString() === policyStr ) ?? -1;
        }

        dummyMintRedeemers.forEach( ([ policy, toExec, dummyRdmr ]) => {

            // native scripts are checked in phase 1 only:
            // they take no redeemer and are never executed
            if( toExec.type === ScriptType.NativeScript ) return;

            const i = indexOfPolicy( policy );

            mintRedeemers.push(new TxRedeemer({
                data: dummyRdmr.data,
                index: i - 1, // "- 1" because final value will exclude lovelaces (can't mint or burn ADA)
                execUnits: dummyRdmr.execUnits,
                tag: TxRedeemerTag.Mint
            }));

            pushScriptToExec( i, TxRedeemerTag.Mint, toExec );

        })

        const _certs = certificates?.map( ({
            cert,
            script
        }, i) => {
            if( script !== undef )
            {
                certRedeemers.push(new TxRedeemer({
                    data: forceData( script.redeemer ),
                    index: i,
                    execUnits: dummyExecBudget.clone(),
                    tag: TxRedeemerTag.Cert
                }));

                const toExec = checkScriptAndPushIfInline( script );

                pushScriptToExec( i, TxRedeemerTag.Cert, toExec );

            }
            return cert;
        })

        const _wits = effectiveWithdrawals
        ?.sort( ({ withdrawal: fst }, { withdrawal: snd }) =>
            lexCompare(
                fst.rewardAccount instanceof Hash28 ?
                    fst.rewardAccount.toBuffer() :
                    fst.rewardAccount.credentials.toBuffer(),
                snd.rewardAccount instanceof Hash28 ?
                    snd.rewardAccount.toBuffer() :
                    snd.rewardAccount.credentials.toBuffer()
            )
        )
        .map( ({
            withdrawal,
            script
        },i) => {

            if( script !== undef )
            {
                withdrawRedeemers.push(new TxRedeemer({
                    data: forceData( script.redeemer ),
                    index: i,
                    execUnits: dummyExecBudget.clone(),
                    tag: TxRedeemerTag.Withdraw
                }));

                const toExec = checkScriptAndPushIfInline( script );

                pushScriptToExec( i, TxRedeemerTag.Withdraw, toExec );
            }

            return withdrawal; 
        });

        let i = 0;
        const _votingProcedures = Array.isArray( votingProcedures ) ?
        new VotingProcedures(
            votingProcedures?.map(({ votingProcedure, script }) => {

                if( script !== undef )
                {
                    voteRedeemers.push(
                        new TxRedeemer({
                            data: forceData( script.redeemer ),
                            index: i,
                            execUnits: dummyExecBudget.clone(),
                            tag: TxRedeemerTag.Voting
                        })
                    );

                    const toExec = checkScriptAndPushIfInline( script );

                    pushScriptToExec( i, TxRedeemerTag.Voting, toExec );

                    i++;
                }

                return votingProcedure;
            })
        ) : undef;

        const _proposalProcedures = Array.isArray( proposalProcedures ) ? 
        proposalProcedures.map(({ proposalProcedure, script }) => {

            if( script !== undef )
            {
                proposeRedeemers.push(
                    new TxRedeemer({
                        data: forceData( script.redeemer ),
                        index: i,
                        execUnits: dummyExecBudget.clone(),
                        tag: TxRedeemerTag.Proposing
                    })
                );

                const toExec = checkScriptAndPushIfInline( script );

                pushScriptToExec( i, TxRedeemerTag.Proposing, toExec );

                i++;
            }

            return new ProposalProcedure( proposalProcedure );
        }) : undef;

        i = 0;

        let auxData: AuxiliaryData | undefined = undef;
        let _metadata = metadata;

        if( memo !== undef )
        {
            _metadata = new TxMetadata({
                ..._metadata?.metadata,
                674: new TxMetadatumMap([
                    {
                        k: new TxMetadatumText("msg"),
                        v: new TxMetadatumList(
                            splitStringByByteLength( memo, 64 )
                            .map( chunk => new TxMetadatumText( chunk ) )
                        )
                    }
                ])
            });
        }

        if( _metadata !== undef )
        {
            auxData = new AuxiliaryData({
                metadata: _metadata,
            });
        }

        const redeemers =
            spendRedeemers
            .concat( mintRedeemers )
            .concat( withdrawRedeemers )
            .concat( certRedeemers )
            .concat( voteRedeemers )
            .concat( proposeRedeemers );
        
        const dummyTxWitnesses = new TxWitnessSet({
            vkeyWitnesses,
            bootstrapWitnesses,
            datums,
            redeemers,
            nativeScripts: nativeScriptsWitnesses,
            plutusV1Scripts: plutusV1ScriptsWitnesses,
            plutusV2Scripts: plutusV2ScriptsWitnesses,
            plutusV3Scripts: plutusV3ScriptsWitnesses
        });

        const datumsScriptData =
            datums.length > 0 ?
                Array.from(
                    Cbor.encode(

                        new CborArray(
                            datums.map( dataToCborObj )
                        )

                    )
                )
            : [] as number[];

        const languageViews = costModelsToLanguageViewCbor(
            this.protocolParamters.costModels,
            {
                mustHaveV1: _hasV1Scripts,
                mustHaveV2: _hasV2Scripts,
                mustHaveV3: _hasV3Scripts
            }
        );

        invalidBefore = invalidBefore === undef ? undef : forceBigUInt( invalidBefore );

        // if( invalidAfter !== undef )
        // {
        //     if( invalidBefore === undef ) invalidBefore = 0;
        // }

        if(
            canBeUInteger( invalidBefore ) &&
            canBeUInteger( invalidAfter )
        )
        {
            if( invalidBefore >= invalidAfter  )
            throw new Error(
                "invalid validity interval; invalidAfter: "
                + invalidAfter.toString() +
                "; was smaller (previous point in time) than invalidBefore:"
                + invalidBefore.toString()
            );
        }

        // assert collateral is present if needed
        if( scriptsToExec.filter( s => s.script.type !== "NativeScript" ).length > 0 )
        {
            if(
                !Array.isArray( collaterals ) ||
                collaterals.length <= 0
            )
            {
                collaterals = this.findCollaterals( _inputs );
                collateralReturn = undef;
            }

            if( collaterals.length <= 0 )
            throw new Error("collaterals missing, and no input could be used");

            const collateralValue = collaterals.reduce<Value>(
                (accum, collateral) => Value.add( accum, collateral.resolved.value ),
                Value.zero
            );

            if( !Value.isAdaOnly( collateralValue ) )
            {
                if( !collateralReturn )
                {
                    const addr = collaterals[0].resolved.address;
                    collateralReturn = new TxOut({
                        address: addr,
                        value: collateralValue
                    });
                    const minAda = this.getMinimumOutputLovelaces( collateralReturn );
                    collateralReturn = new TxOut({
                        address: addr,
                        value: Value.sub(
                            collateralValue,
                            Value.lovelaces( collateralValue.lovelaces - minAda )
                        )
                    });
                }

                const realCollValue = Value.sub(
                    collateralValue,
                    collateralReturn.value
                );

                if( !Value.isAdaOnly( realCollValue ) )
                throw new Error(
                    `total collateral value was including non-ADA value;\n` +
                    `total collateral value was: ${stringify( realCollValue.toJson(), undef, 2 )}`
                );
            }
        }

        const dummyTx = new Tx({
            body: new TxBody({
                inputs: _inputs,
                outputs: dummyOuts,
                fee: dummyFee,
                // A field that would be empty is left out: Conway's body has no empty
                // mint, certificates, withdrawals or required signers (each is a
                // non-empty set or map), and a node refuses a transaction that
                // writes one — as not well formed, or as one of an earlier era.
                mint: Array.isArray( mints ) && mints.length > 0 ? _mint : undef,
                certs: Array.isArray( _certs ) && _certs.length > 0 ? _certs : undef,
                withdrawals: Array.isArray( _wits ) && _wits.length > 0 ? _wits : undef,
                refInputs: refIns.length === 0 ? undef : refIns.map( refIn => refIn instanceof TxIn ? refIn : new TxIn( refIn ) ),
                // protocolUpdate: protocolUpdateProposal,
                // The ledger holds the required signers as a set, and hands a script
                // its signatories in that set's order — ascending — whatever order the
                // body lists them in. They are written that way, each once, so that
                // what a script is evaluated with here is what it gets on a node.
                requiredSigners: sortedSigners( requiredSigners ),
                collateralInputs: collaterals,
                collateralReturn:
                    collateralReturn === undef ? 
                    undef : 
                    txBuildOutToTxOut( collateralReturn ),
                totCollateral: undef,
                validityIntervalStart:
                    invalidBefore === undef ?
                    undef :
                    forceBigUInt( invalidBefore ),
                ttl:
                    invalidAfter === undef ?
                    undef :
                    forceBigUInt( invalidAfter ),
                auxDataHash: auxData?.hash,
                scriptDataHash: getScriptDataHash( dummyTxWitnesses, languageViews ),
                network,
                votingProcedures: _votingProcedures,
                proposalProcedures: _proposalProcedures,
                currentTreasuryValue: currentTreasuryValue,
                donation: paymentToTreasury,
            }),
            witnesses: dummyTxWitnesses,
            auxiliaryData: auxData,
            isScriptValid
        });

        let minFee = this.calcMinFee( dummyTx, args.fee );

        // Balance cert deposits / refunds into the change calculation.
        // The ledger applies registration deposits on the produced side
        // and de-registration refunds on the consumed side of value
        // conservation; auto-change must mirror that or phase-1 rejects
        // with valueNotConservedUTxO.
        const { balancedTotInputValue: inputsAndRefunds, balancedRequiredOutputValue: outputsAndDeposits } =
            this.balanceCertDeposits( certificates, totInputValue, requiredOutputValue );

        // The rest of the ledger's value conservation (Conway `consumed == produced`):
        //
        //     inputs + mint + refunds + WITHDRAWALS == outputs + fee + deposits + TREASURY DONATION
        //
        // Rewards withdrawn are consumed, a donation is produced. Left out, the change
        // was short by what was withdrawn and too big by what was donated, and phase-1
        // rejected either transaction with valueNotConservedUTxO. (A withdrawal of zero,
        // the usual way to run a script, changes nothing.)
        const { balancedTotInputValue, balancedRequiredOutputValue } =
            this.balanceWithdrawalsAndDonation( effectiveWithdrawals, paymentToTreasury, inputsAndRefunds, outputsAndDeposits );

        const txOuts: TxOut[] = new Array( outs.length + 1 );
        outs.forEach( (txO,i) => txOuts[i] = this.addMinLovelacesIfMissing( txO ) );
        const changeOutput =new TxOut({
            address: change.address,
            value: Value.sub(
                balancedTotInputValue,
                Value.add(
                    balancedRequiredOutputValue,
                    Value.lovelaces( minFee )
                )
            ),
            datum: change.datum ? (
                change.datum instanceof Hash32 ?
                change.datum :
                forceData( change.datum )
            ): undef,
            refScript: change.refScript
        });
        txOuts[txOuts.length - 1] = changeOutput;

        this.assertCorrectChangeOutput( changeOutput );

        let tx = new Tx({
            ...dummyTx,
            body: new TxBody({
                ...dummyTx.body,
                outputs: txOuts,
                fee: minFee
            })
        });

        return {
            tx,
            scriptsToExec,
            minFee,
            datumsScriptData,
            languageViews,
            totInputValue: balancedTotInputValue,
            requiredOutputValue: balancedRequiredOutputValue,
            outs,
            change,
        };
    }

    assertCorrectChangeOutput(changeOutput: TxOut): void
    {
        if( changeOutput.value.lovelaces < 0 )
        throw new Error("not enough input lovelaces to cover the output value and fee");

        for( const { assets, policy } of changeOutput.value )
        {
            if( policy === "" ) continue;
            for( const { quantity, name } of assets )
            {
                if( quantity < 0 )
                {
                    console.dir( changeOutput.value.toJson(), { depth: Infinity } );
                    throw new Error(
                        `not enough ${policy.toString()}.${toHex( name )} in input to cover the total output`
                    );
                }
            }
        }
    }

    findCollaterals( utxos: UTxO[], targetCollateralLovelaces: number | bigint = 10_000_000 ): UTxO[]
    {
        const grouped: { [pkh: string]: UTxO[] } = {};
        const pkhs: string[] = [];

        for( const u of utxos )
        {
            const creds = u.resolved.address.paymentCreds;

            if( creds.type === CredentialType.Script ) continue;

            const pkh = creds.hash.toString();
            
            if( !Array.isArray( grouped[pkh] ) )
            {
                grouped[pkh] = [];
                pkhs.push( pkh );
            }
            
            grouped[pkh].push( u );
        }

        if( pkhs.length === 0 ) return [];

        for( let i = 0; i < pkhs.length; i++ )
        {
            const pkh = pkhs[i];
            grouped[pkh] = grouped[pkh]
            .sort(( a, b ) => -Number( a.resolved.value.lovelaces - b.resolved.value.lovelaces ) )
            .slice( 0, Number( this.protocolParamters.maxCollateralInputs ?? 3 ) );
        }

        let maxPkh = pkhs.shift()!;
        let maxLove = grouped[maxPkh].reduce(( a, b ) => a + b.resolved.value.lovelaces, BigInt(0) );

        for( const pkh of pkhs )
        {
            const love = grouped[pkh].reduce(( a, b ) => a + b.resolved.value.lovelaces, BigInt(0) );

            if( love > maxLove )
            {
                maxPkh = pkh;
                maxLove = love;
            }
        }

        const collaterals = grouped[maxPkh];
        targetCollateralLovelaces = BigInt( targetCollateralLovelaces );
        if( targetCollateralLovelaces < 0 ) targetCollateralLovelaces = -targetCollateralLovelaces;

        const filtered = collaterals.filter( u => u.resolved.value.lovelaces >= targetCollateralLovelaces );

        if( filtered.length === 0 ) return collaterals;

        // try to reduce the number of utxo collaterals and collateral value.
        return [ filtered[ filtered.length - 1 ] ];
    }
}

type ScriptToExecEntry = {
    rdmrTag: TxRedeemerTag,
    index: number,
    script: {
        type: ScriptType,
        bytes: Uint8Array,
        hash: string
    },
    datum?: Data
};

function eqUTxOByRef( a: UTxO, b: UTxO ): boolean
{
    return a === b || a.utxoRef === b.utxoRef || (
        a.utxoRef.index === b.utxoRef.index &&
        a.utxoRef.id.toString() === b.utxoRef.id.toString()
    );
}

function pushUniqueScript<T extends ScriptType>( arr: Script<T>[], toPush: Script<T> ): void
{
    const hashToPush = toPush.hash.toString();
    if(
        !arr.some( script => script.hash.toString() === hashToPush )
    ) arr.push( toPush );
}

function getCtx(
    scriptType: ScriptType,
    spendingPurpose: DataConstr,
    scriptInfo: DataConstr,
    redeemerData: Data,
    txInfosV1: Data | undefined,
    txInfosV2: Data | undefined,
    txInfosV3: Data
): DataConstr
{
    if( scriptType === ScriptType.PlutusV3 )
    {
        return new DataConstr(
            0, [
                txInfosV3,
                redeemerData,
                scriptInfo
            ]
        )
    }
    else if( scriptType === ScriptType.PlutusV2 )
    {
        if( txInfosV2 === undefined )
        throw new Error(
            "plutus script v2 included in a v3 transaction"
        );
        
        return new DataConstr(
            0, [
                txInfosV2,
                spendingPurpose
            ]
        );
    }
    else if( scriptType === ScriptType.PlutusV1 )
    {
        if( txInfosV1 === undefined )
        throw new Error(
            "plutus script v1 included in a v2 or v3 transaction"
        );

        return new DataConstr(
            0,
            [
                txInfosV1,
                spendingPurpose
            ]
        );
    }
    else throw new Error(
        "unexpected native script execution"
    );
}

function onEvaluationResult(
    i: number,
    totExBudget: ExBudget,
    rdmr: TxRedeemer,
    result: CEKValueObj,
    budgetSpent: ExBudget,
    logs: string[],
    callArgs: Data[],
    rdmrs: TxRedeemer[],
    scritHashStr: string,
    tx: Tx,
    onScriptResult: ((rdmr: TxRedeemer, result: CEKValueObj, exBudget: ExBudget, logs: string[], callArgs: Data[], scriptHash: string, tx: Tx, failure?: ScriptFailure ) => void) | undefined,
    onScriptInvalid: ((rdmr: TxRedeemer, logs: string[], callArgs: Data[], tx: Tx, failure?: ScriptFailure ) => void) | undefined,
    exUnitsMargin: number = 1,
    /** where the script failed in its source, when a source map describes it */
    failure?: ScriptFailure,
    /** the map that located `failure` (for the failing line, if it holds the sources) */
    sourceMap?: UPLCSourceMap,
    /** the file the failed evaluation was saved to (`saveFailedEvaluations`) */
    savedTo?: string
): boolean
{
    let _isScriptValid = true;

    if( typeof onScriptResult === "function" ) onScriptResult(
        rdmr.clone(),
        result,
        budgetSpent.clone(),
        logs.slice(),
        callArgs.map( d => d.clone() ),
        scritHashStr,
        tx,
        failure
    );

    if(
        result instanceof ErrorUPLC || 
        ((resultKeys) =>
            resultKeys.includes("msg") && 
            resultKeys.includes("addInfos")
        )(Object.keys( result ))
    )
    {
        if( typeof onScriptInvalid === "function" )
        {
            onScriptInvalid( rdmr.clone(), logs.slice(), callArgs.map( d => d.clone() ), tx, failure );
            // _isScriptValid = false;
        }
        else
        {
            const callArgsStr = (
                callArgs
                .map( (d, i) =>
                    i.toString() + ": " + toHex( dataToCbor( d ) )
                )
                .join("\n")
            );
            const errorMsg = (result as any)?.msg;
            let addInfosStr = "<error while serializing additional infos>";
            try {
                addInfosStr = stringify(
                    (result as any)?.addInfos,
                    ( k, v ) => {
                        if( isUint8Array( v ) )
                        return toHex( v );

                        if( typeof v === "bigint" )
                        return v.toString();

                        return v;
                    }
                );
            } catch {}
            throw new Error(
                `script '${scritHashStr}' consumed with ${txRedeemerTagToString(rdmr.tag)} redeemer ` +
                `and index '${rdmr.index.toString()}'\n` +
                ( failure !== undefined ? scriptFailureLines( failure, sourceMap ) : "" ) +
                ( savedTo !== undefined ? `evaluation saved to ${savedTo} (replay it: pebble debug --eval ${savedTo})\n` : "" ) +
                `\n` +
                `called with data arguments:\n${callArgsStr}\n\n` +
                `failed with \n`+
                `error message: ${errorMsg}\n`+ 
                `additional infos: ${addInfosStr}\n` +
                `script execution logs: [${logs.toString()}]\n`
            );
        }
    }

    // the node charges for the units the redeemer declares,
    // so the fee must be computed from the same (margined) units
    const declared = applyExUnitsMargin( budgetSpent, exUnitsMargin );

    rdmrs[i] = new TxRedeemer({
        ...rdmr,
        execUnits: declared
    });

    totExBudget.add( declared );

    return _isScriptValid;
};

function findWitnessKey( map: CborMap, n: number ): CborArray | CborMap | undefined
{
    const res = map.map.find(({ k }) => k instanceof CborUInt && Number( k.num ) === n )?.v as any;
    // redeemers written as a map, the only form from protocol version 12
    if( res instanceof CborMap ) return res.map.length === 0 ? undefined : res;
    if(!( res instanceof CborArray )) return undefined;
    if( res.array.length === 0 ) return undefined;
    return res;
}

export function getScriptDataHash( witnesses: TxWitnessSet, languageViews: Uint8Array ): ScriptDataHash | undefined
{
    const undef = void 0;

    const cbor = witnesses.toCborObj() as CborMap;
    if(!(cbor instanceof CborMap)) return undef;
    
    const rdmrs = findWitnessKey( cbor, 5 );
    const dats = findWitnessKey( cbor, 4 );

    if(
        rdmrs === undef &&
        dats === undef
    ) return undef;

    let scriptData: Uint8Array;

    if(
        rdmrs === undef &&
        dats !== undef
    )
    {
        /* (Deprecated)
            ; Finally, note that in the case that a transaction includes datums but does not
            ; include any redeemers, the script data format becomes (in hex):
            ; [ 80 | datums | A0 ]
            ; corresponding to a CBOR empty list and an empty map (our apologies).
        */
        /* Post Babbage:
            ; [ A0 | datums | A0 ]
        */
        scriptData = new Uint8Array([
            0xa0,
            ...Cbor.encode( dats ),
            0xa0
        ]);
    }
    else
    {
        const rdmrsBuff = rdmrs ? Cbor.encode( rdmrs ) : new Uint8Array([ 0x80 ]);
        const datsBuff = dats ? Cbor.encode( dats ) : new Uint8Array([]);
        scriptData = new Uint8Array( rdmrsBuff.length + datsBuff.length + languageViews.length );
        scriptData.set( rdmrsBuff, 0 );
        scriptData.set( datsBuff, rdmrsBuff.length );
        scriptData.set( languageViews, rdmrsBuff.length + datsBuff.length );
    }

    return new ScriptDataHash(
        Uint8Array.from(
            blake2b_256( scriptData )
        )
    );
}

// Helper function to get byte length of a string using UTF-8 encoding
// const getByteLength = (str: string): number => {
//     return new TextEncoder().encode(str).length;
// };
function getByteLength( str: string ): number
{
    return fromUtf8( str ).length;
}

/**
 * Claude prompt (yes I'm lazy):
 * 
 * write a typescript function that given a string and a number, 
 * returns an array of strings whose length IN BYTES is at most the second parameter, 
 * if a utf 8 char is present at the intersection 
 * of the two chunks IT MUST STAY INTACT and it will be part of the following chunk.
 * 
 * @example
 * const exampleString = "Hello, 🌍! This is a test.";
 * const maxChunkBytes = 10;
 * const result = splitStringByByteLength(exampleString, maxChunkBytes);
 * console.log(result); // ["Hello, ", "🌍! This", " is a test", "."]
 */
export function splitStringByByteLength(input: string, maxByteLength: number = 64): string[] {
    // If input is empty or max byte length is 0, return empty array
    if (!input || maxByteLength <= 0) return [];

    const chunks: string[] = [];
    let currentChunk = '';

    for (const char of input) {
        const potentialChunk = currentChunk + char;
        const potentialChunkByteLength = getByteLength(potentialChunk);

        // If adding this character would exceed max byte length
        if (potentialChunkByteLength > maxByteLength) {
            // Push current chunk and start a new one
            if (currentChunk) {
                chunks.push(currentChunk);
                currentChunk = '';
            }
        }

        // Add character to current chunk
        currentChunk += char;
    }

    // Add final chunk if not empty
    if (currentChunk) {
        chunks.push(currentChunk);
    }

    return chunks;
}

/**
 * `failed at <file>:<line>:<column>`, the failing line when the map holds the sources, and the
 * open calls, one per line
 */
function evaluationInfo( rdmr: TxRedeemer, scriptHash: string ): ScriptEvaluationInfo
{
    return {
        purpose: txRedeemerTagToString( rdmr.tag ).toLowerCase(),
        index: Number( rdmr.index ),
        scriptHash
    };
}

/** `node:fs`, when running on Node.js (buildooor also runs in browsers) */
function nodeFs(): { mkdirSync: ( p: string, o: { recursive: boolean } ) => unknown, writeFileSync: ( p: string, data: string ) => void } | undefined
{
    try {
        const req: any = typeof require === "function" ? require : undefined;
        return req === undefined ? undefined : req( "fs" );
    }
    catch {
        return undefined;
    }
}

function scriptFailureLines( failure: ScriptFailure, sourceMap: UPLCSourceMap | undefined ): string
{
    const lines: string[] = [];
    if( failure.location !== undefined )
    {
        lines.push( `failed at ${formatSourceLocation( failure.location )}` );
        const frame = sourceMap !== undefined ? formatCodeFrame( failure.location, sourceMap ) : undefined;
        if( frame !== undefined ) lines.push( ...frame.map( l => "    " + l ) );
    }
    lines.push( ...formatFailureStack( failure ).map( l => "    " + l ) );
    return lines.map( l => l + "\n" ).join( "" );
}

/** the required signers as the ledger keeps them: a set, in ascending order of the key hash; none if there are none */
function sortedSigners<H extends { toBuffer(): Uint8Array }>( signers: H[] | undefined ): H[] | undefined
{
    if( !Array.isArray( signers ) || signers.length === 0 ) return undefined;
    const sorted = signers.slice().sort( ( a, b ) => lexCompare( a.toBuffer(), b.toBuffer() ) );
    return sorted.filter( ( s, i ) => i === 0 || lexCompare( sorted[ i - 1 ].toBuffer(), s.toBuffer() ) !== 0 );
}
