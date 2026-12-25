import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { LibraryTray, type TrayClose } from './LibraryTray';

function Harness({ start, onClose }: { start: boolean; onClose: (how: TrayClose) => void }) {
  const [open, setOpen] = useState(start);
  return (
    <div className="relative">
      <button type="button" onClick={() => setOpen(true)}>
        Library
      </button>
      <LibraryTray
        open={open}
        onClose={(how) => {
          onClose(how);
          setOpen(false);
        }}
      >
        <textarea aria-label="Message" />
      </LibraryTray>
    </div>
  );
}

test('open, the tray shows its content, a backdrop and a close button; closed, it is hidden below md and has no backdrop', async () => {
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(<Harness start={true} onClose={onClose} />);
  const tray = screen.getByRole('complementary', { name: 'Library' });
  expect(tray).toHaveAttribute('data-state', 'open');
  expect(tray).not.toHaveClass('invisible');
  expect(tray).toHaveClass('max-w-full', 'md:static', 'md:visible');
  expect(screen.getByTestId('library-backdrop')).toHaveClass('md:hidden');
  // The open it starts with does not take focus.
  expect(screen.getByRole('button', { name: 'Close library' })).not.toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Close library' }));
  expect(onClose).toHaveBeenCalledWith('button');
  expect(tray).toHaveAttribute('data-state', 'closed');
  expect(tray).toHaveClass('invisible');
  expect(screen.queryByTestId('library-backdrop')).toBeNull();
});

test('Escape inside the tray closes it, and the content is the same element after a close and an open', async () => {
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(<Harness start={false} onClose={onClose} />);
  await user.click(screen.getByRole('button', { name: 'Library' }));
  expect(screen.getByRole('button', { name: 'Close library' })).toHaveFocus();
  const message = screen.getByRole('textbox', { name: 'Message' });
  await user.type(message, 'half written');
  await user.keyboard('{Escape}');
  expect(onClose).toHaveBeenCalledWith('escape');
  await user.click(screen.getByRole('button', { name: 'Library' }));
  expect(screen.getByRole('textbox', { name: 'Message' })).toBe(message);
  expect(message).toHaveValue('half written');
  await user.click(screen.getByTestId('library-backdrop'));
  expect(onClose).toHaveBeenLastCalledWith('backdrop');
});
