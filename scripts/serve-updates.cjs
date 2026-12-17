'use strict';
/**
 * 零依赖本地更新源（仅用于测试）：把 updates/ 目录托管到 http://127.0.0.1:9000
 * 用法：node scripts/serve-updates.cjs [目录=updates] [端口=9000]
 * 对应客户端设置：updateFeedUrl = http://127.0.0.1:9000
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.resolve(process.argv[2] || 'updates');
const port = Number(process.argv[3] || process.env.PORT || 9000);
const TYPES = {
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.exe': 'application/octet-stream',
  '.blockmap': 'application/octet-stream',
};
const base = path.join(dir, path.sep);

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (urlPath === '/' || urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('CoCraft update feed\n');
    return;
  }
  const target = path.join(dir, path.normalize(urlPath).replace(/^([/\\])+/, ''));
  if (target !== dir && !target.startsWith(base)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  let stat = null;
  try { stat = fs.statSync(target); } catch (_) { /* 404 below */ }
  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(target).pipe(res);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[updates] http://127.0.0.1:${port}/ -> ${dir}`);
});
