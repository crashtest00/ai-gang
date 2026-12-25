'use strict';

// Whether two declared write sets overlap (Dispatch Admission REQ-03, REQ-04).
// Pure: no I/O, no state. A write set is a work item's two fields as Core
// returns them, `writes_files` and `writes_services`, each a list or null.
//
// The comparison is case-sensitive and by whole path segment, and a trailing
// `/` makes no difference. A person can type an entry in the admin site, so an
// irregular one is read in the way that holds more, never less.

const WHOLE_REPOSITORY = [];

function declaredEntries(list) {
  return (Array.isArray(list) ? list : [])
    .filter(entry => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(Boolean);
}

// A file entry as the path segments it covers everything below. No segments
// means the whole repository: `.`, `/`, any entry with a `..` segment, and an
// entry whose first segment holds a `*`. Patterns are not supported, so an
// entry counts as the directory before its first `*`. `[` and `]` are ordinary
// characters, because real file names contain them.
function segmentsOf(entry) {
  const segments = entry.trim().split('/').filter(segment => segment !== '' && segment !== '.');
  if (segments.includes('..')) return WHOLE_REPOSITORY;
  const pattern = segments.findIndex(segment => segment.includes('*'));
  return pattern === -1 ? segments : segments.slice(0, pattern);
}

// Equal paths, or one a directory that contains the other.
function pathsOverlap(first, second) {
  const a = segmentsOf(first);
  const b = segmentsOf(second);
  const shorter = Math.min(a.length, b.length);
  for (let i = 0; i < shorter; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// No file entry: null, an empty list and a list of blank entries are the same.
// Services without files are undeclared too, because the files are unknown.
function isUndeclared(item) {
  return declaredEntries(item.writes_files).length === 0;
}

// How two writers' write sets overlap, or null when they do not. An undeclared
// set overlaps every other, and there are then no entries to name.
function overlapOf(first, second) {
  const undeclared = { first: isUndeclared(first), second: isUndeclared(second) };
  if (undeclared.first || undeclared.second) return { undeclared, files: [], services: [] };

  const files = [];
  for (const a of new Set(declaredEntries(first.writes_files))) {
    for (const b of new Set(declaredEntries(second.writes_files))) {
      if (pathsOverlap(a, b)) files.push({ first: a, second: b });
    }
  }
  const theirs = new Set(declaredEntries(second.writes_services));
  const services = [...new Set(declaredEntries(first.writes_services))].filter(name => theirs.has(name));
  return files.length || services.length ? { undeclared, files, services } : null;
}

module.exports = { isUndeclared, overlapOf, pathsOverlap };
