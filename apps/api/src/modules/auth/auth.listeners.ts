import { eventBus } from '@/core/events';
import { emailProvider } from '@/providers/email/email.provider';
import { UserModel } from '@/modules/users/user.model';
import { SessionModel } from './session.model';

/**
 * Event subscribers owned by the auth module. Registered once at bootstrap (server.ts),
 * so tests and scripts that import the app don't send real emails.
 */
export function registerAuthListeners(): void {
  // Security alert for sign-ins from a device we haven't seen. Skipped for a user's very first
  // session, which is just the account being created.
  eventBus.on('session.new_device', async ({ userId, deviceLabel, ip }) => {
    const sessionCount = await SessionModel.countDocuments({ userId });
    if (sessionCount <= 1) return;
    const user = await UserModel.findById(userId).select('email fullName').lean();
    if (user) await emailProvider.sendNewDeviceAlert(user.email, user.fullName, deviceLabel, ip);
  });
}
