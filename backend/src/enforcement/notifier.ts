import type { RiskAssessment } from '../types.js';

export interface Alert {
  account: string;
  txHash: string | null;
  tier: RiskAssessment['tier'];
  score: number;
  signals: RiskAssessment['signals'];
  flagId: number | null;
}

export interface Notifier {
  notify(alert: Alert): Promise<void>;
}

/** Posts alerts to a configured webhook. No-op when no URL is configured. */
export class WebhookNotifier implements Notifier {
  constructor(private readonly webhookUrl: string | undefined) {}

  async notify(alert: Alert): Promise<void> {
    if (!this.webhookUrl) return;
    const res = await fetch(this.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'guardian',
        kind: 'risk_alert',
        ...alert,
        at: new Date().toISOString(),
      }),
    });
    if (!res.ok) {
      throw new Error(`alert webhook returned ${res.status}`);
    }
  }
}
