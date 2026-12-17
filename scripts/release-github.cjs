'use strict';
/**
 * 一键发布 CoCraft 新版本到 GitHub Releases（零依赖，Node 22+）：
 *   1) 构建 Windows 安装包 / 便携版 / latest.yml（electron-builder，输出到 release-github/）
 *   2) 通过 GitHub REST API 创建（或复用）tag 为 v<version> 的 Release 并上传全部更新资产
 *   3) 输出固定更新源地址：https://github.com/<owner>/<repo>/releases/latest/download/
 *
 * 用法：
 *   GITHUB_TOKEN=ghp_xxx GITHUB_REPO=owner/repo npm run release:github
 *   node scripts/release-github.cjs --repo owner/repo --token ghp_xxx [--skip-build] [--dir release-github] [--notes-file notes.md]
 *
 * Token 权限：经典 PAT 勾 repo；Fine-grained 选目标仓库并给 Contents: Read and write。
 * 仓库需为 Public（客户端用通用 HTTPS 静态更新源拉取，不做 GitHub 登录）。
 */
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const API = 'api.github.com';
const UPLOAD_HOST = 'uploads.github.com';

function arg(name, dflt = '') {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  if (hit === `--${name}`) {
    const i = process.argv.indexOf(hit);
    return process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : 'true';
  }
  return hit.slice(name.length + 3);
}
const flag = (name) => process.argv.includes(`--${name}`);

function fail(msg) {
  console.error('[release:github] 失败：' + msg);
  process.exit(1);
}

function apiRequest({ host = API, method = 'GET', urlPath, token, body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = https.request({
      host, method, path: urlPath,
      headers: Object.assign({
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'CoCraft-Releaser',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
      }, headers),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function uploadAsset({ repo, releaseId, token, file, name }) {
  const stat = fs.statSync(file);
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: UPLOAD_HOST,
      method: 'POST',
      path: `/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'CoCraft-Releaser',
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* ignore */ }
        if (res.statusCode === 201) resolve(json);
        else reject(new Error(`上传 ${name} 失败（HTTP ${res.statusCode}）：${(json && json.message) || text.slice(0, 300)}`));
      });
    });
    req.on('error', reject);
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.pipe(req);
  });
}

function run(cmd, args, env) {
  console.log(`[release:github] $ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', env: Object.assign({}, process.env, env || {}), shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(`${cmd} 退出码 ${r.status}`);
}

function parseLatestYml(text) {
  const assets = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*-?\s*url:\s*(.+?)\s*$/);
    if (m) assets.push(m[1].replace(/^['"]|['"]$/g, ''));
    const p = line.match(/^path:\s*(.+?)\s*$/);
    if (p) assets.push(p[1].replace(/^['"]|['"]$/g, ''));
  }
  return assets;
}

/* ------------------------- 发版后清理旧版本残留 ------------------------- */

function isCurrentFile(name, version) {
  return name === `CoCraft-Setup-${version}.exe`
    || name === `CoCraft-Setup-${version}.exe.blockmap`
    || name === `CoCraft-${version}-portable.exe`
    || name === 'latest.yml';
}

/** 本地清理：release/ 只留当前版本产物 + 当前解包；删除旧 release-vN / release-github 输出与 updates 测试源 */
function cleanLocalResidue({ outDir, version, assetNames }) {
  const releaseDir = path.join(ROOT, 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  const keep = new Set(['latest.yml']);
  for (const name of assetNames) {
    keep.add(name);
    if (fs.existsSync(path.join(outDir, name + '.blockmap'))) keep.add(name + '.blockmap');
  }
  // 1) 复制当前版本产物到 release/
  for (const name of keep) {
    const src = path.join(outDir, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(releaseDir, name));
  }
  // 2) 刷新 release/win-unpacked 为当前版本（被占用时跳过，不阻断发布）
  const srcUnpacked = path.join(outDir, 'win-unpacked');
  const dstUnpacked = path.join(releaseDir, 'win-unpacked');
  if (fs.existsSync(srcUnpacked)) {
    const tmp = dstUnpacked + '.new';
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      fs.cpSync(srcUnpacked, tmp, { recursive: true });
      if (fs.existsSync(dstUnpacked)) fs.rmSync(dstUnpacked, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
      fs.renameSync(tmp, dstUnpacked);
      console.log('[release:github] 已刷新 release/win-unpacked 为当前版本');
    } catch (e) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      console.warn('[release:github] 未刷新 release/win-unpacked（可能被占用，可关闭后手动替换）：' + e.message);
    }
  }
  // 3) 删除 release/ 里旧版本安装包/便携版/blockmap/旧解包临时目录
  const copied = new Set(keep);
  let removedFiles = 0;
  for (const name of fs.readdirSync(releaseDir)) {
    if (copied.has(name) || name === 'win-unpacked') continue;
    if (/^CoCraft-.*\.(exe|blockmap)$/i.test(name) || /^win-unpacked-old/i.test(name)) {
      try { fs.rmSync(path.join(releaseDir, name), { recursive: true, force: true, maxRetries: 2, retryDelay: 200 }); removedFiles += 1; } catch (e) { console.warn('[release:github] 未能清理 release/' + name + '：' + e.message); }
    }
  }
  // 4) 删除临时构建输出目录（release-v* / release-github*）与本地测试更新源 updates/
  let removedDirs = 0;
  for (const name of fs.readdirSync(ROOT)) {
    if (name === 'release') continue;
    if (!/^release-/.test(name) && name !== 'updates') continue;
    try {
      fs.rmSync(path.join(ROOT, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
      removedDirs += 1;
      console.log('[release:github] 清理旧残留目录：' + name);
    } catch (e) {
      console.warn('[release:github] 未能清理 ' + name + '（文件被占用或权限不足，请手动删除）：' + e.message);
    }
  }
  console.log(`[release:github] 本地清理完成：release/ 仅保留当前版本 ${version}（清除旧文件 ${removedFiles} 个、旧目录 ${removedDirs} 个）`);
}

/** GitHub 清理：只保留当前版本的 Release 与 tag，删除更早版本的 Release、资产和 tag */
async function pruneOldReleases({ repo, token, keepTag }) {
  try {
    const list = await apiRequest({ urlPath: `/repos/${repo}/releases?per_page=100`, token });
    if (list.status !== 200 || !Array.isArray(list.json)) {
      console.warn(`[release:github] 读取旧 Release 失败（HTTP ${list.status}），跳过远端清理`);
      return;
    }
    for (const r of list.json) {
      if (!r || r.tag_name === keepTag) continue;
      // eslint-disable-next-line no-await-in-loop
      const del = await apiRequest({ method: 'DELETE', urlPath: `/repos/${repo}/releases/${r.id}`, token });
      console.log(`[release:github] 清理旧 Release ${r.tag_name}（HTTP ${del.status}）`);
      // eslint-disable-next-line no-await-in-loop
      await apiRequest({ method: 'DELETE', urlPath: `/repos/${repo}/git/refs/tags/${encodeURIComponent(r.tag_name)}`, token });
    }
    const tags = await apiRequest({ urlPath: `/repos/${repo}/tags?per_page=100`, token });
    if (tags.status === 200 && Array.isArray(tags.json)) {
      for (const t of tags.json) {
        if (!t || t.name === keepTag) continue;
        // eslint-disable-next-line no-await-in-loop
        const d = await apiRequest({ method: 'DELETE', urlPath: `/repos/${repo}/git/refs/tags/${encodeURIComponent(t.name)}`, token });
        if (d.status < 300) console.log(`[release:github] 清理旧 tag ${t.name}`);
      }
    }
  } catch (e) {
    console.warn('[release:github] 远端旧 Release 清理失败（不影响本次发布）：' + ((e && e.message) || e));
  }
}

(async () => {
  const token = arg('token') || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  let repo = arg('repo') || process.env.GITHUB_REPO || process.env.GITHUB_REPOSITORY || '';
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  if (!repo && pkg.repository) {
    const m = String(typeof pkg.repository === 'string' ? pkg.repository : pkg.repository.url || '').match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
    if (m) repo = `${m[1]}/${m[2]}`;
  }
  const tag = `v${version}`;
  const outDir = path.resolve(ROOT, arg('dir', 'release-github'));
  const skipBuild = flag('skip-build');

  if (!token) fail('缺少 GitHub Token：请设置环境变量 GITHUB_TOKEN（或 --token），需要 repo / Contents 写权限');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail('缺少仓库：请用 --repo owner/repo 或环境变量 GITHUB_REPO=owner/repo');
  repo = repo.replace(/\.git$/i, '');

  try {
    // 1) 构建
    if (!skipBuild) {
      const env = {};
      if (!process.env.ELECTRON_MIRROR) env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
      if (!process.env.ELECTRON_BUILDER_BINARIES_MIRROR) env.ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/';
      run('npx', ['vite', 'build'], env);
      run('npx', ['electron-builder', '--win', `-c.directories.output=${outDir}`], env);
    }

    const latestPath = path.join(outDir, 'latest.yml');
    if (!fs.existsSync(latestPath)) fail(`构建输出缺少 latest.yml：${latestPath}`);
    const latestYml = fs.readFileSync(latestPath, 'utf8');
    const listed = parseLatestYml(latestYml);
    if (!listed.length) fail('latest.yml 中没有解析到安装包文件名');
    const names = new Set(['latest.yml', ...listed]);
    const portableName = `CoCraft-${version}-portable.exe`;
    if (fs.existsSync(path.join(outDir, portableName))) names.add(portableName);
    const assets = [];
    for (const name of names) {
      const fp = path.join(outDir, name);
      if (!fs.existsSync(fp)) fail(`缺少发布资产：${fp}（latest.yml 指向的文件必须与构建产物同目录）`);
      assets.push({ name: path.basename(fp), file: fp, size: fs.statSync(fp).size });
    }

    // 2) 校验 Token / 仓库
    const me = await apiRequest({ urlPath: '/user', token });
    if (me.status !== 200) fail(`GitHub Token 无效或已过期（HTTP ${me.status}）`);
    const repoInfo = await apiRequest({ urlPath: `/repos/${repo}`, token });
    if (repoInfo.status === 404) fail(`仓库 ${repo} 不存在，或 Token 没有该仓库权限`);
    if (repoInfo.status !== 200) fail(`读取仓库信息失败（HTTP ${repoInfo.status}）：${(repoInfo.json && repoInfo.json.message) || ''}`);
    if (repoInfo.json.private) console.warn('[release:github] 注意：私有仓库的 Release 资产客户端无法匿名下载，更新会失败；请把仓库设为 Public。');
    const defaultBranch = (repoInfo.json.default_branch) || 'main';

    // 3) 创建或复用 Release
    let release = null;
    const found = await apiRequest({ urlPath: `/repos/${repo}/releases/tags/${tag}`, token });
    if (found.status === 200) {
      release = found.json;
      console.log(`[release:github] 复用已有 Release ${tag}（id=${release.id}）`);
      if (release.draft) {
        await apiRequest({ method: 'PATCH', urlPath: `/repos/${repo}/releases/${release.id}`, token, body: { draft: false, prerelease: false } });
      }
    } else if (found.status === 404) {
      const notesFile = arg('notes-file');
      const notes = notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8') : `CoCraft v${version}\n\n- 自动构建与发布（Windows 安装版 / 便携版）\n`;
      const created = await apiRequest({
        method: 'POST', urlPath: `/repos/${repo}/releases`, token,
        body: { tag_name: tag, target_commitish: defaultBranch, name: `CoCraft v${version}`, body: notes, draft: false, prerelease: false },
      });
      if (created.status !== 201) fail(`创建 Release 失败（HTTP ${created.status}）：${(created.json && created.json.message) || ''}`);
      release = created.json;
      console.log(`[release:github] 已创建 Release ${tag}（id=${release.id}）`);
    } else {
      fail(`查询 Release 失败（HTTP ${found.status}）`);
    }

    // 4) 删除同名旧资产（重发同一版本时覆盖）
    const existing = await apiRequest({ urlPath: `/repos/${repo}/releases/${release.id}/assets?per_page=100`, token });
    const wantNames = new Set(assets.map((a) => a.name));
    for (const a of (existing.json || [])) {
      if (wantNames.has(a.name)) {
        console.log(`[release:github] 删除旧资产 ${a.name}`);
        // eslint-disable-next-line no-await-in-loop
        await apiRequest({ method: 'DELETE', urlPath: `/repos/${repo}/releases/assets/${a.id}`, token });
      }
    }

    // 5) 上传资产
    for (const a of assets) {
      console.log(`[release:github] 上传 ${a.name}（${(a.size / 1024 / 1024).toFixed(1)} MB）…`);
      // eslint-disable-next-line no-await-in-loop
      await uploadAsset({ repo, releaseId: release.id, token, file: a.file, name: a.name });
    }

    const feedUrl = `https://github.com/${repo}/releases/latest/download/`;
    console.log('');
    console.log('[release:github] 发布完成 ✔');
    console.log('  Release 页面：' + release.html_url);
    console.log('  固定更新源（软件「设置 → 更新 → 自定义更新源地址」）：' + feedUrl);
    console.log('  也可以直接填仓库链接：https://github.com/' + repo + '（软件会自动映射到上面的地址）');
    console.log('  本次上传：' + assets.map((a) => a.name).join('、'));

    // 6) 清理旧版本残留：默认只保留当前版本；--no-clean 可跳过
    if (!flag('no-clean')) {
      cleanLocalResidue({ outDir, version, assetNames: assets.map((a) => a.name) });
      await pruneOldReleases({ repo, token, keepTag: tag });
    }
  } catch (e) {
    fail((e && e.message) || String(e));
  }
})();
