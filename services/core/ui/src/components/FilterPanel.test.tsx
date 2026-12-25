import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FilterPanel } from './FilterPanel';

/** BF-094: the shared title, "Filters" button and filter form of the Tasks and Decisions views. */

let wide = true;
const queries: string[] = [];

function stubMatchMedia() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (media: string) => {
      queries.push(media);
      return { matches: wide, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false };
    },
  });
}

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
  wide = true;
  queries.length = 0;
});

const panel = (count = 0) => (
  <FilterPanel title="Things" count={count} note="alpha">
    <label>
      Kind
      <input />
    </label>
  </FilterPanel>
);
const button = () => screen.getByRole('button', { name: /^Filters/ });

test('without matchMedia the window counts as wide: the filters start shown, and the button controls the form', () => {
  expect(window.matchMedia).toBeUndefined();
  render(panel());
  expect(button()).toHaveTextContent(/^Filters$/);
  expect(button()).toHaveAttribute('aria-expanded', 'true');
  const form = screen.getByRole('form', { name: 'Filters' });
  expect(button()).toHaveAttribute('aria-controls', form.id);
  expect(screen.getByRole('textbox', { name: 'Kind' })).toBeInTheDocument();
  expect(document.querySelector('[data-field="filters-note"]')).toBeNull();
});

test('in a narrow window the filters start hidden: out of reach of the keyboard and of a screen reader, with the note shown', async () => {
  wide = false;
  stubMatchMedia();
  render(panel());
  expect(queries).toEqual(['(min-width: 768px)']);
  expect(button()).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('form', { name: 'Filters' })).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Kind' })).toBeNull();
  const form = document.getElementById(button().getAttribute('aria-controls')!)!;
  expect(form).toHaveAttribute('hidden');
  expect(form).toHaveClass('hidden');
  expect(form).not.toHaveClass('flex');
  expect(screen.getByRole('heading', { name: 'Things' }).parentElement).toHaveTextContent('alpha');
  await userEvent.tab();
  expect(button()).toHaveFocus();
  await userEvent.tab();
  expect(document.body).toHaveFocus();
});

test('in a wide window the filters start shown; the button hides and shows them, keeping the same control', async () => {
  stubMatchMedia();
  render(panel());
  const input = screen.getByRole('textbox', { name: 'Kind' });
  await userEvent.type(input, 'x');
  await userEvent.click(button());
  expect(button()).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('textbox', { name: 'Kind' })).toBeNull();
  expect(document.querySelector('[data-field="filters-note"]')).toHaveTextContent('alpha');
  await userEvent.click(button());
  expect(button()).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('textbox', { name: 'Kind' })).toBe(input);
  expect(input).toHaveValue('x');
  expect(document.querySelector('[data-field="filters-note"]')).toBeNull();
});

test('the start state is worked out once: a later change of width neither opens nor closes the filters', () => {
  wide = false;
  stubMatchMedia();
  const { rerender } = render(panel());
  wide = true;
  rerender(panel(1));
  expect(button()).toHaveAttribute('aria-expanded', 'false');
  expect(queries).toHaveLength(1);
});

test('the button says how many filters are set', () => {
  const { rerender } = render(panel(0));
  expect(button()).toHaveTextContent(/^Filters$/);
  rerender(panel(2));
  expect(button()).toHaveTextContent('Filters (2)');
});

test('the choice is not kept between visits: a new view starts from the window again', async () => {
  const { unmount } = render(panel());
  await userEvent.click(button());
  expect(button()).toHaveAttribute('aria-expanded', 'false');
  unmount();
  render(panel());
  expect(button()).toHaveAttribute('aria-expanded', 'true');
});
