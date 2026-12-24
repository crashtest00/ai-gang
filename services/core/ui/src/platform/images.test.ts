import { vi } from 'vitest';
import { loadImage, resolveLibraryRef } from './images';

test('a relative image resolves beside the document, inside its repository', () => {
  expect(resolveLibraryRef('img/a.png', 'git/library/strategy/doc.md')).toBe('git/library/strategy/img/a.png');
  expect(resolveLibraryRef('../a%20b.png', 'git/library/strategy/doc.md')).toBe('git/library/a b.png');
  expect(resolveLibraryRef('/top.png', 'git/library/strategy/doc.md')).toBe('git/library/top.png');
  expect(resolveLibraryRef('./x.png?v=1', 'git/library/doc.md')).toBe('git/library/x.png');
});

test('a path that leaves the repository, or a document outside git, names no library file', () => {
  expect(resolveLibraryRef('../../x.png', 'git/library/strategy/doc.md')).toBeNull();
  expect(resolveLibraryRef('x.png', '0b6c6f3e-1a2b-4c3d-9e8f-001122334455')).toBeNull();
});

test('an image outside the library is never fetched', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  await expect(loadImage('https://example.com/x.png', 'git/library/doc.md')).rejects.toThrow('outside the library');
  await expect(loadImage('//cdn.example.com/x.png', 'git/library/doc.md')).rejects.toThrow('outside the library');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a library image is read through the library API and shown from a blob URL', async () => {
  const fetchMock = vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { ETag: '"x"' } }));
  vi.stubGlobal('fetch', fetchMock);
  // jsdom has no createObjectURL; the test gives it one for this read only.
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  try {
    expect(await loadImage('pics/one.png', 'git/library/strategy/doc.md')).toBe('blob:mock');
  } finally {
    delete (URL as { createObjectURL?: unknown }).createObjectURL;
  }
  expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/documents/git/library/strategy/pics/one.png');
});
