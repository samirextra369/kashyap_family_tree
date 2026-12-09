export const PUSH_NOTIFICATION_PROVIDER = Symbol('PUSH_NOTIFICATION_PROVIDER');
export type PushProviderOutcome =
  | { status: 'ACCEPTED'; receiptHash: string }
  | { status: 'INVALID_TOKEN' | 'REJECTED' | 'UNKNOWN' | 'SKIPPED' };

/** Batched sends add one definite, retryable outcome: FCM answered unavailable, internal or quota. */
export type PushBatchOutcome = PushProviderOutcome | { status: 'TRANSIENT' };

export interface PushBatchItem { token: string; deliveryId: string }

/** Acceptance is an authenticated provider acknowledgement, never device delivery. */
export interface PushNotificationProvider {
  send(token: string, deliveryId: string, authorize: () => Promise<boolean>): Promise<PushProviderOutcome>;
  /**
   * E0-6: send up to 500 tokens in one call and answer per token, in input order. A rejected promise
   * means nothing is known about any item (callers record UNKNOWN, never resend).
   */
  sendBatch?(items: PushBatchItem[]): Promise<PushBatchOutcome[]>;
}
