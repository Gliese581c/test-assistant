'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const GET_STATE = 'updater:get-state';
const CHECK = 'updater:check';
const START_DOWNLOAD = 'updater:start-download';
const CANCEL_DOWNLOAD = 'updater:cancel-download';
const INSTALL = 'updater:install';
const STATE = 'updater:state';

function subscribe(listener) {
  if (typeof listener !== 'function') return () => undefined;
  const wrapped = (_event, state) => { try { listener(state); } catch {} };
  ipcRenderer.on(STATE, wrapped);
  return () => { try { ipcRenderer.removeListener(STATE, wrapped); } catch {} };
}

contextBridge.exposeInMainWorld('testAssistantUpdater', Object.freeze({
  getState: () => ipcRenderer.invoke(GET_STATE),
  check: () => ipcRenderer.invoke(CHECK),
  startDownload: () => ipcRenderer.invoke(START_DOWNLOAD),
  cancelDownload: () => ipcRenderer.invoke(CANCEL_DOWNLOAD),
  install: (confirmed) => ipcRenderer.invoke(INSTALL, typeof confirmed === 'boolean' ? confirmed : undefined),
  onState: (listener) => subscribe(listener),
}));
