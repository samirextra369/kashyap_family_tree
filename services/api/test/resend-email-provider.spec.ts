import { ServiceUnavailableException } from '@nestjs/common';
import type { Resend } from 'resend';
import {
  BrevoEmailProvider,
  CaptureEmailProvider,
  ResendEmailProvider,
  selectEmailProvider,
} from '../src/modules/auth/email/email-provider';

// E5-1: Resend email OTP provider. The SDK is mocked; no network, no real key.
class TestResendProvider extends ResendEmailProvider {
  send = jest.fn();
  keys: string[] = [];
  protected override createClient(key: string): Resend {
    this.keys.push(key);
    return { emails: { send: this.send } } as unknown as Resend;
  }
}

describe('ResendEmailProvider (E5-1)', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.RESEND_API_KEY = 're_test_fictional_key';
    process.env.EMAIL_SENDER = 'otp@example.org';
  });
  afterEach(() => {
    process.env = { ...saved };
    jest.restoreAllMocks();
  });

  it('sends one bilingual OTP email with an idempotency key that holds no code or address', async () => {
    const p = new TestResendProvider();
    p.send.mockResolvedValue({ data: { id: 'msg-1' }, error: null });
    await p.sendCode('delivered@resend.dev', '482913', 'challenge-123');
    expect(p.send).toHaveBeenCalledTimes(1);
    const [payload, options] = p.send.mock.calls[0];
    expect(payload).toMatchObject({
      from: 'Nepali Bansawali <otp@example.org>',
      to: ['delivered@resend.dev'],
      subject: 'नेपाली वंशावली — Verification code',
    });
    expect(payload.text).toContain('482913');
    expect(payload.text).toContain('Expires in five minutes');
    expect(payload.html).toBeUndefined();
    expect(options).toEqual({ idempotencyKey: 'email-otp/challenge-123' });
    expect(options.idempotencyKey).not.toContain('482913');
    expect(options.idempotencyKey).not.toContain('@');
    expect(JSON.stringify(payload.tags)).not.toMatch(/482913|resend\.dev/);
  });

  it('maps an SDK error result to a neutral 503 and logs nothing', async () => {
    const p = new TestResendProvider();
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    p.send.mockResolvedValue({ data: null, error: { name: 'validation_error', message: 'bounced@resend.dev rejected' } });
    await expect(p.sendCode('bounced@resend.dev', '111111', 'c-2')).rejects.toThrow(ServiceUnavailableException);
    await expect(p.sendCode('bounced@resend.dev', '111111', 'c-2')).rejects.toThrow('Email delivery is unavailable');
    expect(log).not.toHaveBeenCalled();
  });

  it('maps a network failure to the same neutral 503', async () => {
    const p = new TestResendProvider();
    p.send.mockRejectedValue(new Error('ECONNRESET'));
    await expect(p.sendCode('delivered@resend.dev', '222222', 'c-3')).rejects.toThrow('Email delivery is unavailable');
  });

  it('times out a hung request instead of waiting forever', async () => {
    jest.useFakeTimers();
    try {
      const p = new TestResendProvider();
      p.send.mockReturnValue(new Promise(() => undefined));
      const pending = p.sendCode('delivered@resend.dev', '333333', 'c-4');
      const assertion = expect(pending).rejects.toThrow('Email delivery is unavailable');
      await jest.advanceTimersByTimeAsync(10001);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it('is unavailable without RESEND_API_KEY or EMAIL_SENDER and never calls the SDK', async () => {
    const p = new TestResendProvider();
    delete process.env.RESEND_API_KEY;
    await expect(p.sendCode('delivered@resend.dev', '444444', 'c-5')).rejects.toThrow('Email delivery is unavailable');
    process.env.RESEND_API_KEY = 're_test_fictional_key';
    delete process.env.EMAIL_SENDER;
    await expect(p.sendCode('delivered@resend.dev', '444444', 'c-5')).rejects.toThrow('Email delivery is unavailable');
    expect(p.send).not.toHaveBeenCalled();
    expect(p.keys).toEqual([]);
  });

  it('reuses the client and recreates it only when the key rotates', async () => {
    const p = new TestResendProvider();
    p.send.mockResolvedValue({ data: { id: 'x' }, error: null });
    await p.sendCode('delivered@resend.dev', '555555', 'c-6');
    await p.sendCode('delivered@resend.dev', '555556', 'c-7');
    process.env.RESEND_API_KEY = 're_test_rotated_key';
    await p.sendCode('delivered@resend.dev', '555557', 'c-8');
    expect(p.keys).toEqual(['re_test_fictional_key', 're_test_rotated_key']);
  });
});

describe('selectEmailProvider (E5-1)', () => {
  it('selects Resend only when EMAIL_PROVIDER=resend; Brevo stays the default', () => {
    expect(selectEmailProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'resend' })).toBe(ResendEmailProvider);
    expect(selectEmailProvider({ NODE_ENV: 'production' })).toBe(BrevoEmailProvider);
    expect(selectEmailProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'brevo' })).toBe(BrevoEmailProvider);
  });
  it('never selects the capture provider outside development/test', () => {
    expect(selectEmailProvider({ NODE_ENV: 'production', EMAIL_PROVIDER: 'capture' })).toBe(BrevoEmailProvider);
    expect(selectEmailProvider({ NODE_ENV: 'test', EMAIL_PROVIDER: 'capture' })).toBe(CaptureEmailProvider);
  });
});
