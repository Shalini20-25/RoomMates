import { EventEmitter } from 'node:events';

/**
 * Typed in-process domain event bus.
 * Auth publishes events; future modules (matching, chat, listings, notifications)
 * subscribe without auth knowing about them. Swap the transport for BullMQ /
 * Redis Streams / Kafka later without touching publishers.
 */
export interface DomainEvents {
  'user.registered': { userId: string };
  'user.email_verified': { userId: string };
  'user.phone_verified': { userId: string };
  'user.occupation_verified': { userId: string; level: number };
  'user.deleted': { userId: string };
  'user.restored': { userId: string };
  'session.new_device': { userId: string; sessionId: string; deviceLabel: string; ip: string };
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
