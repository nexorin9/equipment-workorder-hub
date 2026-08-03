// 在途空间 — 任务 27 完整接入:
// - GET /spaces 拉取列表(失败 → 错误条 + 重试)
// - SpaceCard 列表 + 状态徽章 + 跳转详情
// - EventSource('/api/events') 收到 space_state 推送后自动重拉(后端 src/api/routes-events.ts)
// - 状态过滤 + 手动刷新按钮 + 自动重连
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, Space, WohApiError } from '../api';
import { SpaceCard } from '../components/SpaceCard';

type StateFilter = 'all' | Space['state'];

const STATE_OPTIONS: Space['state'][] = [
  'pending',
  'in_progress',
  'awaiting_human',
  'handed_off',
  'blocked',
  'completed',
  'archived',
];

const STATE_LABEL: Record<Space['state'], string> = {
  pending: '待派工',
  in_progress: '进行中',
  blocked: '阻塞',
  awaiting_human: '待确认',
  handed_off: '已接管',
  completed: '已完成',
  archived: '已归档',
};

export function SpacesPage() {
  const [items, setItems] = useState<Space[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>('');
  const [filter, setFilter] = useState<StateFilter>('all');
  const [sseConnected, setSseConnected] = useState(false);
  const [lastEventAt, setLastEventAt] = useState<string>('');

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.listSpaces();
      setItems(data.spaces ?? []);
    } catch (err) {
      const e = err as WohApiError;
      setError(`加载空间失败: ${e.code} ${e.message}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // 实时刷新:监听 /api/events,任意推送触发 refetch
  useEffect(() => {
    let es: EventSource | null = null;
    let retryTimer: number | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      try {
        es = new EventSource('/api/events');
        es.onopen = () => setSseConnected(true);
        es.onerror = () => {
          setSseConnected(false);
          if (es) es.close();
          // 自动重连(指数退避,简单实现:3s 后再连)
          if (!closed && retryTimer == null) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              connect();
            }, 3000);
          }
        };
        const onPush = () => {
          setLastEventAt(new Date().toISOString());
          refresh();
        };
        es.addEventListener('space_state', onPush as EventListener);
        es.addEventListener('workorder', onPush as EventListener);
        es.addEventListener('ping', () => {
          // 心跳包,仅保持连接活跃
        });
      } catch {
        setSseConnected(false);
      }
    };
    connect();
    return () => {
      closed = true;
      if (retryTimer != null) window.clearTimeout(retryTimer);
      if (es) es.close();
    };
  }, [refresh]);

  const visible = useMemo(() => {
    const filtered = filter === 'all' ? items : items.filter((s) => s.state === filter);
    return [...filtered].sort((a, b) => {
      // 进行中 / 待确认 / 已接管 排前;其它后置
      const pri: Record<Space['state'], number> = {
        awaiting_human: 0,
        handed_off: 1,
        in_progress: 2,
        blocked: 3,
        pending: 4,
        completed: 5,
        archived: 6,
      };
      return pri[a.state] - pri[b.state];
    });
  }, [items, filter]);

  return (
    <section className="woh-page" aria-label="在途空间">
      <header className="woh-page-header woh-row">
        <div>
          <h1>在途空间</h1>
          <p className="woh-page-desc">并行运行的工作空间 + 实时状态徽章</p>
        </div>
        <div className="woh-row-actions">
          <span
            className={sseConnected ? 'woh-dot woh-dot--ok' : 'woh-dot woh-dot--muted'}
            title={sseConnected ? 'SSE 已连接' : 'SSE 未连接'}
            aria-label={sseConnected ? 'SSE 已连接' : 'SSE 未连接'}
          />
          {lastEventAt && (
            <span className="woh-page-desc">最近推送 {new Date(lastEventAt).toLocaleTimeString('zh-CN')}</span>
          )}
          <button type="button" onClick={refresh} disabled={loading}>
            {loading ? '刷新中…' : '手动刷新'}
          </button>
        </div>
      </header>

      {error && (
        <div className="woh-alert woh-alert--danger" role="alert">
          {error}
          <button type="button" onClick={refresh}>重试</button>
        </div>
      )}

      <div className="woh-toolbar" role="toolbar" aria-label="状态过滤">
        <label>
          状态
          <select value={filter} onChange={(e) => setFilter(e.target.value as StateFilter)}>
            <option value="all">全部</option>
            {STATE_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {STATE_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        <span className="woh-toolbar-count">共 {visible.length} / {items.length} 个</span>
      </div>

      {visible.length === 0 ? (
        <div className="woh-empty">暂无在途空间 — 等待工程师 claim 或工单事件。</div>
      ) : (
        <div className="woh-space-grid" data-testid="spaces-grid">
          {visible.map((space) => (
            <SpaceCard key={space.space_id} space={space} />
          ))}
        </div>
      )}
    </section>
  );
}

export default SpacesPage;
