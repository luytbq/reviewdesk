import { renderCsv } from './csv.js';

export function activate(api) {
  api.subscriptions.push(
    api.fileTypes.registerRenderer('csv.table', ({ path, text }) => renderCsv(text, path)),
  );
}
