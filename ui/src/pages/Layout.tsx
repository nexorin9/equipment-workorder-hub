import { Link, Outlet, useLocation } from 'react-router-dom';
import { setApiKey, getApiKey, WohApiError } from '../api';
import { useState } from 'react';

const NAV = [
  { to: '/inbox', label: '工单收件箱' },
  { to: '/spaces', label: '在途空间' },
  { to: '/learnings', label: '经验条目' },
];

// Layout 提供侧边栏 + API Key 输入框 + <Outlet />。
// 顶部 API Key 输入会让操作员在浏览器本地填写后保存到 localStorage,
// 由 src/api.ts 的 axios 请求拦截器自动加 X-API-Key 头(对应后端 apiKeyAuth preHandler)
export function Layout() {
  const location = useLocation();
  const [key, setKey] = useState<string>(() => getApiKey());
  const [savedHint, setSavedHint] = useState<string>('');

  function onSave() {
    setApiKey(key.trim());
    setSavedHint('已保存');
    window.setTimeout(() => setSavedHint(''), 1500);
  }

  return (
    <div className="woh-shell">
      <header className="woh-topbar">
        <div className="woh-brand">
          <span className="woh-brand-mark">WOH</span>
          <span className="woh-brand-name">后勤工单中枢</span>
        </div>
        <nav className="woh-nav" aria-label="主导航">
          {NAV.map((item) => {
            const active = location.pathname.startsWith(item.to);
            return (
              <Link key={item.to} to={item.to} className={active ? 'woh-nav-link is-active' : 'woh-nav-link'}>
                {item.label}
              </Link>
            );
          })}
        </nav>
        <div className="woh-apikey">
          <label htmlFor="woh-apikey-input">API Key</label>
          <input
            id="woh-apikey-input"
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="WOH_API_KEY"
            autoComplete="off"
          />
          <button type="button" onClick={onSave}>
            保存
          </button>
          {savedHint && <span className="woh-apikey-hint">{savedHint}</span>}
        </div>
      </header>
      <main className="woh-main">
        <Outlet />
      </main>
      <footer className="woh-footer">
        <span>WOH · Work Order Hub · 仅围绕已授权院内资产做维保流程辅助</span>
      </footer>
    </div>
  );
}

// 让外部错误对象能在 Layout 渲染时复用同一类型导出(避免循环依赖,仅 re-export)
export type { WohApiError };
export default Layout;