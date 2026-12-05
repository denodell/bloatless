import { marked } from 'marked';
export const preview = (md) => marked.parse(md);
export function openEditor(el) {
  el.innerHTML = preview('# Editing');
}
