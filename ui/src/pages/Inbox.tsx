// 工单收件箱 — 任务 27 完整接入:
// - GET /workorders 拉取列表(失败 → 错误条 + 重试按钮)
// - 新工单表单(POST /workorders,沿用 WohApiError 错误体)
// - 优先级过滤 + 时间倒序 / 优先级排序切换
// - EventSource('/api/events') 收到推送后自动重拉(由后端 src/api/routes-events.ts 推送)
import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { api, WohApiError, WorkorderEvent } from '../api';

type PriorityFilter = 'all' | WorkorderEvent['priority'];
type SortMode = 'time_desc' | 'priority_desc';

const PRIORITY_LABEL: Record<WorkorderEvent['priority'], string> = {
  urgent: '紧急',
  high: '高',
  normal: '普通',
  low: '低',
};

const PRIORITY_CLASS: Record<WorkorderEvent['priority'], string> = {
  urgent: 'woh-badge woh-badge--danger',
  high: 'woh-badge woh-badge--warn',
  normal: 'woh-badge woh-badge--neutral',
  low: 'woh-badge woh-badge--muted',
};

const PRIORITY_RANK: Record<WorkorderEvent['priority'], number> = {
  urgent: 4,
  high: 3,
  normal: 2,
  low: 1,
};

const PRIORITY_OPTIONS: WorkorderEvent['priority'][] = ['urgent', 'high', 'normal', 'low'];

const SOURCE_OPTIONS: WorkorderEvent['source'][] = ['wechat', 'phone', 'paper', 'patrol', 'his-export'];

function newEventId(): string {
  // 浏览器侧 event_id —— 形态与后端 src/adapters/inbox.ts 的 SHA256 输入一致
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function InboxPage() {
  const [items, setItems] = useState<WorkorderEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>('');
  const [filter, setFilter] = useState<PriorityFilter>('all');
  const [sort, setSort] = useState<SortMode>('time_desc');

  // 新工单表单状态
  const [showForm, setShowForm] = useState(false);
  const [formError, setFormError] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [draft, setDraft] = useState<{
    workorder_id: string;
    equipment_id: string;
    fault_text: string;
    priority: WorkorderEvent['priority'];
    reporter_dept: string;
    source: WorkorderEvent['source'];
  }>({
    workorder_id: '',
    equipment_id: '',
    fault_text: '',
    priority: 'normal',
    reporter_dept: '临床科室',
    source: 'phone',
  });

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.listWorkorders();
      setItems(data.workorders ?? []);
    } catch (err) {
      const e = err as WohApiError;
      setError(`加载工单失败: ${e.code} ${e.message}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // 实时刷新:后端 src/api/routes-events.ts 在 space 状态变化时推送
  useEffect(() => {
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/events');
      const onAny = () => {
        // 收到任意事件即拉一次列表(简单可靠;后端也会单独推 workorder 事件)
        refresh();
      };
      es.addEventListener('space_state', onAny as EventListener);
      es.addEventListener('workorder', onAny as EventListener);
      es.onerror = () => {
        // SSE 出错时静默;用户可手动刷新
      };
    } catch {
      // 浏览器不支持 EventSource → 不开实时,改用手动刷新
    }
    return () => {
      if (es) {
        es.close();
      }
    };
  }, [refresh]);

  const visible = useMemo(() => {
    const filtered = filter === 'all' ? items : items.filter((w) => w.priority === filter);
    const sorted = [...filtered];
    if (sort === 'time_desc') {
      sorted.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    } else {
      sorted.sort((a, b) => PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]);
    }
    return sorted;
  }, [items, filter, sort]);

  const onCreate = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      setFormError('');
      if (!draft.workorder_id.trim() || !draft.equipment_id.trim() || !draft.fault_text.trim()) {
        setFormError('工单号 / 设备编号 / 故障描述均为必填');
        return;
      }
      setSubmitting(true);
      try {
        await api.createWorkorder({
          event_id: newEventId(),
          workorder_id: draft.workorder_id.trim(),
          equipment_id: draft.equipment_id.trim(),
          fault_text: draft.fault_text.trim(),
          priority: draft.priority,
          reporter_dept: draft.reporter_dept.trim() || '临床科室',
          source: draft.source,
          created_at: new Date().toISOString(),
        });
        setDraft({
          workorder_id: '',
          equipment_id: '',
          fault_text: '',
          priority: 'normal',
          reporter_dept: '临床科室',
          source: 'phone',
        });
        setShowForm(false);
        await refresh();
      } catch (err) {
        const e = err as WohApiError;
        setFormError(`提交失败: ${e.code} ${e.message}`);
      } finally {
        setSubmitting(false);
      }
    },
    [draft, refresh],
  );

  return (
    <section className="woh-page" aria-label="工单收件箱">
      <header className="woh-page-header woh-row">
        <div>
          <h1>工单收件箱</h1>
          <p className="woh-page-desc">新报修 / 巡检发现 / 班长派单 — 来源:企微 / 电话 / 巡检 / HIS 导出</p>
        </div>
        <div className="woh-row-actions">
          <button type="button" onClick={refresh} disabled={loading}>
            {loading ? '刷新中…' : '手动刷新'}
          </button>
          <button type="button" className="woh-btn-primary" onClick={() => setShowForm((v) => !v)}>
            {showForm ? '收起表单' : '新建工单'}
          </button>
        </div>
      </header>

      {error && (
        <div className="woh-alert woh-alert--danger" role="alert">
          {error}
          <button type="button" onClick={refresh}>重试</button>
        </div>
      )}

      {showForm && (
        <form className="woh-form" onSubmit={onCreate} aria-label="新建工单">
          <div className="woh-form-grid">
            <label>
              <span>工单号 *</span>
              <input
                value={draft.workorder_id}
                onChange={(e) => setDraft({ ...draft, workorder_id: e.target.value })}
                placeholder="WO-2025-001"
                required
              />
            </label>
            <label>
              <span>设备编号 *</span>
              <input
                value={draft.equipment_id}
                onChange={(e) => setDraft({ ...draft, equipment_id: e.target.value })}
                placeholder="CT-001 / AC-3F / VAC-ED"
                required
              />
            </label>
            <label>
              <span>上报科室</span>
              <input
                value={draft.reporter_dept}
                onChange={(e) => setDraft({ ...draft, reporter_dept: e.target.value })}
              />
            </label>
            <label>
              <span>优先级</span>
              <select
                value={draft.priority}
                onChange={(e) => setDraft({ ...draft, priority: e.target.value as WorkorderEvent['priority'] })}
              >
                {PRIORITY_OPTIONS.map((p) => (
                  <option key={p} value={p}>
                    {PRIORITY_LABEL[p]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>来源</span>
              <select
                value={draft.source}
                onChange={(e) => setDraft({ ...draft, source: e.target.value as WorkorderEvent['source'] })}
              >
                {SOURCE_OPTIONS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="woh-form-wide">
              <span>故障描述 *</span>
              <textarea
                rows={2}
                value={draft.fault_text}
                onChange={(e) => setDraft({ ...draft, fault_text: e.target.value })}
                placeholder="例:CT-001 图像有伪影,扫描噪声升高"
                required
              />
            </label>
          </div>
          {formError && (
            <div className="woh-alert woh-alert--danger" role="alert">
              {formError}
            </div>
          )}
          <div className="woh-form-actions">
            <button type="button" onClick={() => setShowForm(false)}>取消</button>
            <button type="submit" className="woh-btn-primary" disabled={submitting}>
              {submitting ? '提交中…' : '提交工单'}
            </button>
          </div>
        </form>
      )}

      <div className="woh-toolbar" role="toolbar" aria-label="过滤与排序">
        <label>
          优先级
          <select value={filter} onChange={(e) => setFilter(e.target.value as PriorityFilter)}>
            <option value="all">全部</option>
            {PRIORITY_OPTIONS.map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABEL[p]}
              </option>
            ))}
          </select>
        </label>
        <label>
          排序
          <select value={sort} onChange={(e) => setSort(e.target.value as SortMode)}>
            <option value="time_desc">时间倒序</option>
            <option value="priority_desc">优先级</option>
          </select>
        </label>
        <span className="woh-toolbar-count">共 {visible.length} / {items.length} 条</span>
      </div>

      {visible.length === 0 ? (
        <div className="woh-empty">暂无工单 — 等待新报修或巡检事件。</div>
      ) : (
        <table className="woh-table" aria-label="工单列表">
          <thead>
            <tr>
              <th>工单号</th>
              <th>设备</th>
              <th>优先级</th>
              <th>来源</th>
              <th>上报科室</th>
              <th>时间</th>
              <th>描述</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((w) => (
              <tr key={w.event_id} data-testid="inbox-row">
                <td className="woh-mono">{w.workorder_id}</td>
                <td className="woh-mono">{w.equipment_id}</td>
                <td>
                  <span className={PRIORITY_CLASS[w.priority]}>{PRIORITY_LABEL[w.priority]}</span>
                </td>
                <td>{w.source}</td>
                <td>{w.reporter_dept}</td>
                <td>{new Date(w.created_at).toLocaleString('zh-CN')}</td>
                <td className="woh-cell-trunc">{w.fault_text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export default InboxPage;
