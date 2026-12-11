import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Resend } from 'resend';

const OTP_SUBJECT = 'नेपाली वंशावली — Verification code';
const SENDER_NAME = 'Nepali Bansawali';
const SEND_TIMEOUT_MS = 10000;

function otpText(code: string): string {
  return 'तपाईंको प्रमाणीकरण कोड / Your verification code: ' + code +
    '\n५ मिनेटमा म्याद सकिन्छ। / Expires in five minutes. Never share this code.';
}

const DELETION_SUBJECT = 'नेपाली वंशावली — Account deleted';
const DELETION_TEXT = 'तपाईंको खाता हटाइयो। वंशवृक्षको तथ्याङ्क परिवारको अभिलेखका रूपमा सुरक्षित रहन्छ।' +
  '\nYour Nepali Bansawali account has been deleted. The family tree record is kept. If this was not you, contact the family administrators.';

export abstract class EmailProvider {
  abstract sendCode(email: string, code: string, requestId: string): Promise<void>;
  /** Account deletion confirmation (doc 19 section 2, step 5). Providers that cannot send keep this no-op. */
  async sendAccountDeletedNotice(_email: string, _requestId: string): Promise<void> {}
}

/** Only the secret store supplies EMAIL_API_KEY. No provider response is logged. */
@Injectable()
export class BrevoEmailProvider extends EmailProvider {
  async sendCode(email: string, code: string, requestId: string): Promise<void> {
    const key = process.env.EMAIL_API_KEY;
    const sender = process.env.EMAIL_SENDER;
    if (!key || !sender) throw new ServiceUnavailableException('Email delivery is unavailable');
    try {
      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: { name: SENDER_NAME, email: sender },
          to: [{ email }],
          subject: OTP_SUBJECT,
          textContent: otpText(code),
          headers: { 'X-Mailin-custom': 'challenge:' + requestId },
        }),
      });
      if (!response.ok) throw new Error('Email rejected');
    } catch {
      throw new ServiceUnavailableException('Email delivery is unavailable');
    }
  }

  async sendAccountDeletedNotice(email: string, requestId: string): Promise<void> {
    const key = process.env.EMAIL_API_KEY;
    const sender = process.env.EMAIL_SENDER;
    if (!key || !sender) throw new ServiceUnavailableException('Email delivery is unavailable');
    try {
      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: { name: SENDER_NAME, email: sender },
          to: [{ email }],
          subject: DELETION_SUBJECT,
          textContent: DELETION_TEXT,
          headers: { 'X-Mailin-custom': 'deletion:' + requestId },
        }),
      });
      if (!response.ok) throw new Error('Email rejected');
    } catch {
      throw new ServiceUnavailableException('Email delivery is unavailable');
    }
  }
}

/**
 * Resend (E5-1 staging). RESEND_API_KEY comes from the secret store only; EMAIL_SENDER must be on a
 * domain verified in Resend (onboarding@resend.dev is for local testing only and delivers only to the
 * Resend account owner). Neither the code, the recipient nor any provider response is logged.
 */
@Injectable()
export class ResendEmailProvider extends EmailProvider {
  private client?: Resend;
  private clientKey?: string;

  /** Overridable in tests. */
  protected createClient(key: string): Resend {
    return new Resend(key);
  }

  async sendCode(email: string, code: string, requestId: string): Promise<void> {
    const key = process.env.RESEND_API_KEY;
    const sender = process.env.EMAIL_SENDER;
    if (!key || !sender) throw new ServiceUnavailableException('Email delivery is unavailable');
    if (!this.client || this.clientKey !== key) {
      this.client = this.createClient(key);
      this.clientKey = key;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), SEND_TIMEOUT_MS);
        timer.unref();
      });
      const { error } = await Promise.race([
        this.client.emails.send(
          {
            from: `${SENDER_NAME} <${sender}>`,
            to: [email],
            subject: OTP_SUBJECT,
            text: otpText(code),
            tags: [{ name: 'category', value: 'email_otp' }],
          },
          // One send per OTP challenge; safe on retries. Contains no code or address.
          { idempotencyKey: `email-otp/${requestId}` },
        ),
        timeout,
      ]);
      if (error) throw new Error('Email rejected');
    } catch {
      throw new ServiceUnavailableException('Email delivery is unavailable');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async sendAccountDeletedNotice(email: string, requestId: string): Promise<void> {
    const key = process.env.RESEND_API_KEY;
    const sender = process.env.EMAIL_SENDER;
    if (!key || !sender) throw new ServiceUnavailableException('Email delivery is unavailable');
    if (!this.client || this.clientKey !== key) {
      this.client = this.createClient(key);
      this.clientKey = key;
    }
    try {
      const { error } = await Promise.race([
        this.client.emails.send(
          { from: `${SENDER_NAME} <${sender}>`, to: [email], subject: DELETION_SUBJECT, text: DELETION_TEXT,
            tags: [{ name: 'category', value: 'account_deleted' }] },
          { idempotencyKey: `account-deleted/${requestId}` },
        ),
        new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('timeout')), SEND_TIMEOUT_MS).unref(); }),
      ]);
      if (error) throw new Error('Email rejected');
    } catch {
      throw new ServiceUnavailableException('Email delivery is unavailable');
    }
  }
}

/** Injectable capture for isolated tests. Never exposed through an HTTP endpoint. */
@Injectable()
export class CaptureEmailProvider extends EmailProvider {
  private readonly codes = new Map<string, string>();
  async sendCode(email: string, code: string): Promise<void> {
    if (!['development', 'test'].includes(process.env.NODE_ENV || '')) {
      throw new ServiceUnavailableException('Email capture is disabled');
    }
    if (this.codes.size >= 100) this.codes.delete(this.codes.keys().next().value!);
    this.codes.set(email, code);
  }
  readonly notices: string[] = [];
  async sendAccountDeletedNotice(email: string): Promise<void> {
    if (!['development', 'test'].includes(process.env.NODE_ENV || '')) {
      throw new ServiceUnavailableException('Email capture is disabled');
    }
    this.notices.push(email);
  }
  takeCode(email: string): string | undefined {
    const code = this.codes.get(email);
    this.codes.delete(email);
    return code;
  }
}

/** EMAIL_PROVIDER: 'resend' | 'brevo' (default) | 'capture' (development/test only). */
export function selectEmailProvider(env: NodeJS.ProcessEnv = process.env): new (...args: never[]) => EmailProvider {
  if (['development', 'test'].includes(env.NODE_ENV || '') && env.EMAIL_PROVIDER === 'capture') return CaptureEmailProvider;
  if (env.EMAIL_PROVIDER === 'resend') return ResendEmailProvider;
  return BrevoEmailProvider;
}
