import { Tx, TxRedeemer } from "@harmoniclabs/cardano-ledger-ts"
import { Data } from "@harmoniclabs/plutus-data"
import { ExBudget, CEKValueObj, ScriptFailure } from "@harmoniclabs/plutus-machine"


export interface ITxBuildSyncOptions {
    /**
     * @default 1
     * @max 3
    **/
    nScriptExecitionRounds?: number
    /**
     * `failure` says where the script failed in its source, when a source map given to the
     * `TxBuilder` (`sourceMaps` option) describes it
     */
    onScriptInvalid?: ( rdmr: TxRedeemer, logs: string[], callArgs: Data[], tx: Tx, failure?: ScriptFailure ) => void
    /** `failure`: as for `onScriptInvalid`, set only for failed scripts */
    onScriptResult?:  ( rdmr: TxRedeemer, result: CEKValueObj, exBudget: ExBudget, logs: string[], callArgs: Data[], scriptHash: string, tx: Tx, failure?: ScriptFailure ) => void
}

export interface ITxBuildOptions extends ITxBuildSyncOptions {
    keepWorkersAlive?: boolean
}
