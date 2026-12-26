// A row that scrolls sideways. On a phone-width window (under 768px) and on a
// touch screen of any width the scroll bar is hidden, and the row still
// scrolls by swiping. With a mouse on a wide window the bar stays.
// `scrollbar-width` covers current browsers; `::-webkit-scrollbar` covers
// older Safari, which knows only that one. Every class is written in full so
// Tailwind finds it in the source.
export const sidewaysScroll = [
  'overflow-x-auto',
  'max-md:[scrollbar-width:none]',
  'max-md:[&::-webkit-scrollbar]:hidden',
  '[@media(pointer:coarse)]:[scrollbar-width:none]',
  '[@media(pointer:coarse)]:[&::-webkit-scrollbar]:hidden',
].join(' ');
