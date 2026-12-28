import { renderText } from './text.js';

export function activate(api) {
  api.subscriptions.push(api.fileTypes.registerRenderer('text.source', ({ path, text }) => renderText(text, path)));
}
