'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/** 白名单 IPC 通道：渲染进程只能通过 window.api.invoke 访问这些能力 */
const CHANNELS = new Set([
  'app:info', 'app:openDataDir', 'app:openExternal', 'app:backup', 'app:getLocalAddresses',
  'settings:get', 'settings:save', 'settings:test', 'settings:testRelay',
  'room:hostStart', 'room:hostStop', 'room:hostStatus', 'room:exportMarkdown', 'room:getMarkdown',
  'modules:list', 'modules:refresh', 'modules:crawlAll', 'modules:importText',
  'scenarios:list', 'scenarios:save', 'scenarios:delete', 'scenarios:duplicate', 'scenarios:generate', 'scenarios:importFile', 'scenarios:export',
  'characters:list', 'characters:save', 'characters:delete', 'characters:duplicate', 'characters:importFile', 'characters:export', 'characters:roll',
  'games:list', 'games:get', 'games:create', 'games:act', 'games:rewind', 'games:interlude', 'games:delete', 'games:exportLog',
  'update:getState', 'update:check', 'update:download', 'update:install', 'update:dismiss', 'update:setFeed', 'update:setAutoCheck', 'update:openDownload',
  'rules:meta',
]);

contextBridge.exposeInMainWorld('api', {
  invoke(channel, payload) {
    if (!CHANNELS.has(channel)) return Promise.reject(new Error('不允许的通道: ' + channel));
    return ipcRenderer.invoke(channel, payload);
  },
  onModulesProgress(cb) {
    const listener = (_e, p) => {
      try {
        cb(p);
      } catch (_) { /* ignore */ }
    };
    ipcRenderer.on('modules:progress', listener);
    return () => ipcRenderer.removeListener('modules:progress', listener);
  },
  onUpdateState(cb) {
    const listener = (_e, state) => {
      try {
        cb(state);
      } catch (_) { /* ignore */ }
    };
    ipcRenderer.on('update:state', listener);
    return () => ipcRenderer.removeListener('update:state', listener);
  },
  platform: process.platform,
});
