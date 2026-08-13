/**
 * EVM chain read-only helpers.
 *
 * The `sendNativeToken`, `sendErc20Token`, and `sweepNativeToken` functions
 * that used to live here signed with an in-agent AbstractSigner (i.e. the
 * agent holds a private key). They were removed with the Pillar 4 local-
 * signing wipe — all EVM signing now happens inside the Nitro enclave via
 * `evm_tx::sign_transfer`, called through
 * `enclave/executor-bridge.ts::enclaveSendNativeToken` and friends.
 *
 * Only read-only chain queries stay here — they don't touch private keys
 * and the agent is the right place for them (RPC calls, decimal-format
 * conversion for UI).
 */
import { JsonRpcProvider, Contract, formatEther, formatUnits } from 'ethers';

// ERC-20 minimal ABI for balance/decimals queries. `transfer` is intentionally
// not in this list — it's never called from the agent; the enclave signs
// ERC-20 transfers directly in Rust (evm_tx::sign_transfer with an ERC-20
// calldata payload).
const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
];

/**
 * Get native token balance for an address (ETH on Ethereum, MATIC on Polygon).
 */
export async function getNativeBalance(
  address: string,
  rpcUrl: string,
): Promise<string> {
  const provider = new JsonRpcProvider(rpcUrl);
  const balance = await provider.getBalance(address);
  return formatEther(balance);
}

/**
 * Get ERC-20 token balance for an address, returned as a human-decimal string.
 */
export async function getErc20Balance(
  address: string,
  tokenContract: string,
  rpcUrl: string,
): Promise<string> {
  const provider = new JsonRpcProvider(rpcUrl);
  const contract = new Contract(tokenContract, ERC20_ABI, provider);
  const [balance, decimals] = await Promise.all([
    contract.balanceOf(address),
    contract.decimals(),
  ]);
  return formatUnits(balance, decimals);
}

/**
 * Get ERC-20 token decimals. Used by the agent to pre-compute atomic
 * amounts (e.g. wei) for enclave TransferProposals.
 */
export async function getTokenDecimals(
  tokenContract: string,
  rpcUrl: string,
): Promise<number> {
  const provider = new JsonRpcProvider(rpcUrl);
  const contract = new Contract(tokenContract, ERC20_ABI, provider);
  return Number(await contract.decimals());
}
