import { randomUUID } from 'node:crypto';
import { UAParser } from 'ua-parser-js';
import type { DeviceType } from './session.model';

export interface RequestContext {
  ip: string;
  userAgent: string;
  deviceId: string;
}

export interface ParsedDevice {
  label: string;
  browser?: string;
  os?: string;
  type: DeviceType;
}

export function parseDevice(userAgent: string): ParsedDevice {
  const r = new UAParser(userAgent).getResult();
  const browser = r.browser.name ? `${r.browser.name}${r.browser.major ? ' ' + r.browser.major : ''}` : undefined;
  const os = r.os.name ? `${r.os.name}${r.os.version ? ' ' + r.os.version : ''}` : undefined;
  const t = r.device.type;
  const type: DeviceType = t === 'mobile' ? 'mobile' : t === 'tablet' ? 'tablet' : browser || os ? 'desktop' : 'other';
  const label = [browser, os && `on ${os}`].filter(Boolean).join(' ') || 'Unknown device';
  return { label, browser, os, type };
}

const DEVICE_ID_RE = /^[a-zA-Z0-9-]{16,64}$/;

/** Accept a client-provided device id only if well-formed; otherwise mint one. */
export function resolveDeviceId(candidate?: string): { deviceId: string; isNew: boolean } {
  if (candidate && DEVICE_ID_RE.test(candidate)) return { deviceId: candidate, isNew: false };
  return { deviceId: randomUUID(), isNew: true };
}
