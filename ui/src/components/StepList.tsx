import type { SpaceDetail } from '../api';

export interface StepListProps {
  steps?: SpaceDetail['steps'];
}

export function StepList({ steps = [] }: StepListProps) {
  if (steps.length === 0) {
    return <div className="woh-empty woh-empty--compact">尚无工具调用记录。</div>;
  }

  return (
    <ol className="woh-step-list" aria-label="工具调用步骤">
      {steps.map((step) => (
        <li className="woh-step" key={`${step.seq}-${step.tool}-${step.at}`} data-testid="space-step">
          <div className="woh-step-index" aria-hidden="true">{step.seq}</div>
          <div className="woh-step-body">
            <header className="woh-step-header">
              <strong>{step.tool}</strong>
              <time dateTime={step.at}>{new Date(step.at).toLocaleString('zh-CN')}</time>
            </header>
            <p>{step.result_summary || '调用已记录，暂无返回摘要。'}</p>
            <div className="woh-step-meta">
              <span>操作人：{step.by || '系统'}</span>
              {step.status && <span>状态：{step.status}</span>}
              {step.error_code && <span className="woh-text-danger">错误：{step.error_code}</span>}
              {step.args_hash && <span className="woh-mono">参数摘要：{step.args_hash.slice(0, 12)}</span>}
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

export default StepList;
