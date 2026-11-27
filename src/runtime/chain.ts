import { createPublicClient, decodeEventLog, http, parseAbi, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';
import { USDC } from '../payments.js';
import { requireThat, RuntimeFault } from './common.js';

export interface TransferProof { transaction: string; from: string; to: string; amount: string; nonce?: string }
export interface ChainReader {
  balance(wallet: string): Promise<bigint>;
  confirmTransfer(proof: TransferProof): Promise<void>;
}
const abi = parseAbi(['function balanceOf(address) view returns (uint256)', 'event Transfer(address indexed from,address indexed to,uint256 value)', 'event AuthorizationUsed(address indexed authorizer,bytes32 indexed nonce)']);
export class BaseUsdcReader implements ChainReader {
  private readonly client;
  constructor(url = 'https://mainnet.base.org') {
    const u = new URL(url);
    requireThat((u.protocol === 'https:' || u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) && !u.username && !u.password && !u.hash, 'invalid_rpc');
    this.client = createPublicClient({ chain: base, transport: http(url, { retryCount: 0, timeout: 10000 }) });
  }
  async balance(wallet: string) {
    try {
      requireThat(await this.client.getChainId() === 8453, 'wrong_rpc_chain');
      return await this.client.readContract({ address: USDC, abi, functionName: 'balanceOf', args: [wallet as Address] });
    } catch (e) { if (e instanceof RuntimeFault) throw e; throw new RuntimeFault('chain_unavailable', true); }
  }
  async confirmTransfer(proof: TransferProof) {
    try {
      requireThat(await this.client.getChainId() === 8453, 'wrong_rpc_chain');
      const r = await this.client.getTransactionReceipt({ hash: proof.transaction as Hex });
      requireThat(r.transactionHash.toLowerCase() === proof.transaction.toLowerCase(), 'transaction_mismatch');
      requireThat(r.status === 'success', 'transaction_reverted');
      const tip = await this.client.getBlockNumber({ cacheTime: 0 });
      if (tip < r.blockNumber + 2n) throw new RuntimeFault('chain_confirming', true);
      const block = await this.client.getBlock({ blockNumber: r.blockNumber });
      if (!block.hash || block.hash.toLowerCase() !== r.blockHash.toLowerCase()) throw new RuntimeFault('chain_confirming', true);
      const matches = r.logs.filter(log => {
        if (log.address.toLowerCase() !== USDC.toLowerCase()) return false;
        try { const e = decodeEventLog({ abi, data: log.data, topics: log.topics });
          return e.eventName === 'Transfer' && e.args.from.toLowerCase() === proof.from.toLowerCase() && e.args.to.toLowerCase() === proof.to.toLowerCase() && e.args.value === BigInt(proof.amount);
        } catch { return false; }
      });
      requireThat(matches.length === 1, 'transfer_mismatch');
      if (proof.nonce) {
        const used = r.logs.some(log => {
          if (log.address.toLowerCase() !== USDC.toLowerCase()) return false;
          try { const e = decodeEventLog({ abi, data: log.data, topics: log.topics });
            return e.eventName === 'AuthorizationUsed' && e.args.authorizer.toLowerCase() === proof.from.toLowerCase() && e.args.nonce.toLowerCase() === proof.nonce!.toLowerCase();
          } catch { return false; }
        });
        requireThat(used, 'authorization_nonce_not_confirmed');
      }
    } catch (e) { if (e instanceof RuntimeFault) throw e; throw new RuntimeFault('chain_unavailable', true); }
  }
}
