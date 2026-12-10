export const OTP = {
  LENGTH: 6,
  TTL_SECONDS: 10 * 60,
  MAX_ATTEMPTS: 5,
  RESEND_COOLDOWN_SECONDS: 60,
  MAX_SENDS_PER_HOUR: 5,
} as const;

export const SESSION = {
  MAX_ACTIVE_PER_USER: 10,
  REVOKED_FLAG_PREFIX: 'sess:revoked:',
} as const;

export const REFRESH_COOKIE = 'rm_refresh';
export const DEVICE_COOKIE = 'rm_device';
export const OAUTH_STATE_COOKIE = 'rm_oauth_state';
export const SOFT_DELETE_RETENTION_DAYS = 30;

export const LOGIN = {
  MAX_FAILED_ATTEMPTS: 5,
  LOCK_SECONDS: 15 * 60,
  FAIL_KEY_PREFIX: 'login:fail:',
} as const;

export const PHONE_PENDING_KEY_PREFIX = 'phone:pending:';

export const RESERVED_USERNAMES = [
  'admin', 'administrator', 'root', 'support', 'help', 'roommates', 'roommate',
  'moderator', 'mod', 'system', 'api', 'null', 'undefined', 'official', 'staff',
] as const;
