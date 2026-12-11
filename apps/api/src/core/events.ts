import { EventEmitter } from 'node:events';

/** Request context attached to events so subscribers (audit, analytics, alerts) know where they came from. */
export interface EventMeta {
  ip?: string;
  userAgent?: string;
  deviceId?: string;
}

type WithMeta<T> = T & EventMeta;

/**
 * Typed in-process domain event bus.
 * Auth publishes events; other modules (audit, matching, chat, listings, notifications)
 * subscribe without auth knowing about them. Swap the transport for BullMQ /
 * Redis Streams / Kafka later without touching publishers.
 */
export interface DomainEvents {
  'user.registered': WithMeta<{ userId: string }>;
  'user.email_verified': WithMeta<{ userId: string }>;
  'user.phone_verified': WithMeta<{ userId: string }>;
  'user.occupation_verified': WithMeta<{ userId: string; level: number }>;
  'user.deleted': WithMeta<{ userId: string }>;
  'user.restored': WithMeta<{ userId: string }>;
  'session.new_device': { userId: string; sessionId: string; deviceLabel: string; ip: string };

  'profile.created': WithMeta<{ userId: string; profileId: string }>;
  'profile.updated': WithMeta<{ userId: string; profileId: string; changedFields: string[] }>;
  'profile.completed': WithMeta<{ userId: string; profileId: string; score: number }>;
  'profile.deleted': WithMeta<{ userId: string; profileId: string }>;

  'auth.login': WithMeta<{ userId: string; sessionId: string; method: string }>;
  /** `identifierDigest` is a SHA-256 of what was typed, so logs never hold other people's emails. */
  'auth.login_failed': WithMeta<{ userId?: string; identifierDigest: string; reason: string }>;
  'auth.logout': WithMeta<{ userId: string; sessionId: string }>;
  'auth.logout_all': WithMeta<{ userId: string; sessionId: string; keepCurrent: boolean }>;
  'auth.password_reset_requested': WithMeta<{ userId: string }>;
  'auth.password_reset': WithMeta<{ userId: string }>;
  'auth.password_changed': WithMeta<{ userId: string; sessionId: string }>;
  'auth.refresh_reuse_detected': WithMeta<{ userId: string; sessionId: string }>;
}

class TypedEventBus {
  private emitter = new EventEmitter();

  emit<K extends keyof DomainEvents>(event: K, payload: DomainEvents[K]): void {
    this.emitter.emit(event, payload);
  }

  on<K extends keyof DomainEvents>(
    event: K,
    handler: (payload: DomainEvents[K]) => void | Promise<void>,
  ): void {
    this.emitter.on(event, (p: DomainEvents[K]) => {
      Promise.resolve(handler(p)).catch((e) => console.error(`[event:${event}]`, e));
    });
  }
}

export const eventBus = new TypedEventBus();
