import { describe, expect, test } from 'bun:test';
import {
  buildPickerOptionsForOs,
  extractFileNameFromUri,
} from '@/lib/fileBridge';

describe('Android file picker & URI filename helpers', () => {
  test('uses Android MIME types instead of bare extensions on Android SAF', () => {
    const androidOpts = buildPickerOptionsForOs('android');
    expect(androidOpts.multiple).toBe(true);
    expect(androidOpts.filters?.[0]?.extensions).toContain('application/pdf');
    expect(androidOpts.filters?.[0]?.extensions).toContain('application/epub+zip');
    expect(androidOpts.filters?.[0]?.extensions).not.toContain('pdf');

    const desktopOpts = buildPickerOptionsForOs('windows');
    expect(desktopOpts.multiple).toBe(true);
    expect(desktopOpts.filters?.[0]?.extensions).toEqual(['pdf', 'epub']);
  });

  test('extractFileNameFromUri decodes Android content:// URIs and keeps EPUB/PDF extensions', () => {
    expect(
      extractFileNameFromUri(
        'content://com.android.providers.downloads.documents/document/msf%3A1000042'
      )
    ).toBe('1000042.pdf');

    expect(
      extractFileNameFromUri(
        'content://com.android.externalstorage.documents/document/primary%3ADownload%2FLecture%2005.pdf'
      )
    ).toBe('Lecture 05.pdf');

    expect(extractFileNameFromUri('/data/user/0/app.folio.reader/cache/Book.epub')).toBe(
      'Book.epub'
    );
  });
});
