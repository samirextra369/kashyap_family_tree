import { emailPilotEnabled } from '../email-pilot';
import { Injectable, Logger, ServiceUnavailableException, OnModuleInit } from '@nestjs/common';
import { ISmsProvider, SmsSendResult } from './sms-provider.interface';

@Injectable()
export class SparrowSmsProviderAdapter implements ISmsProvider, OnModuleInit {
  private readonly logger = new Logger(SparrowSmsProviderAdapter.name);

  async onModuleInit() {
    if (emailPilotEnabled()) return;
    const isProduction = process.env.NODE_ENV === 'production';
    const isExplicitSparrow = process.env.USE_SPARROW_SMS === 'true';

    if (isProduction || isExplicitSparrow) {
      const token = process.env.SPARROW_SMS_TOKEN;
      if (!token || token.trim() === '') {
        const blockerMsg =
          'FATAL CONFIGURATION: SPARROW_SMS_TOKEN is required and must be configured for SparrowSmsProviderAdapter in production mode (HG-007 Gate).';
        this.logger.error(blockerMsg);
        throw new Error(blockerMsg);
      }
    }
  }

  async sendOtp(phoneNumber: string, otp: string): Promise<SmsSendResult> {
    return this.sendMessage(phoneNumber, `Your Nepali Bansawali verification code is ${otp}. Valid for 5 minutes. Do not share.`);
  }

  async sendNotification(phoneNumber: string, message: string): Promise<SmsSendResult> {
    return this.sendMessage(phoneNumber, message);
  }

  private async sendMessage(phoneNumber: string, messageText: string): Promise<SmsSendResult> {
    if (emailPilotEnabled()) throw new ServiceUnavailableException('SMS delivery is disabled for the email pilot');
    const token = process.env.SPARROW_SMS_TOKEN;
    const identity = process.env.SPARROW_SMS_IDENTITY || 'Kashyap';

    if (!token) {
      const blockerMsg =
        'SMS Gateway Activation Blocker: SPARROW_SMS_TOKEN is not configured. Live SMS dispatch is blocked pending commercial gateway contract and credentials (HG-007 Gate).';
      this.logger.error(blockerMsg);

      if (process.env.NODE_ENV === 'production') {
        throw new ServiceUnavailableException(blockerMsg);
      }

      return {
        success: false,
        provider: 'SparrowSMS',
        error: blockerMsg,
      };
    }

    const controller = new AbortController();
    // Include response-body consumption in the same bounded delivery attempt.
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const params = new URLSearchParams({
        token,
        from: identity,
        to: phoneNumber.replace(/^\+/, ''),
        text: messageText,
      });

      // Strictly use official HTTPS endpoint per security baseline
      const response = await fetch('https://api.sparrowsms.com/v2/sms/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
        signal: controller.signal,
      });

      const data = (await response.json()) as any;

      if (response.ok && data?.response_code === 200) {
        return {
          success: true,
          messageId: data.message_id || `sparrow_${Date.now()}`,
          provider: 'SparrowSMS',
        };
      } else {
        this.logger.error('SMS_PROVIDER_REJECTED');
        return {
          success: false,
          provider: 'SparrowSMS',
          error: 'SMS_PROVIDER_REJECTED',
        };
      }
    } catch {
      this.logger.error('SMS_PROVIDER_UNAVAILABLE');
      return {
        success: false,
        provider: 'SparrowSMS',
        error: 'SMS_PROVIDER_UNAVAILABLE',
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
