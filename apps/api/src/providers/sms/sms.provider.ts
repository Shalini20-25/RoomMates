import axios from 'axios';
import { env } from '@/config/env';
import { ApiError } from '@/utils/ApiError';

/**
 * MSG91 Flow API. In India the template must be DLT-registered and contain an ##otp## variable.
 * We generate and store the OTP ourselves (Redis); MSG91 is used only for delivery.
 */
export const smsProvider = {
  async sendOtp(phoneE164: string, code: string): Promise<void> {
    try {
      await axios.post(
        'https://control.msg91.com/api/v5/flow/',
        {
          template_id: env.MSG91_OTP_TEMPLATE_ID,
          short_url: '0',
          recipients: [{ mobiles: phoneE164.replace(/^\+/, ''), otp: code }],
        },
        { headers: { authkey: env.MSG91_AUTH_KEY, 'content-type': 'application/json' }, timeout: 8000 },
      );
    } catch (err) {
      console.error('[msg91]', axios.isAxiosError(err) ? (err.response?.data ?? err.message) : err);
      throw new ApiError(502, 'SMS_SEND_FAILED', 'Could not send SMS. Please try again.');
    }
  },
};
