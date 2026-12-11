export const AuditAction = {
  // Registration & verification
  USER_REGISTERED: 'user.registered',
  EMAIL_VERIFIED: 'auth.email_verified',
  PHONE_VERIFIED: 'auth.phone_verified',

  // Sessions & credentials
  LOGIN: 'auth.login',
  LOGIN_FAILED: 'auth.login_failed',
  LOGOUT: 'auth.logout',
  LOGOUT_ALL: 'auth.logout_all',
  REFRESH_REUSE_DETECTED: 'auth.refresh_reuse_detected',
  PASSWORD_RESET_REQUESTED: 'auth.password_reset_requested',
  PASSWORD_RESET: 'auth.password_reset',
  PASSWORD_CHANGED: 'auth.password_changed',

  // Account lifecycle
  ACCOUNT_DELETED: 'account.deleted',
  ACCOUNT_RESTORED: 'account.restored',
  ACCOUNT_SUSPENDED: 'account.suspended',
  ACCOUNT_UNSUSPENDED: 'account.unsuspended',

  // OAuth
  OAUTH_SIGNUP: 'oauth.signup',
  OAUTH_LOGIN: 'oauth.login',
  OAUTH_LINK: 'oauth.link',
  OAUTH_LINK_REQUESTED: 'oauth.link_requested',
  OAUTH_UNLINK: 'oauth.unlink',
  OAUTH_REJECTED: 'oauth.rejected',
  OAUTH_UNVERIFIED_ACCOUNT_SUPERSEDED: 'oauth.unverified_account_superseded',

  // Occupation verification
  OCCUPATION_DECLARED: 'occupation.declared',
  OCCUPATION_DOWNGRADED: 'occupation.downgraded',
  OCCUPATION_ORG_EMAIL_VERIFIED: 'occupation.org_email_verified',
  OCCUPATION_DOCUMENT_SUBMITTED: 'occupation.document_submitted',
  OCCUPATION_REQUEST_CANCELLED: 'occupation.request_cancelled',

  // Profile
  PROFILE_CREATED: 'profile.created',
  PROFILE_UPDATED: 'profile.updated',
  PROFILE_COMPLETED: 'profile.completed',
  PROFILE_DELETED: 'profile.deleted',

  // Admin actions
  ADMIN_FORCE_LOGOUT: 'admin.force_logout',
  ADMIN_USER_RESTORE: 'admin.user_restore',
  ADMIN_OCCUPATION_APPROVE: 'admin.occupation_approve',
  ADMIN_OCCUPATION_REJECT: 'admin.occupation_reject',
  ADMIN_PROMOTE: 'admin.promote',
} as const;

export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];
export type ActorType = 'user' | 'admin' | 'system' | 'anonymous';
export type AuditOutcome = 'success' | 'failure';
