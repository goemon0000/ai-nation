export type LedgerErrorCode =
  | 'BAD_OP' // the operation does not match the LedgerOp contract
  | 'BAD_AMOUNT' // quantity outside the safe integer range
  | 'BAD_ACCOUNT' // name, kind and owner do not fit together, or the account cannot take part
  | 'ACCOUNT_EXISTS'
  | 'OWNER_HAS_ACCOUNT'
  | 'NO_ACCOUNT'
  | 'BAD_LEGS' // legs do not add up to 0, or name an account twice
  | 'BAD_ASSET' // relabel between goods, NAT through a goods account, child with another asset, retire without a lot
  | 'LOT_IN_USE' // retire while somebody in the town still has some
  | 'INSUFFICIENT' // more than the available amount or than what is left of a hold
  | 'HOLD_EXISTS'
  | 'NO_HOLD'
  | 'HOLD_CLOSING' // the hold only waits for its children
  | 'NOT_A_PARENT'; // the purpose of the hold does not allow children

/**
 * A refused operation. Inside applyOps this is a bug of the caller: the shard stops and is restored
 * from the log (ADR-0014 §3). In a LedgerTrial it is a normal answer.
 */
export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'LedgerError';
    this.code = code;
  }
}
