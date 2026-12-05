import { preview } from './editor.js';
export function openSettings(el) {
  el.innerHTML = preview('# Settings');
}
