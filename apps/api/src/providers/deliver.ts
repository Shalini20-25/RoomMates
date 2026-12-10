import { env } from '@/config/env';

/** In local dev (OTP_DEV_LOG=true) codes are printed by otp.service and nothing is sent. Never honoured in production. */
export async function deliver(send: () => Promise<void>): Promise<void> {
  if (env.OTP_DEV_LOG && env.NODE_ENV !== 'production') return;
  await send();
}

/** Fire-and-forget delivery, so response time doesn't reveal whether an address is registered. */
export function deliverInBackground(send: () => Promise<void>): void {
  deliver(send).catch((err) => console.error('[deliver] background delivery failed:', (err as Error).message));
}
