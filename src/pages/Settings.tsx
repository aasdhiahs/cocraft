import { useEffect, useState } from 'react';
import { call, errMsg, onUpdateState } from '../api';
import type { UpdateState } from '../api';
import { Icon } from '../components/Icon';

const PRESETS = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'Ollama 本地', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
  { label: 'LM Studio 本地', baseUrl: 'http://localhost:1234/v1', model: 'local-model' },
];

const SOURCE_TEXT: Record<string, string> = { builtin: '内置', settings: '自定义', env: '环境变量' };

const fmtSpeed = (n?: number) => {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB/s';
  return Math.max(1, Math.round(v / 1024)) + ' KB/s';
};

export default function Settings() {
  const [loaded, setLoaded] = useState<any>(null);
  const [info, setInfo] = useState<any>(null);
  const [form, setForm] = useState<any>({ baseUrl: '', model: '', apiKey: '', temperature: 0.8, narrativeScale: '标准', strictness: '按规则书', useAI: true, relayUrl: '', nickname: '调查员' });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [toast, setToast] = useState('');
  const [err, setErr] = useState('');

  const [upd, setUpd] = useState<UpdateState | null>(null);
  const [feedInput, setFeedInput] = useState('');
  const [feedSaving, setFeedSaving] = useState(false);
  const [updBusy, setUpdBusy] = useState('');
  const [updErr, setUpdErr] = useState('');
  const [relayTest, setRelayTest] = useState<{ ok: boolean; msg: string } | null>(null);
  const [relayTesting, setRelayTesting] = useState(false);

  const applyLoaded = (s: any) => {
    setLoaded(s);
    setForm((prev: any) => ({
      ...prev,
      baseUrl: s.baseUrl || '', model: s.model || '', temperature: typeof s.temperature === 'number' ? s.temperature : 0.8,
      narrativeScale: s.narrativeScale || '标准', strictness: s.strictness || '按规则书', useAI: !!s.useAI, apiKey: '',
      relayUrl: s.relayUrl || '', nickname: s.nickname || '调查员',
    }));
  };

  useEffect(() => {
    (async () => {
      try {
        applyLoaded(await call('settings:get'));
        setInfo(await call('app:info'));
      } catch (e) { setErr(errMsg(e)); }
    })();
  }, []);

  // 更新状态：主进程唯一真相，经 update:state 推送
  useEffect(() => {
    let alive = true;
    call<UpdateState>('update:getState')
      .then((s) => {
        if (alive && s && s.status) { setUpd(s); setFeedInput(s.customFeedUrl || ''); }
      })
      .catch(() => { /* 更新模块不可用时保持空面板 */ });
    const off = onUpdateState((s) => { if (alive) setUpd(s); });
    return () => { alive = false; if (typeof off === 'function') off(); };
  }, []);

  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 3400); return () => clearTimeout(t); }, [toast]);

  const patch = (p: any) => setForm((prev: any) => ({ ...prev, ...p }));

  const save = async () => {
    setSaving(true); setErr('');
    try {
      const payload: any = {
        baseUrl: form.baseUrl, model: form.model, temperature: Number(form.temperature),
        narrativeScale: form.narrativeScale, strictness: form.strictness, useAI: form.useAI,
        relayUrl: form.relayUrl, nickname: form.nickname,
      };
      if (form.apiKey && String(form.apiKey).trim()) payload.apiKey = String(form.apiKey).trim();
      const s = await call('settings:save', payload);
      applyLoaded(s);
      setToast('设置已保存到本机');
    } catch (e) { setErr(errMsg(e)); }
    finally { setSaving(false); }
  };

  const test = async () => {
    setTesting(true); setTestResult(null);
    try {
      const r = await call('settings:test', { baseUrl: form.baseUrl, model: form.model, apiKey: form.apiKey || undefined });
      if (r.ok) setTestResult({ ok: true, msg: `连接成功 · 模型 ${r.model || form.model}${r.reply ? ' · 回复：「' + r.reply + '」' : ''}` });
      else setTestResult({ ok: false, msg: '连接失败：' + r.error });
    } catch (e) {
      setTestResult({ ok: false, msg: '连接失败：' + errMsg(e) });
    } finally { setTesting(false); }
  };

  const clearKey = async () => {
    if (!window.confirm('清除已保存的 API Key？清除后将退回离线模板守秘。')) return;
    try {
      const s = await call('settings:save', { clearKey: true });
      applyLoaded(s);
      setTestResult(null);
      setToast('已清除已保存的 API Key');
    } catch (e) { setErr(errMsg(e)); }
  };

  const testRelay = async () => {
    setRelayTesting(true); setRelayTest(null);
    try {
      const r = await call('settings:testRelay', form.relayUrl || '');
      setRelayTest(r.ok ? { ok: true, msg: r.message || '中继可用' } : { ok: false, msg: r.error || '连不上中继服务器' });
    } catch (e) { setRelayTest({ ok: false, msg: errMsg(e) }); }
    finally { setRelayTesting(false); }
  };

  const backup = async () => {
    try {
      const r = await call('app:backup');
      if (r && r.ok) setToast('备份已保存到：' + r.path);
    } catch (e) { setErr(errMsg(e)); }
  };

  /* ------------------------------ 更新操作 ------------------------------ */

  const runUpdate = async (label: string, fn: () => Promise<any>) => {
    setUpdErr(''); setUpdBusy(label);
    try { await fn(); } catch (e) { setUpdErr(errMsg(e)); }
    finally { setUpdBusy(''); }
  };

  const checkUpdate = () => runUpdate('check', () => call('update:check'));
  const downloadUpdate = () => runUpdate('download', () => call('update:download'));
  const installUpdate = () => runUpdate('install', () => call('update:install'));
  const dismissUpdate = () => runUpdate('dismiss', () => call('update:dismiss'));
  const openDownload = () => runUpdate('open', () => call('update:openDownload'));
  const retryUpdate = () => runUpdate('retry', () => call(upd && upd.errorKind === 'download' && upd.latestVersion ? 'update:download' : 'update:check'));

  const toggleAutoCheck = async (on: boolean) => {
    setUpdErr('');
    try {
      const s = await call('update:setAutoCheck', on);
      if (s && s.status) setUpd(s);
    } catch (e) { setUpdErr(errMsg(e)); }
  };

  const saveFeed = async (value: string) => {
    setFeedSaving(true); setUpdErr('');
    try {
      const s = await call('update:setFeed', value);
      if (s && s.status) setUpd(s);
      setFeedInput((s && s.customFeedUrl) || '');
      setToast(value ? '更新源已保存' : '已恢复内置更新源');
    } catch (e) { setUpdErr(errMsg(e)); }
    finally { setFeedSaving(false); }
  };

  const updPercent = Math.max(0, Math.min(100, Math.round(Number(upd && upd.percent) || 0)));

  return (
    <div className="page settings">
      <div className="page-head">
        <div>
          <h1 className="page-title"><Icon name="gear" size={22} /> 设置</h1>
          <p className="page-desc">接入任意 OpenAI 兼容接口即可启用 AI 守密人；不配置也能离线游玩。</p>
        </div>
      </div>

      {err && <div className="banner error">{err}</div>}
      {toast && <div className="banner ok">{toast}</div>}

      <section className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title"><Icon name="sparkle" /> AI 守密人（LLM）</div>
          </div>
          <div className={'ai-status' + (loaded && loaded.hasKey && loaded.useAI ? ' ok' : '')}>
            <span className="dot" />
            {loaded ? (loaded.hasKey ? (loaded.useAI ? `已就绪 · ${loaded.model}` : '已配置但已关闭') : '未配置 Key · 离线模板守秘') : '读取中…'}
          </div>
        </div>

        <div className="grid-2">
          <label className="field">
            <span className="field-label">接口地址（Base URL）</span>
            <input className="input" value={form.baseUrl} onChange={(e) => patch({ baseUrl: e.target.value })} placeholder="https://api.openai.com/v1" />
            <span className="field-hint">OpenAI 兼容的 /v1 地址；使用 OpenCode Go（https://opencode.ai/zen/go/v1）等网关时会自动附带 x-opencode-session 会话头，其它反代地址若提示 MissingSessionID 也会自动补头重试。</span>
          </label>
          <label className="field">
            <span className="field-label">模型名</span>
            <input className="input" value={form.model} onChange={(e) => patch({ model: e.target.value })} placeholder="gpt-4o-mini" />
          </label>
        </div>
        <div className="preset-row">
          {PRESETS.map((p) => (
            <button key={p.label} className="chip sm" onClick={() => patch({ baseUrl: p.baseUrl, model: p.model })}>{p.label}</button>
          ))}
        </div>

        <label className="field">
          <span className="field-label">API Key {loaded && loaded.hasKey && <span className="ok-text">（已保存：{loaded.apiKeyMasked}）</span>}</span>
          <input className="input" type="password" autoComplete="off" value={form.apiKey} onChange={(e) => patch({ apiKey: e.target.value })}
            placeholder={loaded && loaded.hasKey ? '已保存，留空则不修改；输入新值可替换' : '粘贴你的 API Key（sk-…）'} />
          <span className="field-hint">加密保存在本机，只用于模型请求。</span>
        </label>

        <div className="grid-3">
          <label className="field">
            <span className="field-label">叙事尺度</span>
            <select className="input" value={form.narrativeScale} onChange={(e) => patch({ narrativeScale: e.target.value })}>
              {['保守', '标准', '血腥'].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">检定严格度</span>
            <select className="input" value={form.strictness} onChange={(e) => patch({ strictness: e.target.value })}>
              {['按规则书', '宽松', '剧情优先'].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field-label">温度 {Number(form.temperature).toFixed(1)}</span>
            <input type="range" min={0} max={1.5} step={0.1} value={form.temperature} onChange={(e) => patch({ temperature: Number(e.target.value) })} />
          </label>
        </div>

        <label className="check-line">
          <input type="checkbox" checked={!!form.useAI} onChange={(e) => patch({ useAI: e.target.checked })} />
          启用 AI 守密人（关闭后所有回合都使用离线模板守秘）
        </label>

        <div className="settings-actions">
          <button className="btn primary" onClick={save} disabled={saving}><Icon name="save" /> {saving ? '保存中…' : '保存设置'}</button>
          <button className="btn" onClick={test} disabled={testing}><Icon name="refresh" /> {testing ? '正在测试…' : '测试连接'}</button>
          {loaded && loaded.hasKey && <button className="btn ghost danger" onClick={clearKey}><Icon name="trash" /> 清除已保存的 Key</button>}
        </div>
        {testResult && <div className={'banner ' + (testResult.ok ? 'ok' : 'error')}>{testResult.msg}</div>}
        <div className="notice-box"><b>离线可用：</b>没有 Key、断网或模型报错时自动退回离线模板守秘，规则与存档都在本地。</div>
      </section>

      <section className="panel">
        <div className="panel-title"><Icon name="lock" /> 数据与备份</div>
        <div className="kv-row"><span>数据目录</span><code>{info ? info.dataDir : '…'}</code></div>
        <div className="settings-actions">
          <button className="btn" onClick={() => call('app:openDataDir').catch(() => {})}>打开数据目录</button>
          <button className="btn" onClick={backup}><Icon name="save" /> 导出备份</button>
        </div>
      </section>

      <section className="panel">
        <div className="panel-title"><Icon name="users" /> 联机与中继</div>
        <div className="grid-2">
          <label className="field">
            <span className="field-label">中继服务器地址（可选，跨网络联机时使用）</span>
            <input className="input" value={form.relayUrl} onChange={(e) => patch({ relayUrl: e.target.value })} placeholder="ws://192.168.1.23:8799 或 wss://relay.example.com" spellCheck={false} />
            <span className="field-hint">留空则只使用房主本机直连模式。填写后记得点下方「保存设置」。</span>
          </label>
          <label className="field">
            <span className="field-label">联机昵称</span>
            <input className="input" maxLength={12} value={form.nickname} onChange={(e) => patch({ nickname: e.target.value })} placeholder="最多 12 字" />
          </label>
        </div>
        <div className="settings-actions">
          <button className="btn" onClick={testRelay} disabled={relayTesting}><Icon name="refresh" /> {relayTesting ? '正在测试…' : '测试中继'}</button>
        </div>
        {relayTest && <div className={'banner ' + (relayTest.ok ? 'ok' : 'error')}>{relayTest.msg}</div>}
      </section>

      <section className="panel update-panel">
        <div className="panel-head">
          <div>
            <div className="panel-title"><Icon name="refresh" /> 更新</div>
          </div>
          <div className={'ai-status' + (upd && upd.status === 'not-available' ? ' ok' : '')}>
            <span className="dot" />
            {upd ? `v${upd.currentVersion}${upd.portable ? ' · 便携版' : ''}` : '读取中…'}
          </div>
        </div>

        {updErr && <div className="banner error">{updErr}</div>}

        {upd && (
          <>
            <div className="update-status">
              {upd.status === 'idle' && <div className="update-line">尚未检查更新。</div>}
              {upd.status === 'checking' && <div className="update-line">正在检查…</div>}
              {upd.status === 'not-available' && <div className="update-line">已是最新版本。</div>}
              {upd.status === 'available' && (
                <div className="update-block">
                  <div className="update-line">
                    {upd.portable
                      ? `发现新版本 v${upd.latestVersion}（便携版请手动下载新包）`
                      : `发现新版本 v${upd.latestVersion}`}
                  </div>
                  {upd.releaseNotes && <pre className="update-notes">{upd.releaseNotes}</pre>}
                </div>
              )}
              {upd.status === 'downloading' && (
                <div className="update-block">
                  <div className="progress-line">
                    <span>下载中 {updPercent}%{fmtSpeed(upd.bytesPerSecond) ? ' · ' + fmtSpeed(upd.bytesPerSecond) : ''}</span>
                    <div className="progress-bar"><div className="progress-fill" style={{ width: updPercent + '%' }} /></div>
                  </div>
                  <div className="update-line">下载中，可继续游玩。</div>
                </div>
              )}
              {upd.status === 'downloaded' && (
                <div className="update-block">
                  <div className="update-line">新版本 v{upd.latestVersion} 已就绪。</div>
                  {!upd.canInstall && <div className="update-line">开发模式不执行安装。</div>}
                </div>
              )}
              {upd.status === 'error' && <div className="banner error">{upd.error || '更新暂时不可用，请稍后再试'}</div>}
            </div>

            <div className="settings-actions">
              <button className="btn primary" onClick={checkUpdate} disabled={!!updBusy || upd.status === 'checking' || upd.status === 'downloading'}>
                <Icon name="refresh" /> {upd.status === 'checking' ? '正在检查…' : '检查更新'}
              </button>
              {upd.status === 'available' && !upd.portable && (
                <button className="btn" onClick={downloadUpdate} disabled={!!updBusy}>立即下载</button>
              )}
              {upd.status === 'available' && upd.portable && (
                <button className="btn" onClick={openDownload} disabled={!!updBusy}>打开下载页</button>
              )}
              {upd.status === 'available' && (
                <button className="btn ghost" onClick={dismissUpdate} disabled={!!updBusy}>稍后</button>
              )}
              {upd.status === 'downloaded' && (
                <button className="btn primary" onClick={installUpdate} disabled={!upd.canInstall || !!updBusy}>重启并安装</button>
              )}
              {upd.status === 'error' && (
                <button className="btn" onClick={retryUpdate} disabled={!!updBusy}>重试</button>
              )}
            </div>

            <label className="check-line">
              <input type="checkbox" checked={upd.autoCheckUpdate !== false} onChange={(e) => toggleAutoCheck(e.target.checked)} />
              启动后自动检查更新（每 24 小时最多一次，发现新版本只提示，不会自动安装）
            </label>

            <label className="field">
              <span className="field-label">自定义更新源地址（留空使用内置地址）</span>
              <div className="update-feed-row">
                <input className="input" value={feedInput} onChange={(e) => setFeedInput(e.target.value)} placeholder="https://github.com/你的用户名/cocraft" spellCheck={false} />
                <button className="btn" onClick={() => saveFeed(feedInput.trim())} disabled={feedSaving}>保存更新源</button>
                {!!upd.customFeedUrl && <button className="btn ghost" onClick={() => saveFeed('')} disabled={feedSaving}>恢复内置</button>}
              </div>
              <span className="field-hint">可填 GitHub 仓库链接（如 https://github.com/用户名/仓库，自动使用最新 Release 的 latest.yml 与安装包），或任意 https:// 静态目录；仅本机测试允许 http://127.0.0.1 或 http://localhost。</span>
            </label>

            <div className="kv-row">
              <span>当前生效</span>
              <code>{upd.feedUrl}</code>
              <span>来源：{SOURCE_TEXT[upd.feedSource] || upd.feedSource}</span>
            </div>

            <div className="notice-box">
              当前版本未签名，Windows 安装时可能提示。更新包下载后按 latest.yml 的 sha512 校验，校验失败会取消本次更新；只有点击「重启并安装」才会安装新版本。
            </div>
          </>
        )}
      </section>

      <section className="panel">
        <div className="panel-title">关于 CoCraft</div>
        <div className="about-grid">
          <div>版本：<b>v{info ? info.version : '0.3.0'}</b></div>
          <div>Electron：<b>{info ? info.electron : '—'}</b></div>
          <div>运行方式：<b>{info && info.isPackaged ? '已打包桌面版' : '开发模式'}</b></div>
          <div>平台：<b>{info ? info.platform : 'win32'}</b></div>
        </div>
        <div className="notice-box">
          v0.3 为本地单人版并支持远程更新，联机模式后续加入。模组版权归原作者所有，本软件与 Chaosium 及克苏鲁公社无隶属关系。
        </div>
      </section>
    </div>
  );
}
