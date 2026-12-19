// Numbers and times as people read them. Pure functions: the locale and time zone are parameters (the
// person's own by default), so the tests can pin them.

export interface FormatOptions {
	/** BCP 47 locale. Defaults to the browser's. */
	locale?: string;
	/** IANA time zone. Defaults to the browser's. */
	timeZone?: string;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

// Building an Intl formatter costs far more than using one: a list of a thousand files is formatted on
// every frame, and making a NumberFormat per call once took more than half the main thread. Formatters
// are immutable, so each (locale, options) pair is made once and kept. The key set is tiny: a page uses
// one locale (tests pin a few), and these functions pass a handful of fixed option sets.
const formatters = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat>();

function numberFormat(locale: string | undefined, digits: 0 | 1): Intl.NumberFormat {
	const key = `n|${locale ?? ''}|${digits}`;
	let format = formatters.get(key) as Intl.NumberFormat | undefined;
	if (!format) {
		format = new Intl.NumberFormat(locale, { maximumFractionDigits: digits });
		formatters.set(key, format);
	}
	return format;
}

function dateFormat(
	name: string,
	locale: string | undefined,
	timeZone: string | undefined,
	options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
	const key = `d|${name}|${locale ?? ''}|${timeZone ?? ''}`;
	let format = formatters.get(key) as Intl.DateTimeFormat | undefined;
	if (!format) {
		format = new Intl.DateTimeFormat(locale, { ...options, timeZone });
		formatters.set(key, format);
	}
	return format;
}

/** One decimal below 10 ("1.2 GB"), whole numbers from 10 ("42 MB"), like the operating systems show. */
function amount(value: number, locale?: string): string {
	return numberFormat(locale, value < 9.95 ? 1 : 0).format(value);
}

/** Bytes in decimal units, as the operating system shows file sizes: "980 KB", "1.2 GB". */
export function formatBytes(bytes: number, options: FormatOptions = {}): string {
	const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
	if (safe < 1000) return `${amount(Math.round(safe), options.locale)} B`;
	let unit = 0;
	let value = safe;
	// 999,999 bytes would round to "1000 KB"; it reads better as "1 MB".
	while (unit < UNITS.length - 1 && (value >= 1000 || (value >= 999.5 && unit > 0))) {
		value /= 1000;
		unit += 1;
	}
	return `${amount(value, options.locale)} ${UNITS[unit]}`;
}

/** "42 MB/s". */
export function formatSpeed(bytesPerSecond: number, options: FormatOptions = {}): string {
	return `${formatBytes(bytesPerSecond, options)}/s`;
}

/** "less than a minute", "about 3 minutes", "about 2 hours". Empty when there's no estimate. */
export function formatTimeLeft(seconds: number | null): string {
	if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
	if (seconds < 50) return 'less than a minute';
	const minutes = Math.round(seconds / 60);
	if (minutes <= 1) return 'about a minute';
	if (minutes < 55) return `about ${minutes} minutes`;
	const hours = Math.round(seconds / 3600);
	if (hours <= 1) return 'about an hour';
	if (hours < 48) return `about ${hours} hours`;
	return `about ${Math.round(hours / 24)} days`;
}

/** "1 file", "3 files". */
export function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** Whole percent, never 100 before every byte is there. */
export function percent(done: number, total: number): number {
	if (!(total > 0)) return 0;
	if (done >= total) return 100;
	return Math.max(0, Math.min(99, Math.floor((done / total) * 100)));
}

/** "14:05" or "2:05 PM", as the locale writes the time. */
export function formatClock(time: number, options: FormatOptions = {}): string {
	// 24-hour locales write "01:00", 12-hour ones "1:00 AM".
	const { hourCycle } = dateFormat('hour', options.locale, undefined, {
		hour: 'numeric'
	}).resolvedOptions();
	const twentyFour = hourCycle === 'h23' || hourCycle === 'h24';
	return dateFormat(twentyFour ? 'clock24' : 'clock12', options.locale, options.timeZone, {
		hour: twentyFour ? '2-digit' : 'numeric',
		minute: '2-digit'
	}).format(time);
}

/** The calendar day of `time` in the time zone, as a whole number, so two days can be subtracted. */
function dayNumber(time: number, timeZone?: string): number {
	const parts = dateFormat('day', 'en-US', timeZone, {
		year: 'numeric',
		month: 'numeric',
		day: 'numeric'
	}).formatToParts(time);
	const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
	return Date.UTC(part('year'), part('month') - 1, part('day')) / 86_400_000;
}

/** "14:05", "14:05 tomorrow" or "14:05 on Monday 21 December", relative to `now`. */
function clockWithDay(time: number, now: number, options: FormatOptions): string {
	const clock = formatClock(time, options);
	const days = dayNumber(time, options.timeZone) - dayNumber(now, options.timeZone);
	if (days <= 0) return clock;
	if (days === 1) return `${clock} tomorrow`;
	const date = dateFormat('date', options.locale, options.timeZone, {
		weekday: 'long',
		day: 'numeric',
		month: 'long'
	}).format(time);
	return `${clock} on ${date}`;
}

/** "Link works until 14:05 tomorrow". */
export function formatExpiry(
	expiresAt: number,
	now: number = Date.now(),
	options: FormatOptions = {}
): string {
	if (expiresAt <= now) return 'This link has expired';
	return `Link works until ${clockWithDay(expiresAt, now, options)}`;
}

/** The next 00:00 UTC after `now`, when the free daily capacity resets. */
export function nextUtcMidnight(now: number = Date.now()): number {
	const date = new Date(now);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

/** "Try again after 01:00", in the person's local time. */
export function formatRetryAfter(
	resetsAt: number,
	now: number = Date.now(),
	options: FormatOptions = {}
): string {
	if (resetsAt <= now) return 'Try again now';
	return `Try again after ${clockWithDay(resetsAt, now, options)}`;
}
