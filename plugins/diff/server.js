import { lineOf, locationOf, renderDiff } from './diff.js';

export function activate(api) {
  api.subscriptions.push(
    api.fileTypes.registerRenderer('diff.unified', ({ path, text }) => renderDiff(text, path)),
    api.fileTypes.registerLocator('diff.unified', {
      location: ({ text, line }) => locationOf(text, line),
      line: ({ text, location }) => lineOf(text, location),
    }),
  );
}
