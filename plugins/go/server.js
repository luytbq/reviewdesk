import { renderText } from '../text/text.js';
import { lineOf, locationOf, outlineOf } from './go.js';

export function activate(api) {
  api.subscriptions.push(
    api.fileTypes.registerRenderer('go.source', ({ path, text }) => renderText(text, path, { outline: outlineOf(text) })),
    api.fileTypes.registerLocator('go.source', {
      location: ({ text, line }) => locationOf(text, line),
      line: ({ text, location }) => lineOf(text, location),
    }),
  );
}
