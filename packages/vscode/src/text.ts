import type { AnalyzerKind, Severity } from '@interlock/shared';

/**
 * Words the sidebar shows. Everything a Finding carries was written by whoever
 * wrote the branches, so it reaches the editor through {@link oneLine} or a
 * code block, never as markup.
 */

/**
 * Characters that change how text displays rather than what it says: C0 and
 * C1 controls, zero-width characters, and bidi overrides and isolates, which
 * can make an excerpt read differently from what it is.
 */
function invisible(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/**
 * One line of at most `max` characters, for a label or a description.
 *
 * Every invisible character becomes a space and runs of whitespace one space,
 * so a title or an excerpt cannot spread over lines or hide what it says.
 */
export function oneLine(text: string, max = 120): string {
  let flat = '';
  for (const char of text) flat += invisible(char.codePointAt(0)!) ? ' ' : char;
  flat = flat.replace(/\s+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Text for a code block: lines kept, invisible characters shown as escapes. */
export function codeText(text: string, max = 4_000): string {
  let shown = '';
  for (const char of text.length > max ? `${text.slice(0, max)}\n…` : text) {
    const code = char.codePointAt(0)!;
    shown +=
      char === '\n' || char === '\t' || !invisible(code)
        ? char
        : `\\u{${code.toString(16).padStart(4, '0')}}`;
  }
  return shown;
}

/** What kind of conflict it is, for someone who has never read the docs. */
export const KIND_LABELS: Readonly<Record<AnalyzerKind, string>> = {
  textual: 'Both branches edited the same code',
  typecheck: 'Merged, the code no longer type-checks',
  build: 'Merged, the project no longer builds',
  test: 'Merged, a test fails',
  'ast-semantic': 'The changes contradict each other',
};

/** Short form, for a description beside a title. */
export const KIND_SHORT: Readonly<Record<AnalyzerKind, string>> = {
  textual: 'edit conflict',
  typecheck: 'type error',
  build: 'build failure',
  test: 'test failure',
  'ast-semantic': 'semantic conflict',
};

/** A severity's colour, as a theme colour id, so it follows the user's theme. */
export const SEVERITY_COLORS: Readonly<Record<Severity, string>> = {
  high: 'charts.red',
  medium: 'charts.orange',
  low: 'charts.yellow',
  info: 'charts.blue',
};

export const SEVERITY_ICONS: Readonly<Record<Severity, string>> = {
  high: 'error',
  medium: 'warning',
  low: 'warning',
  info: 'info',
};

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

/** `14:05:09`, in the editor's local time: when, today, something happened. */
export function clock(at: Date): string {
  return at.toTimeString().slice(0, 8);
}
