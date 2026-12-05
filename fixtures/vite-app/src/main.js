import './polyfills.js';
import { icons } from './icons/index.js';
import { formatDate } from './utils/index.js';
import { openSettings } from './settings.js';
import { legacyStamp } from './legacy.js';
import moment from 'moment';
import _ from 'lodash';

const app = document.getElementById('app');
app.textContent = `${formatDate(new Date())} · ${moment().fromNow()} · ${_.capitalize('hello')} · ${legacyStamp()}`;

document.getElementById('edit').addEventListener('click', async () => {
  const { openEditor } = await import('./editor.js');
  openEditor(app);
});
document.getElementById('edit').innerHTML = icons.cart + icons.user + icons.search + `<img src="${icons.hero}" alt="">`;
document.getElementById('settings').addEventListener('click', () => openSettings(app));
