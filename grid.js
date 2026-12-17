// Layout grid overlay (Figma "Desktop - 1" grid). Hidden by default; G toggles it, like Ctrl+G in Figma.
(() => {
  const grid = document.createElement('div');
  grid.className = 'grid';
  grid.setAttribute('aria-hidden', 'true');
  grid.hidden = true;                       // off until G is pressed
  const n = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--grid-columns'), 10) || 8;
  for (let i = 0; i < n; i++) grid.appendChild(document.createElement('span'));
  document.querySelector('.poster').appendChild(grid);
  window.addEventListener('keydown', e => {
    if ((e.key === 'g' || e.key === 'G') && !e.metaKey && !e.ctrlKey && !e.altKey) grid.hidden = !grid.hidden;
  });
})();
