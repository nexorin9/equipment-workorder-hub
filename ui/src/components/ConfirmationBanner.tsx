import type { Space } from '../api';

export interface ConfirmationBannerProps {
  safetyClass?: Space['safety_class'];
  state: Space['state'];
  reason: string;
  operator: string;
  busy?: boolean;
  onReasonChange: (value: string) => void;
  onOperatorChange: (value: string) => void;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmationBanner({
  safetyClass,
  state,
  reason,
  operator,
  busy = false,
  onReasonChange,
  onOperatorChange,
  onConfirm,
}: ConfirmationBannerProps) {
  const mustConfirm = safetyClass === 'A' || state === 'awaiting_human';
  if (!mustConfirm) return null;

  const canTakeOver = state === 'awaiting_human';
  const completed = state === 'handed_off' || state === 'completed' || state === 'archived';

  return (
    <aside className="woh-confirmation" aria-label="A 类工单人工确认">
      <div>
        <span className="woh-badge woh-badge--danger">A 类强制确认</span>
        <h2>{completed ? '人工确认链已留痕' : '班组长接管后方可继续关单'}</h2>
        <p>请填写接管理由与操作人。系统只记录流程证据，不替代维修安全责任人签字。</p>
      </div>
      {canTakeOver && (
        <div className="woh-confirmation-form">
          <label>
            <span>接管理由 *</span>
            <textarea
              aria-label="接管理由"
              rows={2}
              value={reason}
              onChange={(event) => onReasonChange(event.target.value)}
              placeholder="例：高风险设备需班长复核隔离措施"
            />
          </label>
          <label>
            <span>操作人 *</span>
            <input
              aria-label="接管操作人"
              value={operator}
              onChange={(event) => onOperatorChange(event.target.value)}
              placeholder="班组长工号"
            />
          </label>
          <button
            type="button"
            className="woh-btn-danger"
            disabled={busy || !reason.trim() || !operator.trim()}
            onClick={() => void onConfirm()}
          >
            {busy ? '提交中…' : '确认接管'}
          </button>
        </div>
      )}
    </aside>
  );
}

export default ConfirmationBanner;
