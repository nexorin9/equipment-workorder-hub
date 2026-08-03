import type { Space } from '../api';
import { Link } from 'react-router-dom';

const STATE_LABEL: Record<Space['state'], string> = {
  pending: '待派工',
  in_progress: '进行中',
  blocked: '阻塞',
  awaiting_human: '待确认',
  handed_off: '已接管',
  completed: '已完成',
  archived: '已归档',
};

const STATE_CLASS: Record<Space['state'], string> = {
  pending: 'woh-badge woh-badge--neutral',
  in_progress: 'woh-badge woh-badge--primary',
  blocked: 'woh-badge woh-badge--danger',
  awaiting_human: 'woh-badge woh-badge--warn',
  handed_off: 'woh-badge woh-badge--accent',
  completed: 'woh-badge woh-badge--ok',
  archived: 'woh-badge woh-badge--muted',
};

const PRIORITY_LABEL = {
  urgent: '紧急',
  high: '高',
  normal: '普通',
  low: '低',
} as const;

export interface SpaceCardProps {
  space: Space;
}

export function SpaceCard({ space }: SpaceCardProps) {
  const lastStep = space.last_step_at ? new Date(space.last_step_at).toLocaleString('zh-CN') : '—';
  return (
    <article className="woh-space-card" data-state={space.state} aria-label={`空间 ${space.space_id}`}>
      <header className="woh-space-card-header">
        <span className={STATE_CLASS[space.state]}>{STATE_LABEL[space.state]}</span>
        {space.priority && (
          <span className={space.priority === 'urgent' ? 'woh-badge woh-badge--danger' : 'woh-badge woh-badge--neutral'}>
            {PRIORITY_LABEL[space.priority]}
          </span>
        )}
        {space.safety_class === 'A' && (
          <span className="woh-badge woh-badge--danger" title="A 类高风险：须班长人工确认">
            A 类
          </span>
        )}
        <h3 className="woh-space-card-title">
          <Link to={`/spaces/${encodeURIComponent(space.space_id)}`}>{space.workorder_id}</Link>
        </h3>
      </header>
      <dl className="woh-space-card-meta">
        <div>
          <dt>空间</dt>
          <dd>{space.space_id}</dd>
        </div>
        <div>
          <dt>设备</dt>
          <dd>{space.equipment_id}</dd>
        </div>
        {space.engineer_id && (
          <div>
            <dt>负责人</dt>
            <dd>{space.engineer_id}</dd>
          </div>
        )}
        <div>
          <dt>当前步骤</dt>
          <dd>{space.current_step || '—'}</dd>
        </div>
        <div>
          <dt>最近更新</dt>
          <dd>{lastStep}</dd>
        </div>
      </dl>
    </article>
  );
}

export default SpaceCard;
