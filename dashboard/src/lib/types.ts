export type RiskTier = 'low' | 'medium' | 'high';
export type AccountStatus = 'active' | 'flagged' | 'frozen';
export type AutomationLevel = 'manual' | 'notify';
export type FlagStatus = 'pending' | 'approved' | 'dismissed';

export interface MonitoredAccount {
  address: string;
  label: string | null;
  monitoringEnabled: boolean;
  automationLevel: AutomationLevel;
  createdAt: string;
}

export interface StoredTransaction {
  id: number;
  txHash: string;
  account: string;
  counterparty: string;
  direction: 'in' | 'out';
  asset: string;
  amount: string;
  memo: string | null;
  ledger: number;
  occurredAt: string;
}

export interface RiskSignal {
  rule: string;
  score: number;
  detail: string;
}

export interface Flag {
  id: number;
  account: string;
  txHash: string | null;
  score: number;
  tier: RiskTier;
  reasons: RiskSignal[];
  status: FlagStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  subject: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface PolicyView {
  mirror: {
    account: string;
    maxTxAmount: string | null;
    allowlistMode: boolean;
    allowedCounterparties: string[];
    approvers: string[];
    unfreezeThreshold: number | null;
    status: AccountStatus;
    syncedAt: string | null;
  } | null;
  onChainStatus: AccountStatus | null;
}
