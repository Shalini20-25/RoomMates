import { Resend } from 'resend';
import { env } from '@/config/env';
import { ApiError } from '@/utils/ApiError';
import { linkProviderTemplate, newDeviceTemplate, resetPasswordTemplate, verifyEmailTemplate } from './templates';

const resend = new Resend(env.RESEND_API_KEY);

async function send(to: string, tpl: { subject: string; html: string }): Promise<void> {
  const { error } = await resend.emails.send({ from: env.EMAIL_FROM, to, subject: tpl.subject, html: tpl.html });
  if (error) {
    console.error('[resend]', error);
    throw new ApiError(502, 'EMAIL_SEND_FAILED', 'Could not send email. Please try again.');
  }
}

export const emailProvider = {
  sendVerificationOtp: (to: string, name: string, code: string, ttlMinutes: number) =>
    send(to, verifyEmailTemplate(name, code, ttlMinutes)),
  sendPasswordResetOtp: (to: string, name: string, code: string, ttlMinutes: number) =>
    send(to, resetPasswordTemplate(name, code, ttlMinutes)),
  sendOAuthLinkOtp: (to: string, name: string, providerLabel: string, code: string, ttlMinutes: number) =>
    send(to, linkProviderTemplate(name, providerLabel, code, ttlMinutes)),
  sendNewDeviceAlert: (to: string, name: string, device: string, ip: string) =>
    send(to, newDeviceTemplate(name, device, ip, new Date().toUTCString())),
};
