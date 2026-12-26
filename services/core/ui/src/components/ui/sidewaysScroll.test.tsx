import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sidewaysScroll } from './sidewaysScroll';

const classes = sidewaysScroll.split(' ');

test('the string scrolls sideways', () => {
  expect(classes).toContain('overflow-x-auto');
});

test('the width of the window alone hides nothing', () => {
  expect(classes.filter((name) => /^(max-|min-|sm:|md:|lg:)/.test(name))).toEqual([]);
  expect(classes).not.toContain('[scrollbar-width:none]');
});

test('on a coarse pointer the bar is hidden both ways', () => {
  expect(classes).toContain('[@media(pointer:coarse)]:[scrollbar-width:none]');
  expect(classes).toContain('[@media(pointer:coarse)]:[&::-webkit-scrollbar]:hidden');
});

test('no source file other than sidewaysScroll.ts uses overflow-x-auto directly', () => {
  const src = join(__dirname, '..', '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path);
    }
  };
  walk(src);
  const offenders = files
    .filter((path) => !path.endsWith(join('components', 'ui', 'sidewaysScroll.ts')))
    .filter((path) => readFileSync(path, 'utf8').includes('overflow-x-auto'))
    .map((path) => relative(src, path));
  expect(files.length).toBeGreaterThan(10);
  expect(offenders).toEqual([]);
});
