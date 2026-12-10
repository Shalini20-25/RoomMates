function escapeHtml(s: string): string {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return s.replace(/[&<>"']/g, (c) => map[c] ?? c);
}

const shell = (title: string, body: string) => `<!doctype html>
<html><body style="margin:0;background:#f6f7f9;font-family:Inter,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px;">
    <table width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;padding:32px;">
      <tr><td style="font-size:20px;font-weight:700;color:#111827;">RoomMates</td></tr>
      <tr><td style="padding-top:16px;font-size:16px;color:#111827;font-weight:600;">${title}</td></tr>
      <tr><td style="padding-top:8px;font-size:14px;color:#4b5563;line-height:22px;">${body}</td></tr>
    </table>
  </td></tr></table>
</body></html>`;

const codeBlock = (code: string) =>
  `<div style="margin:20px 0;padding:16px;text-align:center;font-size:32px;letter-spacing:10px;font-weight:700;background:#f3f4f6;border-radius:12px;color:#111827;">${code}</div>`;

export const verifyEmailTemplate = (name: string, code: string, ttlMinutes: number) => ({
  subject: `${code} is your RoomMates verification code`,
  html: shell(
    'Verify your email',
    `Hi ${escapeHtml(name)}, use this code to verify your email.${codeBlock(code)}It expires in ${ttlMinutes} minutes. If you didn't sign up, ignore this email.`,
  ),
});

export const resetPasswordTemplate = (name: string, code: string, ttlMinutes: number) => ({
  subject: `${code} is your RoomMates password reset code`,
  html: shell(
    'Reset your password',
    `Hi ${escapeHtml(name)}, use this code to reset your password.${codeBlock(code)}It expires in ${ttlMinutes} minutes. If you didn't request this, secure your account.`,
  ),
});

export const linkProviderTemplate = (name: string, providerLabel: string, code: string, ttlMinutes: number) => ({
  subject: `${code} is your RoomMates code to link ${providerLabel}`,
  html: shell(
    `Link your ${escapeHtml(providerLabel)} account`,
    `Hi ${escapeHtml(name)}, someone signed in with ${escapeHtml(providerLabel)} using your email address. To connect it to your RoomMates account, enter this code.${codeBlock(code)}It expires in ${ttlMinutes} minutes. If this wasn't you, ignore this email: nothing was linked and your account is safe.`,
  ),
});

export const newDeviceTemplate = (name: string, device: string, ip: string, when: string) => ({
  subject: 'New sign-in to your RoomMates account',
  html: shell(
    'New device sign-in',
    `Hi ${escapeHtml(name)}, we noticed a sign-in from a new device.<br/><br/><b>Device:</b> ${escapeHtml(device)}<br/><b>IP:</b> ${escapeHtml(ip)}<br/><b>Time:</b> ${escapeHtml(when)}<br/><br/>If this wasn't you, change your password and log out of all devices from Settings → Sessions.`,
  ),
});
