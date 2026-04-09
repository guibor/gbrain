import { describe, expect, test } from 'bun:test';
import {
  getFilenameNormalizationProposal,
  inferSlugFromFilePath,
  isValidSlug,
  normalizeRelativeMarkdownPath,
  pathToSlug,
} from '../src/core/slug-utils.ts';

describe('slug-utils', () => {
  test('pathToSlug strips extension and normalizes separators', () => {
    expect(pathToSlug('people\\Pedro-Franceschi.md')).toBe('people/Pedro-Franceschi');
  });

  test('inferSlugFromFilePath lowercases the repo-relative path', () => {
    expect(inferSlugFromFilePath('Clippings/gstackARCHITECTURE.md at main.md')).toBe('clippings/gstackarchitecture.md at main');
  });

  test('normalizes markdown paths to canonical slug-safe filenames', () => {
    expect(normalizeRelativeMarkdownPath('Clippings/gstackARCHITECTURE.md at main.md'))
      .toBe('clippings/gstackarchitecture-md-at-main.md');
  });

  test('proposes normalization when filename is not canonical', () => {
    const proposal = getFilenameNormalizationProposal('Clippings/gstackARCHITECTURE.md at main.md');
    expect(proposal).toEqual({
      fromPath: 'Clippings/gstackARCHITECTURE.md at main.md',
      toPath: 'clippings/gstackarchitecture-md-at-main.md',
      currentSlug: 'clippings/gstackarchitecture.md at main',
      normalizedSlug: 'clippings/gstackarchitecture-md-at-main',
    });
  });

  test('does not propose normalization for canonical paths', () => {
    expect(getFilenameNormalizationProposal('clippings/gstackarchitecture-md-at-main.md')).toBeNull();
  });

  test('validates canonical slugs', () => {
    expect(isValidSlug('clippings/gstackarchitecture-md-at-main')).toBe(true);
    expect(isValidSlug('clippings/gstackarchitecture.md at main')).toBe(false);
  });
});
