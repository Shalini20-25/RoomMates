export const DAY_MS = 86_400_000;

/** Strict `YYYY-MM-DD` -> UTC midnight Date. Returns null for malformed or impossible dates (e.g. 2026-02-30). */
export function parseDateOnly(input: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? date : null;
}

export const formatDateOnly = (d: Date): string => d.toISOString().slice(0, 10);

export const startOfUtcDay = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Whole years between `dob` and `now`, using UTC calendar dates (no off-by-one around birthdays). */
export function calculateAge(dob: Date, now: Date = new Date()): number {
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const beforeBirthday =
    now.getUTCMonth() < dob.getUTCMonth() || (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() < dob.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}

/**
 * Characters that never belong in a name or bio: C0/C1 controls, zero-width space, BOM, and the Unicode
 * bidirectional overrides/isolates that are used to spoof how text is displayed ("Trojan Source" style).
 * ZWJ/ZWNJ (200C/200D) are kept on purpose: Indic and Persian scripts and emoji need them.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

export function cleanText(input: string, opts: { multiline?: boolean } = {}): string {
  const base = input.normalize('NFC').replace(INVISIBLE, '');
  const collapsed = opts.multiline
    ? base.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n')
    : base.replace(/\s+/g, ' ');
  return collapsed.trim();
}

/** Looks like an HTML tag or comment. Plain "3 < 4" is fine; "<script>", "< img" and "<!--" are not. */
export const looksLikeHtml = (s: string): boolean => /<\s*\/?\s*[a-z!?]/i.test(s);
