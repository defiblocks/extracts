import { useState } from 'react';
import { Copy, Check, ChevronDown, ChevronRight, Fuel } from 'lucide-react';
import { Spinner } from './ui/Spinner';
import type { GasWalletResponse } from '../api/client';
import { cn } from '../lib/utils';

interface GasWalletProps {
  data: GasWalletResponse | null;
  loading: boolean;
}

type GasStatus = 'healthy' | 'low' | 'empty' | 'unknown';

function getStatus(balance: string | undefined, threshold: number): GasStatus {
  if (balance === undefined) return 'unknown';
  const v = parseFloat(balance);
  if (v === 0) return 'empty';
  if (v < threshold) return 'low';
  return 'healthy';
}

function statusColor(s: GasStatus): string {
  switch (s) {
    case 'healthy': return 'bg-green-500';
    case 'low': return 'bg-amber-500';
    case 'empty': return 'bg-red-500';
    default: return 'bg-gray-300';
  }
}

function statusBadge(s: GasStatus): { text: string; cls: string } {
  switch (s) {
    case 'healthy': return { text: 'Healthy', cls: 'text-green-700 bg-green-50' };
    case 'low': return { text: 'Low', cls: 'text-amber-700 bg-amber-50' };
    case 'empty': return { text: 'Empty', cls: 'text-red-700 bg-red-50' };
    default: return { text: '—', cls: 'text-gray bg-gray-50' };
  }
}

function formatBalance(balance: string | undefined, decimals: number): string {
  if (!balance) return '0';
  const v = parseFloat(balance);
  if (v === 0) return '0';
  if (v < Math.pow(10, -decimals)) return `<${Math.pow(10, -decimals)}`;
  return v.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => { navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }); }}
      className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium rounded border border-gray-200 hover:bg-gray-50 transition-colors"
    >
      {copied ? <Check className="h-3 w-3 text-green-600" /> : <Copy className="h-3 w-3 text-gray" />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

interface ChainRowProps {
  name: string;
  symbol: string;
  balance: string | undefined;
  threshold: number;
  decimals: number;
  dotColor: string;
}

function ChainRow({ name, symbol, balance, threshold, decimals, dotColor }: ChainRowProps) {
  const status = getStatus(balance, threshold);
  const badge = statusBadge(status);
  return (
    <div className="flex items-center justify-between py-1.5">
      <div className="flex items-center gap-2">
        <span className={cn('w-1.5 h-1.5 rounded-full', dotColor)} />
        <span className="text-sm text-gray-dark">{name}</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-sm font-mono text-gray-dark">{formatBalance(balance, decimals)} {symbol}</span>
        <span className={cn('text-[10px] font-semibold px-1.5 py-0.5 rounded', badge.cls)}>{badge.text}</span>
      </div>
    </div>
  );
}

export function GasWallet({ data, loading }: GasWalletProps) {
  const [expanded, setExpanded] = useState(false);

  if (loading) {
    return (
      <div className="flex justify-center py-4">
        <Spinner className="h-5 w-5 text-gray" />
      </div>
    );
  }

  if (!data || data.error) {
    return data?.error ? <p className="text-sm text-red-600">{data.error}</p> : null;
  }

  const ethStatus = getStatus(data.ethereumBalance, 0.005);
  const polStatus = getStatus(data.polygonBalance, 0.1);
  const tronStatus = data.tronAddress ? getStatus(data.tronBalance, 15) : null;

  const worstStatus = [ethStatus, polStatus, ...(tronStatus ? [tronStatus] : [])];
  const hasIssue = worstStatus.some(s => s === 'empty' || s === 'low');
  const issueCount = worstStatus.filter(s => s === 'empty' || s === 'low').length;

  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
      {/* Compact header — always visible */}
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-gray-50 transition-colors"
      >
        <div className="flex items-center gap-2">
          <Fuel className="h-4 w-4 text-gray" />
          <span className="text-sm font-medium text-gray-dark">Gas Health</span>
          {hasIssue && (
            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700">
              {issueCount} {issueCount === 1 ? 'chain needs funding' : 'chains need funding'}
            </span>
          )}
        </div>
        <div className="flex items-center gap-3">
          {/* Compact status chips */}
          <div className="hidden sm:flex items-center gap-2">
            <span className="flex items-center gap-1 text-[10px] text-gray">
              <span className={cn('w-1.5 h-1.5 rounded-full', statusColor(ethStatus))} /> ETH
            </span>
            <span className="flex items-center gap-1 text-[10px] text-gray">
              <span className={cn('w-1.5 h-1.5 rounded-full', statusColor(polStatus))} /> POL
            </span>
            {tronStatus && (
              <span className="flex items-center gap-1 text-[10px] text-gray">
                <span className={cn('w-1.5 h-1.5 rounded-full', statusColor(tronStatus))} /> TRX
              </span>
            )}
          </div>
          {expanded ? <ChevronDown className="h-4 w-4 text-gray" /> : <ChevronRight className="h-4 w-4 text-gray" />}
        </div>
      </button>

      {/* Expanded: balances + funding addresses */}
      {expanded && (
        <div className="px-4 pb-4 border-t border-gray-100">
          {/* EVM group */}
          <div className="pt-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-[10px] font-semibold text-gray uppercase tracking-wider">EVM Networks</span>
              {data.address && <CopyButton text={data.address} />}
            </div>
            {data.address && (
              <code className="block text-[11px] text-gray font-mono mb-2 truncate">{data.address}</code>
            )}
            <div className="divide-y divide-gray-50">
              <ChainRow name="Ethereum" symbol="ETH" balance={data.ethereumBalance} threshold={0.005} decimals={6} dotColor="bg-blue-500" />
              <ChainRow name="Polygon" symbol="POL" balance={data.polygonBalance} threshold={0.1} decimals={4} dotColor="bg-purple-500" />
            </div>
            {ethStatus === 'empty' && (
              <p className="text-[10px] text-red-600 mt-1">Add ETH to the EVM address before Ethereum tasks can execute.</p>
            )}
            {ethStatus === 'low' && (
              <p className="text-[10px] text-amber-600 mt-1">ETH balance is low. Top up soon to avoid stuck tasks.</p>
            )}
          </div>

          {/* TRON group */}
          {data.tronAddress && (
            <div className="pt-3 mt-3 border-t border-gray-100">
              <div className="flex items-center justify-between mb-1">
                <span className="text-[10px] font-semibold text-gray uppercase tracking-wider">TRON Network</span>
                <CopyButton text={data.tronAddress} />
              </div>
              <code className="block text-[11px] text-gray font-mono mb-2 truncate">{data.tronAddress}</code>
              <ChainRow name="TRON" symbol="TRX" balance={data.tronBalance} threshold={15} decimals={3} dotColor="bg-red-500" />
              {tronStatus === 'empty' && (
                <p className="text-[10px] text-red-600 mt-1">Add TRX to the TRON address before TRON tasks can execute.</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
