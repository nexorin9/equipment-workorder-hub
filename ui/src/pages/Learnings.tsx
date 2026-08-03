import { FormEvent, useCallback, useEffect, useState } from 'react';
import { api, type LearningRecord, WohApiError } from '../api';

const SHA256_RE = /^[a-f0-9]{64}$/i;

export function LearningsPage() {
  const [items, setItems] = useState<LearningRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [approver, setApprover] = useState('');
  const [busyId, setBusyId] = useState<string>('');
  const [draft, setDraft] = useState({
    equipment_class: '',
    equipment_id: '',
    title: '',
    content: '',
    source_sha256: '',
  });

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.listLearnings();
      setItems(data.learnings ?? []);
    } catch (err) {
      const e = err as WohApiError;
      setError(`加载经验失败：${e.code} ${e.message}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const validateDraft = () => {
    if (!draft.equipment_class.trim() || !draft.title.trim() || !draft.content.trim()) {
      return '设备类别、标题与经验正文均为必填';
    }
    if (!SHA256_RE.test(draft.source_sha256.trim())) {
      return '来源摘要必须是 64 位十六进制 SHA-256';
    }
    return '';
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const validation = validateDraft();
    if (validation) {
      setFeedback(validation);
      return;
    }
    setBusyId('upload');
    setFeedback('');
    try {
      await api.uploadLearning({
        equipment_class: draft.equipment_class.trim(),
        equipment_id: draft.equipment_id.trim() || undefined,
        title: draft.title.trim(),
        content: draft.content.trim(),
        source_sha256: draft.source_sha256.trim().toLowerCase(),
      });
      setDraft({ equipment_class: '', equipment_id: '', title: '', content: '', source_sha256: '' });
      setFeedback('校验通过，经验版本已上传，等待采纳。');
      await refresh();
    } catch (err) {
      const e = err as WohApiError;
      setFeedback(`上传失败：${e.code} ${e.message}`);
    } finally {
      setBusyId('');
    }
  };

  const approve = async (id: string | number) => {
    if (!approver.trim()) {
      setFeedback('请先填写采纳人，再执行版本采纳。');
      return;
    }
    setBusyId(String(id));
    setFeedback('');
    try {
      await api.approveLearning(String(id), approver.trim());
      setFeedback(`经验 #${id} 已由 ${approver.trim()} 采纳。`);
      await refresh();
    } catch (err) {
      const e = err as WohApiError;
      setFeedback(`采纳失败：${e.code} ${e.message}`);
    } finally {
      setBusyId('');
    }
  };

  return (
    <section className="woh-page" aria-label="经验条目">
      <header className="woh-page-header woh-row">
        <div>
          <h1>设备经验库</h1>
          <p className="woh-page-desc">上传经过摘要校验的 SOP / 排查经验，由班组长明确采纳后进入工单空间。</p>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={loading}>{loading ? '刷新中…' : '刷新'}</button>
      </header>

      {error && <div className="woh-alert woh-alert--danger" role="alert">{error}</div>}
      {feedback && <div className="woh-alert woh-alert--info" role="status">{feedback}</div>}

      <form className="woh-form" aria-label="上传经验" onSubmit={submit}>
        <h2>上传经验版本</h2>
        <div className="woh-form-grid">
          <label>
            <span>设备类别 *</span>
            <input aria-label="设备类别" value={draft.equipment_class} onChange={(e) => setDraft({ ...draft, equipment_class: e.target.value })} placeholder="ct / ac / vacuum" />
          </label>
          <label>
            <span>设备编号（可选）</span>
            <input aria-label="经验设备编号" value={draft.equipment_id} onChange={(e) => setDraft({ ...draft, equipment_id: e.target.value })} placeholder="&lt;EXAMPLE_EQUIPMENT&gt;" />
          </label>
          <label className="woh-form-wide">
            <span>标题 *</span>
            <input aria-label="经验标题" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder="伪影排查前的安全隔离清单" />
          </label>
          <label className="woh-form-wide">
            <span>经验正文 *</span>
            <textarea aria-label="经验正文" rows={4} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} />
          </label>
          <label className="woh-form-wide">
            <span>来源 SHA-256 *</span>
            <input className="woh-mono" aria-label="来源 SHA-256" value={draft.source_sha256} onChange={(e) => setDraft({ ...draft, source_sha256: e.target.value })} placeholder="64 位十六进制摘要" />
          </label>
        </div>
        <div className="woh-form-actions">
          <button type="submit" className="woh-btn-primary" disabled={busyId === 'upload'}>{busyId === 'upload' ? '上传中…' : '校验并上传'}</button>
        </div>
      </form>

      <div className="woh-toolbar" role="toolbar" aria-label="经验采纳操作">
        <label>
          采纳人
          <input aria-label="采纳人" value={approver} onChange={(event) => setApprover(event.target.value)} placeholder="班组长工号" />
        </label>
        <span className="woh-toolbar-count">共 {items.length} 条经验</span>
      </div>

      {items.length === 0 ? (
        <div className="woh-empty">暂无经验版本。</div>
      ) : (
        <table className="woh-table" aria-label="经验版本列表">
          <thead>
            <tr><th>类别</th><th>标题</th><th>版本</th><th>来源摘要</th><th>采纳状态</th><th>操作</th></tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={String(item.id)} data-testid="learning-row">
                <td className="woh-mono">{item.equipment_class}</td>
                <td>{item.title}</td>
                <td>v{item.version}</td>
                <td className="woh-mono">{item.source_sha256.slice(0, 12)}…</td>
                <td>{item.approved_by ? <span className="woh-badge woh-badge--ok">{item.approved_by} 已采纳</span> : <span className="woh-badge woh-badge--warn">待采纳</span>}</td>
                <td>
                  <button type="button" disabled={Boolean(item.approved_by) || Boolean(busyId)} onClick={() => void approve(item.id)}>
                    {busyId === String(item.id) ? '采纳中…' : '采纳'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export default LearningsPage;
