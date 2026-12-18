import { describe, it, expect } from 'vitest';
import { SUPPORTED_LOCALES } from '../../i18n';
import { LANGUAGE_FLAGS } from './language-selector';

describe('LanguageSelector', () => {
  // The selected-language indicator shows the flag, so a language without
  // one would render nothing once selected.
  it('has a flag for every supported language', () => {
    for (const { code } of SUPPORTED_LOCALES) {
      expect(LANGUAGE_FLAGS[code], code).toBeTruthy();
    }
  });
});
