import { renderMarkdown } from './markdown.js';

export function activate(api) {
  api.subscriptions.push(
    api.fileTypes.registerRenderer('markdown.document', ({ path, text }) =>
      renderMarkdown(text, path, api.app.mount, api.fileTypes.claims),
    ),
  );
}
