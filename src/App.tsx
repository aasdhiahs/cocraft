import { useEffect, useRef, useState } from 'react';
import type { Page, UpdateState } from './api';
import { call, onUpdateState } from './api';
import { Icon } from './components/Icon';
import Home from './pages/Home';
import Library from './pages/Library';
import Workshop from './pages/Workshop';
import Characters from './pages/Characters';
import Settings from './pages/Settings';
import Play from './pages/Play';
import Multiplayer from './pages/Multiplayer';

const NAV: { page: Page; label: string; icon: string }[] = [
  { page: 'home', label: '首页', icon: 'home' },
  { page: 'library', label: '剧本库', icon: 'book' },
  { page: 'workshop', label: '剧本工坊', icon: 'quill' },
  { page: 'characters', label: '角色卡', icon: 'user' },
  { page: 'multi', label: '联机', icon: 'users' },
  { page: 'settings', label: '设置', icon: 'gear' },
];

export default function App() {
  const [route, setRoute] = useState<{ page: Page; param: string }>({ page: 'home', param: '' });
  const [updateBar, setUpdateBar] = useState<UpdateState | null>(null);
  const notifiedRef = useRef<Set<string>>(new Set());

  const nav = (page: Page, param = '') => setRoute({ page, param });

  useEffect(() => {
    (window as any).__cocraftNav = nav;
  }, []);

  // 发现新版本：本次运行只提醒一次；用户点「稍后」后同一版本不再提醒
  useEffect(() => {
    const off = onUpdateState((s) => {
      if (!s || s.status !== 'available' || !s.notify || !s.latestVersion) return;
      if (notifiedRef.current.has(s.latestVersion)) return;
      notifiedRef.current.add(s.latestVersion);
      setUpdateBar(s);
    });
    return () => { if (typeof off === 'function') off(); };
  }, []);

  const dismissUpdate = async () => {
    setUpdateBar(null);
    try { await call('update:dismiss'); } catch (_) { /* ignore */ }
  };

  const isPlay = route.page === 'play';

  return (
    <div className={'app' + (isPlay ? ' app-play' : '')}>
      {!isPlay && (
        <aside className="sidebar">
          <button className="brand" onClick={() => nav('home')} title="回到首页">
            <div className="brand-mark">C</div>
            <div className="brand-text">
              <div className="brand-name">CoCraft</div>
              <div className="brand-sub">AI 守密人跑团台</div>
            </div>
          </button>
          <nav className="nav">
            {NAV.map((n) => (
              <button key={n.page} className={'nav-item' + (route.page === n.page ? ' active' : '')} onClick={() => nav(n.page)}>
                <Icon name={n.icon} size={17} />
                <span>{n.label}</span>
              </button>
            ))}
          </nav>
        </aside>
      )}
      <main className="main">
        {route.page === 'home' && <Home nav={nav} />}
        {route.page === 'library' && <Library nav={nav} />}
        {route.page === 'workshop' && <Workshop initialId={route.param} />}
        {route.page === 'characters' && <Characters />}
        {route.page === 'multi' && <Multiplayer nav={nav} />}
        {route.page === 'settings' && <Settings />}
        {route.page === 'play' && <Play gameId={route.param} nav={nav} />}
      </main>
      {updateBar && (
        <div className="update-toast" role="status">
          <span>发现新版本 v{updateBar.latestVersion}</span>
          <button
            className="btn sm primary"
            onClick={() => { nav('settings'); setUpdateBar(null); }}
          >查看</button>
          <button className="btn sm ghost" onClick={dismissUpdate}>稍后</button>
        </div>
      )}
    </div>
  );
}
