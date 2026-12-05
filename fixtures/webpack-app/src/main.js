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
document.getElementById('settings').addEventListener('click', () => openSettings(app));
