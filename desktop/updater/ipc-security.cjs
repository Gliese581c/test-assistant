'use strict';

/** Only the main window whose top-level document is same-origin with the current local backend may use updater IPC. */
function isTrustedUpdaterSender(event, mainWindow, backendUrl) {
  if (!event || !mainWindow || typeof mainWindow.isDestroyed === 'function' && mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  if (typeof backendUrl !== 'string' || backendUrl === '') return false;
  const frameUrl = event.senderFrame && typeof event.senderFrame.url === 'string' ? event.senderFrame.url : '';
  if (frameUrl === '') return false;
  try {
    const frame = new URL(frameUrl);
    const backend = new URL(backendUrl);
    if (!['http:', 'https:'].includes(frame.protocol) || frame.username !== '' || frame.password !== '') return false;
    return frame.origin === backend.origin;
  } catch {
    return false;
  }
}

module.exports = { isTrustedUpdaterSender };
