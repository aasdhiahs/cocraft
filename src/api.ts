/** 渲染进程访问主进程的唯一入口（window.api 由 preload 白名单暴露） */

export type Page = 'home' | 'library' | 'workshop' | 'characters' | 'multi' | 'settings' | 'play';
export type Nav = (page: Page, param?: string) => void;

declare global {
  interface Window {
    api: {
      invoke: (channel: string, payload?: any) => Promise<any>;
      onModulesProgress: (cb: (p: { done: number; total: number; title: string }) => void) => () => void;
      onUpdateState: (cb: (s: UpdateState) => void) => () => void;
      platform: string;
    };
    __cocraftNav?: (page: Page, param?: string) => void;
    __cocraftRefreshPlay?: () => void;
  }
}

export const call = <T = any>(channel: string, payload?: any): Promise<T> => window.api.invoke(channel, payload);
export const onModulesProgress = (cb: (p: { done: number; total: number; title: string }) => void) => window.api.onModulesProgress(cb);
export const onUpdateState = (cb: (s: UpdateState) => void) => window.api.onUpdateState(cb);

export interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error';
  currentVersion: string;
  latestVersion?: string;
  releaseNotes?: string;
  releaseDate?: string;
  percent?: number;
  bytesPerSecond?: number;
  feedUrl: string;
  feedSource: 'env' | 'settings' | 'builtin';
  customFeedUrl?: string;
  autoCheckUpdate: boolean;
  portable: boolean;
  canInstall: boolean;
  checkedAt?: number;
  error?: string;
  errorKind?: '' | 'check' | 'download';
  message?: string;
  downloadUrl?: string;
  notify?: boolean;
  skipped?: boolean;
  skipReason?: string;
}

export const fmtTime = (ts?: number) => {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

export const errMsg = (e: any): string => {
  const raw = (e && e.message) || String(e || '未知错误');
  // Electron IPC 错误形如 "Error invoking remote method 'x': Error: 真实信息"
  const m = String(raw).match(/Error:\s*([^]*)$/);
  return (m ? m[1] : String(raw)).replace(/^Error:\s*/, '').trim();
};

export interface Derived {
  hpMax: number;
  mpMax: number;
  sanStart: number;
}

export function deriveLocal(a: { CON: number; SIZ: number; POW: number }): Derived {
  const hpMax = Math.max(1, Math.floor(((Number(a.CON) || 0) + (Number(a.SIZ) || 0)) / 10));
  const mpMax = Math.max(1, Math.floor((Number(a.POW) || 0) / 5));
  return { hpMax, mpMax, sanStart: Math.min(99, Math.max(0, Number(a.POW) || 0)) };
}

/** 把 "CoC 克苏鲁的呼唤7th" 简化为 "CoC 7th" */
export function shortRule(rule?: string): string {
  const r = String(rule || '');
  if (/7/.test(r) && /coc|克苏鲁/i.test(r)) return 'CoC 7th';
  return r || 'CoC';
}

export const LEVEL_TEXT: Record<string, string> = {
  critical: '大成功',
  extreme: '极难成功',
  hard: '困难成功',
  regular: '成功',
  fail: '失败',
  fumble: '大失败',
};

export const uid = (p = 'id') => `${p}_${Math.random().toString(36).slice(2, 10)}`;
