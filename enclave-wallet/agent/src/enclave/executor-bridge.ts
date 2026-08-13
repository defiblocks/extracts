/**
 * Bridge between the enclave signer and the executor.
 *
 * Provides functions to build proposals from task data + chain state,
 * sign via enclave, and broadcast the raw tx to the network.
 *
 * These functions replace the direct signing in signer.ts and tron-signer.ts
 * when the agent is running in enclave mode.
 */
import { JsonRpcProvider, parseUnits, formatEther, Contract } from 'ethers';
import type { EnclaveSigner } from './enclave-signer';
import type { TransferProposal, RefundProposal, Network, TronTxParams } from './types';
import { broadcastEvmTx, broadcastTronTx, type BroadcastResult } from '../wallet/broadcast';

// ERC-20 minimal ABI for gas estimation
const ERC20_ABI = [
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
];

// ─── Chain state fetchers ───

/** Fetch EVM nonce and gas parameters for a proposal. */
async function fetchEvmChainState(
  fromAddress: string,
  toAddress: string,
  rpcUrl: string,
  isNative: boolean,
  tokenContract?: string,
  amount?: string,
  decimals?: number,
): Promise<{
  nonce: number;
  chain_id: number;
  gas_limit: string;
  max_fee_per_gas?: string;
  max_priority_fee_per_gas?: string;
  gas_price?: string;
}> {
  const provider = new JsonRpcProvider(rpcUrl);
  const network = await provider.getNetwork();
  const nonce = await provider.getTransactionCount(fromAddress, 'pending');
  const feeData = await provider.getFeeData();

  // Estimate gas
  let gasLimit = 21000n;
  if (isNative) {
    try {
      const estimated = await provider.estimateGas({
        from: fromAddress,
        to: toAddress,
        value: 1n,
      });
      gasLimit = estimated > 21000n ? estimated + (estimated * 20n / 100n) : 21000n;
    } catch { /* fall back to 21000 */ }
  } else if (tokenContract && amount && decimals !== undefined) {
    try {
      const contract = new Contract(tokenContract, ERC20_ABI, provider);
      const amountWei = parseUnits(amount, decimals);
      const estimated = await contract.transfer.estimateGas(toAddress, amountWei, {
        from: fromAddress,
      });
      gasLimit = estimated + (estimated * 25n / 100n); // 25% buffer
    } catch {
      gasLimit = 100000n; // Safe fallback for ERC-20
    }
  }

  const result: {
    nonce: number;
    chain_id: number;
    gas_limit: string;
    max_fee_per_gas?: string;
    max_priority_fee_per_gas?: string;
    gas_price?: string;
  } = {
    nonce,
    chain_id: Number(network.chainId),
    gas_limit: gasLimit.toString(),
  };

  // EIP-1559 if available, otherwise legacy
  if (feeData.maxFeePerGas) {
    const bufferedMaxFee = feeData.maxFeePerGas + (feeData.maxFeePerGas * 30n / 100n);
    result.max_fee_per_gas = bufferedMaxFee.toString();
    if (feeData.maxPriorityFeePerGas) {
      result.max_priority_fee_per_gas = feeData.maxPriorityFeePerGas.toString();
    }
  } else if (feeData.gasPrice) {
    const bufferedGasPrice = feeData.gasPrice + (feeData.gasPrice * 30n / 100n);
    result.gas_price = bufferedGasPrice.toString();
  }

  return result;
}

/** Fetch TRON block reference parameters for a proposal. */
async function fetchTronParams(rpcUrl: string, feeLimit?: number): Promise<TronTxParams> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  const apiKey = process.env.TRONGRID_API_KEY;
  if (apiKey) {
    headers['TRON-PRO-API-KEY'] = apiKey;
  }

  // Get latest block for ref_block_bytes and ref_block_hash
  const res = await fetch(`${rpcUrl}/wallet/getnowblock`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to get TRON block: ${res.status}`);
  }
  const block = await res.json() as {
    block_header?: {
      raw_data?: {
        number?: number;
        txTrieRoot?: string;
        witness_address?: string;
        parentHash?: string;
      };
    };
    blockID?: string;
  };

  const blockNum = block.block_header?.raw_data?.number ?? 0;
  const blockId = block.blockID ?? '';

  // ref_block_bytes: bytes 6-7 of block number (2 bytes, hex)
  const numHex = blockNum.toString(16).padStart(16, '0');
  const refBlockBytes = numHex.slice(12, 16); // last 4 hex chars = 2 bytes

  // ref_block_hash: bytes 8-15 of block ID (8 bytes, hex)
  const refBlockHash = blockId.slice(16, 32); // chars 16-31 = 8 bytes

  const now = Date.now();

  return {
    ref_block_bytes: refBlockBytes,
    ref_block_hash: refBlockHash,
    expiration: now + 60_000, // 60s from now
    timestamp: now,
    fee_limit: feeLimit,
  };
}

// ─── Enclave-signed EVM operations ───

export interface EnclaveTransactionResult {
  txHash: string;
  fromAddress: string;
  rawTx?: string; // Signed raw tx bytes for broadcast retry on dedup
}

/**
 * Send native token (ETH/MATIC) via enclave signing + raw tx broadcast.
 */
export async function enclaveSendNativeToken(
  signer: EnclaveSigner,
  addressIndex: number,
  fromAddress: string,
  toAddress: string,
  amount: string,
  network: Network,
  invoiceIdOrRefundId: string,
  isForward: boolean,
  rpcUrl: string,
  cosignData?: { riftSignature: string; approvalId: string; paymentId: string; invoiceId: string; totpCode?: string; cosignAmount?: string },
  isGasRecovery?: boolean,
): Promise<EnclaveTransactionResult> {
  const chainState = await fetchEvmChainState(fromAddress, toAddress, rpcUrl, true);

  // Convert human-readable amount to wei (atomic units) for the enclave
  const { parseUnits } = await import('ethers');
  const amountWei = parseUnits(amount, 18).toString();

  const proposal: TransferProposal | RefundProposal = isForward
    ? {
        address_index: addressIndex,
        destination: toAddress,
        amount: amountWei,
        asset: network === 'ethereum' ? 'ETH' : 'POL',
        network,
        invoice_id: invoiceIdOrRefundId,
        is_native: true,
        // Deposit → gas wallet sweep: enclave skips the allowlist after verifying
        // the destination is the seed-derived gas wallet (native-only).
        is_gas_recovery: isGasRecovery || false,
        chain_id: chainState.chain_id,
        nonce: chainState.nonce,
        gas_limit: chainState.gas_limit,
        max_fee_per_gas: chainState.max_fee_per_gas,
        max_priority_fee_per_gas: chainState.max_priority_fee_per_gas,
        gas_price: chainState.gas_price,
      }
    : {
        address_index: addressIndex,
        destination: toAddress,
        amount: amountWei,
        asset: network === 'ethereum' ? 'ETH' : 'POL',
        network,
        refund_id: invoiceIdOrRefundId,
        is_native: true,
        chain_id: chainState.chain_id,
        nonce: chainState.nonce,
        gas_limit: chainState.gas_limit,
        max_fee_per_gas: chainState.max_fee_per_gas,
        max_priority_fee_per_gas: chainState.max_priority_fee_per_gas,
        gas_price: chainState.gas_price,
        // KYT cosign authorization (optional)
        ...(cosignData ? {
          rift_signature: cosignData.riftSignature,
          approval_id: cosignData.approvalId,
          payment_id: cosignData.paymentId,
          invoice_id: cosignData.invoiceId,
          totp_code: cosignData.totpCode,
          cosign_amount: cosignData.cosignAmount,
        } : {}),
      };

  const signed = isForward
    ? await signer.signForwardTransfer(proposal as TransferProposal)
    : await signer.signRefund(proposal as RefundProposal);

  // Broadcast signed raw tx
  const broadcast = await broadcastEvmTx(signed.rawTx, rpcUrl);

  return {
    txHash: broadcast.txHash || signed.txHash,
    fromAddress: signed.fromAddress,
    rawTx: signed.rawTx,
  };
}

/**
 * Sweep entire native balance (minus gas) via enclave signing.
 * The enclave computes the exact send amount = balance - gasCost.
 */
export async function enclaveSweepNativeToken(
  signer: EnclaveSigner,
  addressIndex: number,
  fromAddress: string,
  toAddress: string,
  network: Network,
  invoiceIdOrRefundId: string,
  isForward: boolean,
  rpcUrl: string,
  cosignData?: { riftSignature: string; approvalId: string; paymentId: string; invoiceId: string; totpCode?: string; cosignAmount?: string },
  isGasRecovery?: boolean,
): Promise<EnclaveTransactionResult> {
  // For sweeps, we compute the amount on the agent side (same as current executor)
  const provider = new JsonRpcProvider(rpcUrl);
  const balance = await provider.getBalance(fromAddress);
  const feeData = await provider.getFeeData();

  let gasLimit = 21000n;
  try {
    const estimated = await provider.estimateGas({
      from: fromAddress,
      to: toAddress,
      value: 1n,
    });
    gasLimit = estimated > 21000n ? estimated + (estimated * 20n / 100n) : 21000n;
  } catch { /* fallback */ }

  const baseGasPrice = feeData.maxFeePerGas || feeData.gasPrice || 0n;
  const bufferedGasPrice = baseGasPrice + (baseGasPrice * 30n / 100n);
  const gasCost = gasLimit * bufferedGasPrice;

  if (balance <= gasCost) {
    throw new Error(
      `Insufficient balance for sweep. Balance: ${formatEther(balance)}, Gas cost: ${formatEther(gasCost)}`
    );
  }

  const sendAmount = balance - gasCost;
  const sendAmountStr = formatEther(sendAmount);

  return enclaveSendNativeToken(
    signer, addressIndex, fromAddress, toAddress, sendAmountStr,
    network, invoiceIdOrRefundId, isForward, rpcUrl, cosignData, isGasRecovery,
  );
}

/**
 * Send ERC-20 tokens via enclave signing + raw tx broadcast.
 */
export async function enclaveSendErc20Token(
  signer: EnclaveSigner,
  addressIndex: number,
  fromAddress: string,
  tokenContract: string,
  toAddress: string,
  amount: string,
  decimals: number,
  network: Network,
  invoiceIdOrRefundId: string,
  isForward: boolean,
  rpcUrl: string,
  cosignData?: { riftSignature: string; approvalId: string; paymentId: string; invoiceId: string; totpCode?: string; cosignAmount?: string },
): Promise<EnclaveTransactionResult> {
  const chainState = await fetchEvmChainState(
    fromAddress, toAddress, rpcUrl, false, tokenContract, amount, decimals,
  );

  // Determine asset name from network context
  const asset = tokenContract ? guessAssetFromContract(tokenContract) : 'UNKNOWN';

  // Convert human-readable amount to atomic units for the enclave
  const { parseUnits } = await import('ethers');
  const amountAtomic = parseUnits(amount, decimals).toString();

  const proposal: TransferProposal | RefundProposal = isForward
    ? {
        address_index: addressIndex,
        destination: toAddress,
        amount: amountAtomic,
        asset,
        network,
        invoice_id: invoiceIdOrRefundId,
        token_contract: tokenContract,
        is_native: false,
        chain_id: chainState.chain_id,
        nonce: chainState.nonce,
        gas_limit: chainState.gas_limit,
        max_fee_per_gas: chainState.max_fee_per_gas,
        max_priority_fee_per_gas: chainState.max_priority_fee_per_gas,
        gas_price: chainState.gas_price,
      }
    : {
        address_index: addressIndex,
        destination: toAddress,
        amount: amountAtomic,
        asset,
        network,
        refund_id: invoiceIdOrRefundId,
        token_contract: tokenContract,
        is_native: false,
        chain_id: chainState.chain_id,
        nonce: chainState.nonce,
        gas_limit: chainState.gas_limit,
        max_fee_per_gas: chainState.max_fee_per_gas,
        max_priority_fee_per_gas: chainState.max_priority_fee_per_gas,
        gas_price: chainState.gas_price,
        ...(cosignData ? {
          rift_signature: cosignData.riftSignature,
          approval_id: cosignData.approvalId,
          payment_id: cosignData.paymentId,
          invoice_id: cosignData.invoiceId,
          totp_code: cosignData.totpCode,
          cosign_amount: cosignData.cosignAmount,
        } : {}),
      };

  const signed = isForward
    ? await signer.signForwardTransfer(proposal as TransferProposal)
    : await signer.signRefund(proposal as RefundProposal);

  const broadcast = await broadcastEvmTx(signed.rawTx, rpcUrl);

  return {
    txHash: broadcast.txHash || signed.txHash,
    fromAddress: signed.fromAddress,
    rawTx: signed.rawTx,
  };
}

// ─── Enclave-signed TRON operations ───

/**
 * Send native TRX via enclave signing + raw tx broadcast.
 */
export async function enclaveSendTrx(
  signer: EnclaveSigner,
  addressIndex: number,
  toAddress: string,
  amount: string,
  network: 'tron',
  invoiceIdOrRefundId: string,
  isForward: boolean,
  rpcUrl: string,
  isGasFunding?: boolean,
  cosignData?: { riftSignature: string; approvalId: string; paymentId: string; invoiceId: string; totpCode?: string; cosignAmount?: string },
  isGasRecovery?: boolean,
): Promise<EnclaveTransactionResult> {
  const tronParams = await fetchTronParams(rpcUrl);

  // Pass human-readable amount (e.g. "11.89") — enclave converts to sun internally
  // via decimal_to_smallest_unit(amount, 6). Do NOT pre-convert here (double conversion bug).

  const proposal: TransferProposal | RefundProposal = isForward
    ? {
        address_index: addressIndex,
        destination: toAddress,
        amount,
        asset: 'TRX',
        network,
        invoice_id: invoiceIdOrRefundId,
        is_native: true,
        is_gas_funding: isGasFunding || false,
        // Deposit → gas wallet sweep (native-only; enclave verifies destination).
        is_gas_recovery: isGasRecovery || false,
        tron_params: tronParams,
      }
    : {
        address_index: addressIndex,
        destination: toAddress,
        amount,
        asset: 'TRX',
        network,
        refund_id: invoiceIdOrRefundId,
        is_native: true,
        tron_params: tronParams,
        ...(cosignData ? {
          rift_signature: cosignData.riftSignature,
          approval_id: cosignData.approvalId,
          payment_id: cosignData.paymentId,
          invoice_id: cosignData.invoiceId,
          totp_code: cosignData.totpCode,
          cosign_amount: cosignData.cosignAmount,
        } : {}),
      };

  const signed = isForward
    ? await signer.signForwardTransfer(proposal as TransferProposal)
    : await signer.signRefund(proposal as RefundProposal);

  const broadcast = await broadcastTronTx(signed.rawTx, rpcUrl);

  return {
    txHash: broadcast.txHash || signed.txHash,
    fromAddress: signed.fromAddress,
    rawTx: signed.rawTx,
  };
}

/**
 * Send TRC-20 tokens via enclave signing + raw tx broadcast.
 */
export async function enclaveSendTrc20(
  signer: EnclaveSigner,
  addressIndex: number,
  tokenContract: string,
  toAddress: string,
  amount: string,
  network: 'tron',
  invoiceIdOrRefundId: string,
  isForward: boolean,
  rpcUrl: string,
  feeLimit?: number,
  cosignData?: { riftSignature: string; approvalId: string; paymentId: string; invoiceId: string; totpCode?: string; cosignAmount?: string },
): Promise<EnclaveTransactionResult> {
  const tronParams = await fetchTronParams(rpcUrl, feeLimit);
  const asset = guessAssetFromContract(tokenContract);

  // Convert human-readable amount to atomic units for the enclave (TRC-20: 6 decimals for USDT/USDC)
  const { parseUnits: parseTrc20Units } = await import('ethers');
  const trc20Decimals = (asset === 'USDT' || asset === 'USDC') ? 6 : 18;
  const amountAtomic = parseTrc20Units(amount, trc20Decimals).toString();

  const proposal: TransferProposal | RefundProposal = isForward
    ? {
        address_index: addressIndex,
        destination: toAddress,
        amount: amountAtomic,
        asset,
        network,
        invoice_id: invoiceIdOrRefundId,
        token_contract: tokenContract,
        is_native: false,
        tron_params: tronParams,
      }
    : {
        address_index: addressIndex,
        destination: toAddress,
        amount: amountAtomic,
        asset,
        network,
        refund_id: invoiceIdOrRefundId,
        token_contract: tokenContract,
        is_native: false,
        tron_params: tronParams,
        ...(cosignData ? {
          rift_signature: cosignData.riftSignature,
          approval_id: cosignData.approvalId,
          payment_id: cosignData.paymentId,
          invoice_id: cosignData.invoiceId,
          totp_code: cosignData.totpCode,
          cosign_amount: cosignData.cosignAmount,
        } : {}),
      };

  const signed = isForward
    ? await signer.signForwardTransfer(proposal as TransferProposal)
    : await signer.signRefund(proposal as RefundProposal);

  const broadcast = await broadcastTronTx(signed.rawTx, rpcUrl);

  return {
    txHash: broadcast.txHash || signed.txHash,
    fromAddress: signed.fromAddress,
    rawTx: signed.rawTx,
  };
}

// ─── Enclave gas funding ───

/**
 * Fund gas at a deposit address from the gas wallet, via enclave signing.
 * The gas wallet is at index 0, is_gas_wallet=true.
 */
export async function enclaveFundGas(
  signer: EnclaveSigner,
  depositAddress: string,
  amount: string,
  network: Network,
  rpcUrl: string,
): Promise<EnclaveTransactionResult> {
  // Gas wallet is is_gas_wallet=true at index 0
  const { address: gasAddress } = await signer.deriveAddress(0, network, true);

  // Diagnostic: log gas wallet balance before funding
  const diagProvider = new JsonRpcProvider(rpcUrl);
  const gasBalance = await diagProvider.getBalance(gasAddress);
  console.log(`[enclaveFundGas] Gas wallet ${gasAddress} balance: ${formatEther(gasBalance)}, funding ${amount} to ${depositAddress}`);

  const chainState = await fetchEvmChainState(gasAddress, depositAddress, rpcUrl, true);

  // Convert human-readable amount to wei for the enclave
  const { parseUnits: parseUnitsGas } = await import('ethers');
  const amountWeiGas = parseUnitsGas(amount, 18).toString();

  const proposal: TransferProposal = {
    address_index: 0,
    destination: depositAddress,
    amount: amountWeiGas,
    asset: network === 'ethereum' ? 'ETH' : 'POL',
    network,
    invoice_id: `gas-funding-${Date.now()}`, // Internal use, not deduped
    is_native: true,
    is_gas_funding: true, // Skip destination allowlist (enclave verifies dest is seed-derived)
    chain_id: chainState.chain_id,
    nonce: chainState.nonce,
    gas_limit: chainState.gas_limit,
    max_fee_per_gas: chainState.max_fee_per_gas,
    max_priority_fee_per_gas: chainState.max_priority_fee_per_gas,
    gas_price: chainState.gas_price,
  };

  // Sign as forward (gas funding is a transfer from gas wallet)
  const signed = await signer.signForwardTransfer(proposal);
  const broadcast = await broadcastEvmTx(signed.rawTx, rpcUrl);

  return {
    txHash: broadcast.txHash || signed.txHash,
    fromAddress: signed.fromAddress,
  };
}

// ─── Helpers ───

/** Map known token contract addresses to asset names. */
const KNOWN_CONTRACTS: Record<string, string> = {
  // EVM
  '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',  // Ethereum USDT
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',  // Ethereum USDC
  '0xc2132d05d31c914a87c6611c10748aeb04b58e8f': 'USDT',  // Polygon USDT
  '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': 'USDC',  // Polygon USDC
  // TRON
  'tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t': 'USDT',  // TRON USDT
  'tekxitehnzsme2xqrbj4w32run966rdz8': 'USDC',   // TRON USDC
};

function guessAssetFromContract(address: string): string {
  return KNOWN_CONTRACTS[address.toLowerCase()] || 'UNKNOWN';
}
