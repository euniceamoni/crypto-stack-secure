/** Core domain types shared across listener, scoring, enforcement, and API. */

export type RiskTier = 'low' | 'medium' | 'high';

export type AccountStatus = 'active' | 'flagged' | 'frozen';

export type AutomationLevel = 'manual' | 'notify';

export type Direction = 'in' | 'out';

export interface MonitoredAccount {
  address: string;
  label: string | null;
  monitoringEnabled: boolean;
  automationLevel: AutomationLevel;
  createdAt: Date;
}

/** A payment observed on-chain, normalized for storage and scoring. */
export interface ObservedTransaction {
  txHash: string;
  opId: string;
  account: string;
  counterparty: string;
  direction: Direction;
  asset: string;
  amount: string; // decimal string; never floats for money
  memo: string | null;
  ledger: number;
  occurredAt: Date;
}

export interface StoredTransaction extends ObservedTransaction {
  id: number;
  ingestedAt: Date;
}

/** One heuristic's contribution to a transaction's risk score. */
export interface RiskSignal {
  rule: string;
  score: number;
  detail: string;
}

export interface RiskAssessment {
  score: number;
  tier: RiskTier;
  signals: RiskSignal[];
}

export type FlagStatus = 'pending' | 'approved' | 'dismissed';

export interface Flag {
  id: number;
  account: string;
  txHash: string | null;
  score: number;
  tier: RiskTier;
  reasons: RiskSignal[];
  status: FlagStatus;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  subject: string;
  details: Record<string, unknown>;
  createdAt: Date;
}
