import { createHash } from 'crypto';
import { PushBatchItem, PushBatchOutcome, PushNotificationProvider } from '../../src/modules/notifications/push-provider.interface';

/** Fictional FCM client: records every call, adds latency, answers per token. No network, no credentials. */
export class FakePushProvider implements PushNotificationProvider {
  calls: { size: number; tokens: string[] }[] = [];
  inFlight = 0;
  maxInFlight = 0;
  latencyMs = 0;
  /** Per-token override; anything not listed is ACCEPTED. */
  outcomes = new Map<string, PushBatchOutcome['status']>();
  failWholeCall = false;
  sent = new Map<string, number>();

  reset() {
    this.calls = []; this.inFlight = 0; this.maxInFlight = 0; this.latencyMs = 0;
    this.outcomes.clear(); this.failWholeCall = false; this.sent.clear();
  }

  async send(): Promise<never> { throw new Error('single sends are not used by the batch lane'); }

  async sendBatch(items: PushBatchItem[]): Promise<PushBatchOutcome[]> {
    this.calls.push({ size: items.length, tokens: items.map(i => i.token) });
    this.inFlight++; this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.latencyMs) await new Promise(resolve => setTimeout(resolve, this.latencyMs));
      if (this.failWholeCall) throw new Error('fictional provider outage');
      return items.map(item => {
        this.sent.set(item.token, (this.sent.get(item.token) ?? 0) + 1);
        const status = this.outcomes.get(item.token) ?? 'ACCEPTED';
        return status === 'ACCEPTED'
          ? { status, receiptHash: createHash('sha256').update('fictional/' + item.token + '/' + this.sent.get(item.token)).digest('hex') }
          : { status } as PushBatchOutcome;
      });
    } finally { this.inFlight--; }
  }
}
