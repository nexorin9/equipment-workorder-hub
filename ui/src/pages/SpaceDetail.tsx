import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type SpaceDetail, WohApiError } from '../api';
import { ConfirmationBanner } from '../components/ConfirmationBanner';
import { SpaceCard } from '../components/SpaceCard';
import { StepList } from '../components/StepList';

export function SpaceDetailPage() {
  const { id = '' } = useParams();
  const [space, setSpace] = useState<SpaceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyAction, setBusyAction] = useState('');
  const [engineerId, setEngineerId] = useState('');
  const [handoffReason, setHandoffReason] = useState('');
  const [handoffOperator, setHandoffOperator] = useState('');

  const refresh = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError('');
    try {
      const data = await api.getSpace(id);
      setSpace(data.space);
    } catch (err) {
      const e = err as WohApiError;
      setError(`加载空间失败：${e.code} ${e.message}`);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runAction = useCallback(async (name: string, action: () => Promise<unknown>) => {
    setBusyAction(name);
    setActionError('');
    try {
      await action();
      await refresh();
    } catch (err) {
      const e = err as WohApiError;
      setActionError(`${name}失败：${e.code} ${e.message}`);
    } finally {
      setBusyAction('');
    }
  }, [refresh]);

  if (loading && !space) return <section className="woh-page"><div className="woh-empty">正在加载空间…</div></section>;

  if (error && !space) {
    return (
      <section className="woh-page">
        <div className="woh-alert woh-alert--danger" role="alert">
          {error}
          <button type="button" onClick={() => void refresh()}>重试</button>
        </div>
      </section>
    );
  }

  if (!space) return <section className="woh-page"><div className="woh-empty">未找到空间。</div></section>;

  const canClaim = space.state === 'pending';
  const canComplete = ['in_progress', 'handed_off'].includes(space.state);
  const awaitingHuman = space.state === 'awaiting_human';

  return (
    <section className="woh-page" aria-label="空间详情">
      <header className="woh-page-header woh-row">
        <div>
          <Link className="woh-back-link" to="/spaces">← 返回在途空间</Link>
          <h1>工单空间详情</h1>
          <p className="woh-page-desc">查看当前责任人、工具调用栈与人工确认留痕。</p>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </header>

      {actionError && <div className="woh-alert woh-alert--danger" role="alert">{actionError}</div>}

      <ConfirmationBanner
        safetyClass={space.safety_class}
        state={space.state}
        reason={handoffReason}
        operator={handoffOperator}
        busy={busyAction === '接管'}
        onReasonChange={setHandoffReason}
        onOperatorChange={setHandoffOperator}
        onConfirm={() => runAction('接管', () => api.handOffSpace(space.space_id, handoffReason.trim(), handoffOperator.trim()))}
      />

      <div className="woh-detail-grid">
        <SpaceCard space={space} />
        <section className="woh-panel" aria-label="空间操作">
          <h2>空间操作</h2>
          <label>
            <span>工程师工号</span>
            <input
              aria-label="工程师工号"
              value={engineerId}
              onChange={(event) => setEngineerId(event.target.value)}
              placeholder="例：ENG-01"
              disabled={!canClaim}
            />
          </label>
          <div className="woh-action-grid">
            <button
              type="button"
              className="woh-btn-primary"
              disabled={!canClaim || !engineerId.trim() || Boolean(busyAction)}
              onClick={() => void runAction('认领', () => api.claimSpace(space.space_id, engineerId.trim()))}
            >
              {busyAction === '认领' ? '认领中…' : '认领工单'}
            </button>
            <button
              type="button"
              disabled={!canComplete || awaitingHuman || Boolean(busyAction)}
              onClick={() => void runAction('关单', () => api.completeSpace(space.space_id))}
            >
              {busyAction === '关单' ? '关单中…' : '完成并关单'}
            </button>
          </div>
          {awaitingHuman && <p className="woh-text-warn">A 类工单正在等待班组长接管，当前不可关单。</p>}
        </section>
      </div>

      <section className="woh-panel woh-panel--full" aria-label="工具调用栈">
        <header className="woh-row">
          <div>
            <h2>工具调用栈</h2>
            <p className="woh-page-desc">按顺序展示台账、历史、备件与 SOP 调用证据。</p>
          </div>
          <span className="woh-toolbar-count">共 {space.steps?.length ?? 0} 步</span>
        </header>
        <StepList steps={space.steps} />
      </section>
    </section>
  );
}

export default SpaceDetailPage;
