import { describe, it, expect } from 'vitest';
import {
  cleanSpokenNumbers, collapseRepeatedChars, formatChatUtterance, readoutUtterance, translationUtterance,
  formatOverlayChatUtterance, sanitizeSpokenBody,
} from '../src/lib.js';

describe('cleanSpokenNumbers: IV triples', () => {
  it.each([
    ['15/14/13', '15 14 13'],
    ['15 - 0 - 15', '15 0 15'],
    ['0/0/0', '0 0 0'],
    ['15-15-15', '15 15 15'],
    ['got 15/15/15 and 0/0/0', 'got 15 15 15 and 0 0 0'],
    ['(15/15/15)', '(15 15 15)'],
  ])('%s -> %s', (input, out) => {
    expect(cleanSpokenNumbers(input)).toBe(out);
  });

  it.each([
    '15/15-15', '12/25/26', '13/14/20', '14/3/2026', '01/02/03', '1/2/03',
    '1/15/15/15', '15/15/15/15', '115/15/15', '15/15/150', '1.5/2/3', '15/15/15.5',
    '15/15/15 - 3',
  ])('%s is left as typed', (input) => {
    expect(cleanSpokenNumbers(input)).toBe(input);
  });

  it('returns empty string for falsy input', () => {
    expect(cleanSpokenNumbers('')).toBe('');
    expect(cleanSpokenNumbers(undefined)).toBe('');
  });
});

describe('cleanSpokenNumbers: friend codes', () => {
  it.each([
    ['add me 1234 5678 9012 thanks', 'add me thanks'],
    ['add me 1234-5678-9012 thanks', 'add me thanks'],
    ['123456789012', ''],
    ['1234 5678 9012', ''],
    ['code 123456789012 ok', 'code ok'],
  ])('%s -> %s', (input, out) => {
    expect(cleanSpokenNumbers(input)).toBe(out);
  });

  it.each([
    '1234 5678 9012 3456', '1234-5678-9012-3456', '1234567890123', '12345678901', '0 1234 5678 9012345',
  ])('%s is left alone', (input) => {
    expect(cleanSpokenNumbers(input)).toBe(input);
  });
});

describe('no regex lookbehind in shipped helpers', () => {
  it.each([cleanSpokenNumbers, collapseRepeatedChars])('%o', (fn) => {
    expect(fn.toString()).not.toMatch(/\(\?<[=!]/);
  });
});

describe('collapseRepeatedChars', () => {
  it('leaves digits, collapses punctuation and letters', () => {
    expect(collapseRepeatedChars('10000')).toBe('10000');
    expect(collapseRepeatedChars('!!!!!!!')).toBe('!!!');
    expect(collapseRepeatedChars('loooool')).toBe('loool');
  });
});

describe('builders', () => {
  const msg = (text) => ({ user: 'Bob', text, emotes: [], gifs: [] });
  it('formatChatUtterance', () => {
    expect(formatChatUtterance(msg('15/15/15'))).toBe('Bob, 15 15 15');
    expect(formatChatUtterance(msg('hi 1234 5678 9012 yo'))).toBe('Bob, hi yo');
    expect(formatChatUtterance(msg('wow!!!!!!!!'))).toBe('Bob, wow!!!');
    expect(formatChatUtterance(msg('10000'))).toBe('Bob, 10000');
  });
  it('readoutUtterance', () => {
    expect(readoutUtterance(msg('15/15/15'))).toBe('Bob, 15 15 15');
    expect(readoutUtterance(msg('hi 1234 5678 9012 yo'))).toBe('Bob, hi yo');
    expect(readoutUtterance(msg('wow!!!!!!!!'))).toBe('Bob, wow!!!');
    expect(readoutUtterance(msg('1234 5678 9012'))).toBe('');
  });
  it('translationUtterance', () => {
    expect(translationUtterance(msg(''), 'it is 15/15/15')).toBe('Bob, it is 15 15 15');
    expect(translationUtterance(msg(''), 'add 1234-5678-9012 now')).toBe('Bob, add now');
  });
  it('sanitizeSpokenBody', () => {
    expect(sanitizeSpokenBody('got 15/15/15')).toBe('got 15 15 15');
    expect(sanitizeSpokenBody('add 1234 5678 9012 now')).toBe('add now');
  });
  it('formatOverlayChatUtterance', () => {
    expect(formatOverlayChatUtterance(msg('15/15/15'))).toBe('Bob says 15 15 15');
    expect(formatOverlayChatUtterance(msg('add 1234 5678 9012 now'))).toBe('Bob says add now');
    expect(formatOverlayChatUtterance(msg('see https://example.com/x now'))).toBe('Bob says see now');
    expect(formatOverlayChatUtterance(msg('a\x00b\x07c'))).toBe('Bob says abc');
    expect(formatOverlayChatUtterance(msg('plain text here'))).toBe('Bob says plain text here');
    expect(formatOverlayChatUtterance(msg('https://example.com'))).toBe('');
  });
});
