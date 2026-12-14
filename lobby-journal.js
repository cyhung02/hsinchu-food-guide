'use strict';

for (const [entry, section] of [['journal-album', 'tasting-album'], ['journal-zhubei', 'zhubei-album']]) {
  const button = document.getElementById(entry);
  if (!button) continue;
  button.addEventListener('click', () => {
    const tab = document.getElementById('tab-btn-collection');
    tab.click();
    const album = document.getElementById(section);
    if (!album.hidden) album.focus();
    else tab.focus();
  });
  button.disabled = false;
}
