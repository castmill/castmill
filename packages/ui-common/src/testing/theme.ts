/**
 * Test helper: colour literals in compiled CSS, outside `var(...)`. Light and
 * dark mode only work when surfaces, text and borders use `--cm-*` tokens, so
 * a component's styles should have none (or only an allowed set, e.g. preview
 * content).
 */
const LITERAL =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\((?!\s*var\()[^)]*\)|(?<![-\w])(?:white|black)(?![-\w])/gi;

export const colorLiterals = (css: string): string[] =>
  // Custom property declarations (`--x: #fff`) are tokens, not uses.
  (css.replace(/--[\w-]+\s*:[^;]*;/g, '').match(LITERAL) || []).map((literal) =>
    literal.toLowerCase()
  );

/** Sets `data-theme` on `<html>`, as the dashboard's theme toggle does. */
export const setTheme = (theme: 'light' | 'dark') => {
  document.documentElement.setAttribute('data-theme', theme);
};

export const THEMES = ['light', 'dark'] as const;
