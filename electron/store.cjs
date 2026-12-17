'use strict';
/** 本地 JSON 存储（原子写入；首次运行注入 39 条模组元数据 + 内置示例剧本/角色卡） */
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { BUILTIN_SCENARIO, BUILTIN_CHARACTER } = require('./builtin.cjs');
const SEED_MODULES = require('./seed-modules.json');
const SEED_SCENARIOS = require('./seed-scenarios.json');

const DEFAULT_SETTINGS = {
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  temperature: 0.8,
  narrativeScale: '标准',
  strictness: '按规则书',
  useAI: true,
  apiKeyEnc: '',
  updateFeedUrl: '',
  autoCheckUpdate: true,
  lastUpdateCheckAt: 0,
  dismissedUpdateVersion: '',
  relayUrl: '',
  nickname: '调查员',
  llmSessionId: '',
};

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'cocraft-db.json');
    this.data = null;
  }

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    let d = null;
    if (fs.existsSync(this.file)) {
      try {
        d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (e) {
        try {
          fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now());
        } catch (_) { /* ignore */ }
        d = null;
      }
    }
    this.data = this.normalize(d);
    if (!d) this.save();
    return this.data;
  }

  normalize(d) {
    const fresh = !d || typeof d !== 'object';
    if (fresh) d = {};
    d.version = 1;
    d.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
    if (!d.settings.llmSessionId) d.settings.llmSessionId = 'oc_' + crypto.randomBytes(16).toString('hex');
    d.modules = Array.isArray(d.modules) && d.modules.length ? d.modules : clone(SEED_MODULES);
    d.scenarios = Array.isArray(d.scenarios) && d.scenarios.length ? d.scenarios : [clone(BUILTIN_SCENARIO)];
    // 首次加载（或从旧版本升级）时，把已爬取的 39 部模组简介并入剧本库；之后用户删改不再重复注入
    if (!d.crawlSeedVersion) {
      const haveIds = new Set(d.scenarios.map((s) => s.id));
      const haveSlugs = new Set(d.scenarios.map((s) => s && s.source && s.source.moduleSlug).filter(Boolean));
      for (const sc of SEED_SCENARIOS) {
        if (haveIds.has(sc.id) || haveSlugs.has(sc.slug)) continue;
        d.scenarios.push(clone(sc));
      }
      d.crawlSeedVersion = 1;
    }
    d.characters = Array.isArray(d.characters) && d.characters.length ? d.characters : [clone(BUILTIN_CHARACTER)];
    d.games = Array.isArray(d.games) ? d.games : [];
    d.profile = d.profile && typeof d.profile === 'object' ? d.profile : { name: '调查员' };
    if (!d.profile.playerId) d.profile.playerId = require('node:crypto').randomUUID();
    d.roomArchives = Array.isArray(d.roomArchives) ? d.roomArchives.slice(0, 20) : [];
    return d;
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Store, DEFAULT_SETTINGS, clone };
