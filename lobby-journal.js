'use strict';

document.getElementById('journal-album').addEventListener('click', () => {
  const tab = document.getElementById('tab-btn-collection');
  tab.click();
  const album = document.getElementById('tasting-album');
  if (!album.hidden) album.focus();
  else tab.focus();
});
