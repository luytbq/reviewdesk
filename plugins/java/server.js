import { renderText } from '../text/text.js';
import { lineOf, locationOf, outlineOf } from './java.js';

export function activate(api) {
  api.subscriptions.push(
    api.fileTypes.registerRenderer('java.source', ({ path, text }) => renderText(text, path, { outline: outlineOf(text) })),
    api.fileTypes.registerLocator('java.source', {
      location: ({ text, line }) => locationOf(text, line),
      line: ({ text, location }) => lineOf(text, location),
    }),
  );
}
