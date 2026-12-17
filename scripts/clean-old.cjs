'use strict';
/**
 * 旧版本残留清理（可单独运行：node scripts/clean-old.cjs 或 npm run clean:old）：
 * 1) 发版端：release/ 只留当前版本产物 + 当前 win-unpacked；删除旧 release-* / release-github* / updates；
 * 2) 客户端启动：清理 updater 缓存 pending/ 与旧版本安装包/blockmap/latest.yml（保留当前版本与正在下载的更新），
 *    以及超过 24 小时的 cocraft-* 临时测试目录；
 * 任何清理都不触碰用户数据目录（%APPDATA%/CoCraft/data 的存档、角色卡、设置）。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const RELEASE_FILE_RE = /^CoCraft-.*\.(exe|blockmap)$/i;
const APP_TEMP_PREFIXES = ['cocraft-update-e2e', 'cocraft-smoke-out', 'cocraft-e2e-', 'cocraft-m3-', 'cocraft-flow-', 'cocraft-pub-e2e-'];

function safeUnlink(file, report) {
  try { fs.unlinkSync(file); report.removedFiles += 1; return true; }
  catch (e) { report.failed.push({ path: file, error: e.message }); return false; }
}

function safeRm(target, report, isDir = true) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
    if (isDir) report.removedDirs += 1;
    return true;
  } catch (e) {
    report.failed.push({ path: target, error: e.message });
    return false;
  }
}

function isCurrentReleaseFile(name, version) {
  return name === 'latest.yml'
    || name === 'latest-mac.yml'
    || name === `CoCraft-Setup-${version}.exe`
    || name === `CoCraft-Setup-${version}.exe.blockmap`
    || name === `CoCraft-${version}-portable.exe`;
}

/**
 * 客户端更新缓存清理（默认 %LOCALAPPDATA%/cocraft-updater 或 app.getPath('appData')/cocraft-updater）：
 * - active=true（更新器正在下载/已有待安装更新）时整体跳过；
 * - 删除 pending/ 下所有内容（已安装后的旧安装包/blockmap/yml）；
 * - 删除缓存根目录中「非当前版本」且超过 maxAgeMs 的 CoCraft-*.exe/.blockmap 与旧 latest.yml；
 * - 删除超过 tmpAgeMs 的 .tmp/.part/.download 临时文件；
 * - 不递归删除其它未知文件。
 */
function cleanUpdaterCache({ cacheDir, currentVersion, now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000, tmpAgeMs = 60 * 60 * 1000, active = false, log } = {}) {
  const report = { cacheDir: cacheDir || '', removedFiles: 0, removedDirs: 0, skippedActive: false, failed: [] };
  if (!cacheDir || !fs.existsSync(cacheDir)) return report;
  if (active) { report.skippedActive = true; return report; }
  let entries;
  try { entries = fs.readdirSync(cacheDir, { withFileTypes: true }); } catch (e) { report.failed.push({ path: cacheDir, error: e.message }); return report; }
  for (const ent of entries) {
    const full = path.join(cacheDir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'pending') safeRm(full, report, true);
      continue;
    }
    if (!ent.isFile()) continue;
    const name = ent.name;
    let stat;
    try { stat = fs.statSync(full); } catch (_) { continue; }
    const age = now - stat.mtimeMs;
    if (RELEASE_FILE_RE.test(name) || /^latest(?:-[a-z]+)?\.ya?ml$/i.test(name)) {
      if (isCurrentReleaseFile(name, currentVersion)) continue;
      if (age >= maxAgeMs) safeUnlink(full, report);
      continue;
    }
    if (/\.(tmp|part|download)$/i.test(name) && age >= tmpAgeMs) safeUnlink(full, report);
  }
  if (typeof log === 'function' && (report.removedFiles || report.removedDirs)) {
    log(`[clean] updater 缓存已清理：文件 ${report.removedFiles} 个、目录 ${report.removedDirs} 个`);
  }
  return report;
}

/** 清理本应用前缀且超过 maxAgeMs 的临时目录（只删自己命名的目录，不删用户数据） */
function cleanTempArtifacts({ tmpDir, now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000, log } = {}) {
  const report = { tmpDir: tmpDir || '', removedDirs: 0, removedFiles: 0, failed: [] };
  if (!tmpDir || !fs.existsSync(tmpDir)) return report;
  let names;
  try { names = fs.readdirSync(tmpDir); } catch (e) { report.failed.push({ path: tmpDir, error: e.message }); return report; }
  for (const name of names) {
    if (!APP_TEMP_PREFIXES.some((p) => name.startsWith(p))) continue;
    const full = path.join(tmpDir, name);
    let stat;
    try { stat = fs.lstatSync(full); } catch (_) { continue; }
    if (now - stat.mtimeMs < maxAgeMs) continue;
    if (stat.isDirectory()) safeRm(full, report, true);
    else safeUnlink(full, report);
  }
  if (typeof log === 'function' && (report.removedDirs || report.removedFiles)) {
    log(`[clean] 临时目录已清理：目录 ${report.removedDirs} 个、文件 ${report.removedFiles} 个`);
  }
  return report;
}

/**
 * 发版端本地清理：
 * - 把 outDir 中当前版本产物复制到 release/；
 * - 刷新 release/win-unpacked（被占用时跳过并警告）；
 * - 删除 release/ 中旧 CoCraft-*.exe/.blockmap 与 win-unpacked-old*；
 * - 删除项目根目录旧 release-* / updates；
 * 只允许作用于传入 root 下的 release/ 与 release-*、updates；不会触碰源码、node_modules、.git、docs、smoke。
 */
function cleanLocalArtifacts({ root, version, outDir, assetNames, log } = {}) {
  const say = typeof log === 'function' ? log : () => {};
  const report = { releaseDir: '', removedFiles: 0, removedDirs: 0, refreshedUnpacked: false, failed: [] };
  if (!root || !version) return report;
  const releaseDir = path.join(root, 'release');
  report.releaseDir = releaseDir;
  fs.mkdirSync(releaseDir, { recursive: true });
  const keep = new Set(['latest.yml']);
  if (Array.isArray(assetNames)) {
    for (const name of assetNames) {
      if (!name) continue;
      keep.add(name);
      if (/\.exe$/i.test(name)) keep.add(name + '.blockmap');
    }
  }
  keep.add(`CoCraft-Setup-${version}.exe`);
  keep.add(`CoCraft-Setup-${version}.exe.blockmap`);
  keep.add(`CoCraft-${version}-portable.exe`);

  // 1) 复制当前版本产物
  for (const name of keep) {
    const src = path.join(outDir || '', name);
    try {
      if (outDir && fs.existsSync(src)) fs.copyFileSync(src, path.join(releaseDir, name));
    } catch (e) { report.failed.push({ path: src, error: e.message }); }
  }
  // 2) 刷新 win-unpacked
  const srcUnpacked = outDir ? path.join(outDir, 'win-unpacked') : '';
  const dstUnpacked = path.join(releaseDir, 'win-unpacked');
  if (srcUnpacked && fs.existsSync(srcUnpacked)) {
    const tmp = dstUnpacked + '.new';
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      fs.cpSync(srcUnpacked, tmp, { recursive: true });
      if (fs.existsSync(dstUnpacked)) fs.rmSync(dstUnpacked, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
      fs.renameSync(tmp, dstUnpacked);
      report.refreshedUnpacked = true;
      say('[clean] 已刷新 release/win-unpacked 为当前版本');
    } catch (e) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      report.failed.push({ path: dstUnpacked, error: e.message });
      say('[clean] 未刷新 release/win-unpacked（可能被占用，可关闭后手动替换）：' + e.message);
    }
  }
  // 3) 清理 release/ 旧文件
  let relEntries = [];
  try { relEntries = fs.readdirSync(releaseDir); } catch (_) { /* ignore */ }
  for (const name of relEntries) {
    if (name === 'win-unpacked' || keep.has(name)) continue;
    const full = path.join(releaseDir, name);
    if (RELEASE_FILE_RE.test(name) || /^win-unpacked-old/i.test(name) || /\.new$/i.test(name)) {
      let isDir = false;
      try { isDir = fs.statSync(full).isDirectory(); } catch (_) { /* ignore */ }
      if (isDir) { if (safeRm(full, report, true)) say('[clean] 清理 release/' + name); }
      else if (safeUnlink(full, report)) say('[clean] 清理 release/' + name);
    }
  }
  // 4) 清理根目录 release-* 与 updates
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(root); } catch (_) { /* ignore */ }
  for (const name of rootEntries) {
    if (name === 'release') continue;
    if (!/^release-/.test(name) && name !== 'updates') continue;
    if (safeRm(path.join(root, name), report, true)) say('[clean] 清理旧目录：' + name);
    else say('[clean] 未能清理 ' + name + '（文件可能被占用或权限不足，可关闭占用程序后手动删除）');
  }
  for (const f of report.failed) {
    if (f.path && fs.existsSync(f.path)) say('[clean] 未清理：' + f.path + '（' + f.error + '）');
  }
  say(`[clean] 本地清理完成：release/ 仅保留当前版本 ${version}（清除文件 ${report.removedFiles} 个、目录 ${report.removedDirs} 个）`);
  return report;
}

module.exports = {
  APP_TEMP_PREFIXES,
  RELEASE_FILE_RE,
  isCurrentReleaseFile,
  cleanUpdaterCache,
  cleanTempArtifacts,
  cleanLocalArtifacts,
};

if (require.main === module) {
  const pathArg = process.argv.find((a) => a.startsWith('--root='));
  const root = pathArg ? path.resolve(pathArg.slice('--root='.length)) : path.join(__dirname, '..');
  let version = '';
  try { version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version; } catch (e) {
    console.error('[clean] 读取 package.json 失败：' + e.message);
    process.exit(1);
  }
  const outArg = process.argv.find((a) => a.startsWith('--from='));
  const outDir = outArg ? path.resolve(outArg.slice('--from='.length)) : '';
  const report = cleanLocalArtifacts({ root, version, outDir, log: (m) => console.log(m) });
  console.log(JSON.stringify({ ok: true, version, removedFiles: report.removedFiles, removedDirs: report.removedDirs, failed: report.failed.length }, null, 2));
  process.exit(0);
}
