/**
 * CSV for accountants: opens correctly in Excel, Google Sheets and Tally imports.
 *
 *  - UTF-8 BOM so Excel does not mangle ₹ or non-English seller names.
 *  - CRLF line endings, the RFC 4180 default and what Excel expects.
 *  - A text cell starting with = + - @ (or tab / CR) gets a leading apostrophe.
 *    A seller or buyer name is typed by a stranger, and `=HYPERLINK(...)` in a
 *    name would otherwise execute when the finance team opens the file (CSV
 *    injection). Real numbers are exempt, so negative amounts stay numeric.
 */
export type CsvCell = string | number | boolean | null | undefined;

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let text = typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function toCsv(header: string[], rows: CsvCell[][]): string {
  const lines = [header, ...rows].map((r) => r.map(csvCell).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

/** Round to paise; keeps sums of already-rounded values free of float noise. */
export const money = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

const IST_OFFSET = '+05:30';

/**
 * A report date range, read as Indian calendar days. The books are kept in IST,
 * so "1 Apr to 30 Apr" must start at 00:00 IST and end at 23:59:59.999 IST —
 * parsing the dates as UTC would push the first five and a half hours of each
 * month into the previous one.
 */
export function parseIstRange(from?: string, to?: string): { gte: Date; lte: Date } | null {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!from || !to || !day.test(from) || !day.test(to)) return null;
  const gte = new Date(`${from}T00:00:00.000${IST_OFFSET}`);
  const lte = new Date(`${to}T23:59:59.999${IST_OFFSET}`);
  if (isNaN(gte.getTime()) || isNaN(lte.getTime()) || gte > lte) return null;
  return { gte, lte };
}

/** dd/mm/yyyy in IST — the format Indian returns and Tally use. */
export function istDate(d: Date | null | undefined): string {
  if (!d) return '';
  const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${ist.getUTCFullYear()}`;
}

/** yyyy-mm in IST, for month grouping. */
export function istMonth(d: Date): string {
  const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
}
