import { describe, expect, it } from 'vitest';
import { clock, codeText, oneLine, plural } from './text.js';

/** A Finding's text is a branch's; these are what stop it reading as anything else. */
describe('oneLine', () => {
  it('flattens lines and runs of space into one line', () => {
    expect(oneLine('  a\n\n b\t c  ')).toBe('a b c');
  });

  it('blanks controls, zero-width characters and bidi overrides', () => {
    expect(oneLine('a\u001b[31mb\u0085c​d‮e⁦f﻿g')).toBe('a [31mb c d e f g');
  });

  it('cuts at the limit with an ellipsis, and leaves shorter text alone', () => {
    expect(oneLine('abcdef', 4)).toBe('abc…');
    expect(oneLine('abcd', 4)).toBe('abcd');
  });
});

describe('codeText', () => {
  it('keeps lines and tabs, and shows anything invisible as an escape', () => {
    expect(codeText('a\n\tb‮c\u0000')).toBe('a\n\tb\\u{202e}c\\u{0000}');
  });

  it('cuts a long output and says so', () => {
    expect(codeText('abcdef', 3)).toBe('abc\n…');
  });
});

describe('plural and clock', () => {
  it('counts in words', () => {
    expect(plural(1, 'branch', 'branches')).toBe('1 branch');
    expect(plural(2, 'branch', 'branches')).toBe('2 branches');
    expect(plural(0, 'file')).toBe('0 files');
  });

  it('tells the time of day', () => {
    expect(clock(new Date(2026, 11, 15, 9, 5, 7))).toBe('09:05:07');
  });
});
