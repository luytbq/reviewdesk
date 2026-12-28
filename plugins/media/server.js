import { renderMedia } from './media.js';

export function activate(api) {
  api.subscriptions.push(
    api.fileTypes.registerRenderer('media.view', ({ path, size }) => renderMedia(path, size, api.app.mount)),
  );
}
