import type {
  AuditEntry,
  Flag,
  FlagStatus,
  MonitoredAccount,
  PolicyView,
  StoredTransaction,
} from './types';

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

interface Envelope<T> {
  success: boolean;
  data: T | null;
  error: string | null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
    cache: 'no-store',
  });
  const body = (await res.json()) as Envelope<T>;
  if (!res.ok || !body.success || body.data === null) {
    throw new Error(body.error ?? `request failed: ${res.status}`);
  }
  return body.data;
}

export const api = {
  listAccounts: () => request<MonitoredAccount[]>('/accounts'),

  addAccount: (address: string, label: string | null) =>
    request<MonitoredAccount>('/accounts', {
      method: 'POST',
      body: JSON.stringify({ address, label }),
    }),

  removeAccount: (address: string) =>
    request<{ removed: string }>(`/accounts/${address}`, { method: 'DELETE' }),

  accountTransactions: (address: string, limit = 50) =>
    request<StoredTransaction[]>(`/accounts/${address}/transactions?limit=${limit}`),

  accountPolicy: (address: string) => request<PolicyView>(`/accounts/${address}/policy`),

  listFlags: (status: FlagStatus = 'pending') =>
    request<Flag[]>(`/flags?status=${status}`),

  approveFlag: (id: number, reviewer: string, note: string | null) =>
    request<{ onChainTx: string }>(`/flags/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ reviewer, note }),
    }),

  dismissFlag: (id: number, reviewer: string, note: string | null) =>
    request<Flag>(`/flags/${id}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({ reviewer, note }),
    }),

  setAutomation: (address: string, level: 'manual' | 'notify') =>
    request<MonitoredAccount>(`/accounts/${address}/automation`, {
      method: 'POST',
      body: JSON.stringify({ level }),
    }),

  requestReview: (address: string, reviewer: string, note: string | null) =>
    request<{ requested: string }>(`/accounts/${address}/request-review`, {
      method: 'POST',
      body: JSON.stringify({ reviewer, note }),
    }),

  addDenylist: (address: string, reason: string) =>
    request<{ address: string; reason: string }>('/denylist', {
      method: 'POST',
      body: JSON.stringify({ address, reason }),
    }),

  auditLog: (limit = 100) => request<AuditEntry[]>(`/audit?limit=${limit}`),
};
