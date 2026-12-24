// Images in a document: read through Core's library API from beside the document, never from anywhere else
// (UI Core Views REQ-01: the page requests nothing outside /api/, /static/ and /accounts/, beyond the three POST paths
// of Core's assertion relay that Ontology View REQ-07 adds: /assertions, /assertions/<id>/promote and
// /assertions/<id>/reject; see platform/api.ts).
import { readDocument } from './library';

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

/** Sources the browser shows without a request. */
const DIRECT = /^(data:|blob:)/i;
/** A source with a scheme or a host: outside the library, so never fetched. */
const EXTERNAL = /^([a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * The ref of the file `src` names, relative to the document `docRef` (`git/<repo>/<path>`), with `.` and `..`
 * resolved inside the repository. Null when it cannot name a library file: the document is not in the git
 * portion, or the path leaves the repository.
 */
export function resolveLibraryRef(src: string, docRef: string): string | null {
  const m = /^git\/([^/]+)\/(.*)$/.exec(docRef);
  if (m === null) return null;
  let target = src;
  try {
    target = decodeURI(src);
  } catch {
    /* keep the text as written */
  }
  target = target.split(/[?#]/)[0];
  if (target === '') return null;
  const base = target.startsWith('/') ? [] : m[2].split('/').slice(0, -1);
  const out: string[] = [];
  for (const part of [...base, ...target.split('/')]) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.length === 0 ? null : `git/${m[1]}/${out.join('/')}`;
}

const cache = new Map<string, Promise<string>>();

async function read(src: string, docRef: string | null): Promise<string> {
  if (DIRECT.test(src)) return src;
  if (EXTERNAL.test(src)) throw new Error(`${src} is outside the library, so it is not loaded.`);
  const ref = docRef === null ? null : resolveLibraryRef(src, docRef);
  if (ref === null) throw new Error(`${src} does not name a file in this document's repository.`);
  const { bytes } = await readDocument(ref);
  const type = MIME[ref.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
  return URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
}

/** A URL an <img> can show for `src`. Loads are cached per document and source, so a rebuilt widget never re-reads. */
export function loadImage(src: string, docRef: string | null): Promise<string> {
  const key = DIRECT.test(src) ? src : `${docRef ?? ''}\n${src}`;
  let hit = cache.get(key);
  if (hit === undefined) {
    hit = read(src, docRef);
    cache.set(key, hit);
    // A failed load may succeed later (the file appears); do not remember the failure.
    hit.catch(() => cache.get(key) === hit && cache.delete(key));
  }
  return hit;
}
