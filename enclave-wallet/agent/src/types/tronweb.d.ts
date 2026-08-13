declare module 'tronweb' {
  interface TronWebOptions {
    fullHost: string;
    privateKey?: string;
  }

  interface TransactionResult {
    result: boolean;
    txid?: string;
  }

  interface SignedTransaction {
    txID: string;
  }

  interface TriggerResult {
    result?: { result: boolean };
    transaction: unknown;
    energy_used?: number;
  }

  interface TransactionInfo {
    id?: string;
    blockNumber?: number;
    receipt?: { result: string };
  }

  class TronWeb {
    constructor(options: TronWebOptions);

    // Sets the default address used as owner_address/caller for constant calls.
    setAddress(address: string): void;

    transactionBuilder: {
      triggerSmartContract(
        contractAddress: string,
        functionSelector: string,
        options: Record<string, unknown>,
        parameter: Array<{ type: string; value: string }>,
        issuerAddress?: string
      ): Promise<TriggerResult>;
      triggerConstantContract(
        contractAddress: string,
        functionSelector: string,
        options: Record<string, unknown>,
        parameter: Array<{ type: string; value: string }>,
        issuerAddress?: string
      ): Promise<TriggerResult>;
      sendTrx(toAddress: string, amountSun: number, fromAddress?: string): Promise<unknown>;
    };

    trx: {
      sign(transaction: unknown): Promise<SignedTransaction>;
      sendRawTransaction(signedTransaction: unknown): Promise<TransactionResult>;
      getBalance(address: string): Promise<number>;
      getTransactionInfo(txId: string): Promise<TransactionInfo>;
    };

    contract(): {
      at(address: string): Promise<{
        balanceOf(address: string): { call(): Promise<unknown> };
      }>;
    };
  }

  export default TronWeb;
}
