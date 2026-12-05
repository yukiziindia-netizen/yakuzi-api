import { csvCell, istDate, istMonth, money, parseIstRange, toCsv } from './csv.util';

describe('csv.util', () => {
  it('quotes commas, quotes and newlines', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
  });

  it('neutralises spreadsheet formulas in text but leaves real numbers alone', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('+91 98765')).toBe("'+91 98765");
    expect(csvCell('@sum')).toBe("'@sum");
    expect(csvCell(-12.5)).toBe('-12.5');
  });

  it('renders empty and boolean cells', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(true)).toBe('Yes');
    expect(csvCell(NaN)).toBe('');
  });

  it('starts with a BOM and uses CRLF', () => {
    const out = toCsv(['A', 'B'], [[1, 'x']]);
    expect(out.startsWith('﻿')).toBe(true);
    expect(out).toBe('﻿A,B\r\n1,x\r\n');
  });

  it('rounds to paise without float noise', () => {
    expect(money(0.1 + 0.2)).toBe(0.3);
    expect(money(1.005)).toBe(1.01);
  });

  describe('parseIstRange', () => {
    it('starts at 00:00 IST and ends at 23:59:59.999 IST', () => {
      const r = parseIstRange('2026-04-01', '2026-04-30')!;
      expect(r.gte.toISOString()).toBe('2026-03-31T18:30:00.000Z');
      expect(r.lte.toISOString()).toBe('2026-04-30T18:29:59.999Z');
    });
    it('rejects missing, malformed or reversed ranges', () => {
      expect(parseIstRange(undefined, '2026-04-30')).toBeNull();
      expect(parseIstRange('01-04-2026', '2026-04-30')).toBeNull();
      expect(parseIstRange('2026-05-01', '2026-04-30')).toBeNull();
    });
  });

  it('formats dates and months in IST', () => {
    // 20:00 UTC on 31 Mar is already 1 April in India.
    const d = new Date('2026-03-31T20:00:00.000Z');
    expect(istDate(d)).toBe('01/04/2026');
    expect(istMonth(d)).toBe('2026-04');
    expect(istDate(null)).toBe('');
  });
});
