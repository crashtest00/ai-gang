// A row that scrolls sideways. On a touch screen of any width the scroll bar
// is hidden, and the row still scrolls by swiping. With a mouse the bar stays,
// also in a narrow window, because it is what shows that the row scrolls.
// `scrollbar-width` covers current browsers; `::-webkit-scrollbar` covers
// older Safari, which knows only that one. Every class is written in full so
// Tailwind finds it in the source.
export const sidewaysScroll = [
  'overflow-x-auto',
  '[@media(pointer:coarse)]:[scrollbar-width:none]',
  '[@media(pointer:coarse)]:[&::-webkit-scrollbar]:hidden',
].join(' ');
