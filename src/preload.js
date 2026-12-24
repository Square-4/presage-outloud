// preload.js: bundled by esbuild into dist/preload.js (sandboxed preloads cannot require
// files at runtime). It installs the SmartSpectra preload bridge and a small, fixed API
// for Out Loud's own needs. The renderer gets no Node access.

'use strict';

require('@smartspectra/node-sdk/preload');
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('outloudHost', {
  config: () => ipcRenderer.invoke('outloud:config'),
  decks: () => ipcRenderer.invoke('outloud:decks'),
  loadProgress: () => ipcRenderer.invoke('outloud:progress:load'),
  saveProgress: (data) => ipcRenderer.invoke('outloud:progress:save', data),
  deleteProgress: () => ipcRenderer.invoke('outloud:progress:delete'),
  openDecks: () => ipcRenderer.invoke('outloud:openDecks'),
  log: (obj) => ipcRenderer.send('outloud:log', obj),
  // Background SDK process (native camera). Only metrics and status come back.
  sdkStart: (opts) => ipcRenderer.invoke('outloud:sdk:start', opts),
  sdkStop: () => ipcRenderer.invoke('outloud:sdk:stop'),
  sdkRestart: () => ipcRenderer.invoke('outloud:sdk:restart'),
  // Speak mode: the microphone's sound goes to the word check; phrases, a level and errors come back.
  wordsStart: (vocabulary) => ipcRenderer.invoke('outloud:words:start', vocabulary),
  wordsLoad: () => ipcRenderer.invoke('outloud:words:load'),
  wordsCard: (id) => ipcRenderer.send('outloud:words:card', id),
  wordsAudio: (pcm, end) => ipcRenderer.send('outloud:words:audio', pcm, end),
  speechDownload: () => ipcRenderer.invoke('outloud:speech:download'),
  onSpeechProgress: (fn) => ipcRenderer.on('outloud:speech:progress', (_e, v) => fn(v)),
  wordsStop: () => ipcRenderer.invoke('outloud:words:stop'),
  onWords: (fn) => ipcRenderer.on('outloud:words', (_e, msg) => fn(msg)),
  browserKey: () => ipcRenderer.invoke('outloud:browserKey'),
  nativeFailed: () => ipcRenderer.invoke('outloud:nativeFailed'),
  onSdk: (fn) => {
    const handler = (_e, msg) => fn(msg);
    ipcRenderer.on('outloud:sdk', handler);
    return () => ipcRenderer.removeListener('outloud:sdk', handler);
  },
});
