// axios 实例 + X-API-Key 拦截器 + 错误统一处理
//
// - baseURL = '/api',在 Vite proxy / preview proxy 下转发到 Fastify(默认 http://127.0.0.1:8080)
// - X-API-Key 从 localStorage 读取,与后端 src/api/auth.ts(apiKeyAuth preHandler)对齐
// - WOH_AUTH_DISABLED=1 时(开发)可注入空 key 关闭鉴权,本地演示场景使用
import axios, { AxiosError, AxiosInstance, AxiosResponse } from 'axios';

const STORAGE_KEY = 'woh.apiKey';

export function getApiKey(): string {
  if (typeof window === 'undefined') return '';
  return window.localStorage.getItem(STORAGE_KEY) ?? '';
}

export function setApiKey(value: string): void {
  if (typeof window === 'undefined') return;
  if (!value) window.localStorage.removeItem(STORAGE_KEY);
  else window.localStorage.setItem(STORAGE_KEY, value);
}

// 统一错误体形状(对齐 src/api/server.ts setErrorHandler 与 src/runtime/errors.ts)
export interface WohErrorBody {
  ok: false;
  error_code?: string;
  error?: string;
}

export class WohApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: unknown;

  constructor(status: number, code: string, message: string, detail?: unknown) {
    super(message);
    this.name = 'WohApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function extractError(err: unknown): WohApiError {
  if (err instanceof WohApiError) return err;
  const ax = err as AxiosError<WohErrorBody>;
  if (ax && ax.isAxiosError) {
    const status = ax.response?.status ?? 0;
    const body = ax.response?.data;
    if (body && body.ok === false) {
      return new WohApiError(status, body.error_code ?? 'WOH_OPERATION_FAILED', body.error ?? ax.message, body);
    }
    return new WohApiError(status, 'WOH_OPERATION_FAILED', ax.message ?? 'request failed', body);
  }
  const e = err as Error;
  return new WohApiError(0, 'WOH_OPERATION_FAILED', e?.message ?? 'unknown error', err);
}

const instance: AxiosInstance = axios.create({
  baseURL: '/api',
  timeout: 15_000,
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  },
});

instance.interceptors.request.use((config) => {
  const key = getApiKey();
  if (key) {
    config.headers.set('X-API-Key', key);
  }
  return config;
});

instance.interceptors.response.use(
  (resp: AxiosResponse) => resp,
  (err) => Promise.reject(extractError(err)),
);

export interface WorkorderEvent {
  event_id: string;
  workorder_id: string;
  equipment_id: string;
  fault_text: string;
  priority: 'urgent' | 'high' | 'normal' | 'low';
  reporter_dept: string;
  created_at: string;
  source: 'wechat' | 'phone' | 'paper' | 'patrol' | 'his-export';
}

export type SpaceState =
  | 'pending'
  | 'in_progress'
  | 'blocked'
  | 'awaiting_human'
  | 'handed_off'
  | 'completed'
  | 'archived';

export interface Space {
  space_id: string;
  workorder_id: string;
  equipment_id: string;
  state: SpaceState;
  engineer_id?: string;
  state_sequence?: string[];
  last_step_at?: string;
  safety_class?: 'A' | 'B' | 'C';
  priority?: WorkorderEvent['priority'];
  current_step?: string;
  blocked_reason?: string;
  created_at?: string;
  updated_at?: string;
}

export interface SpaceStep {
  seq: number;
  tool: string;
  args_hash: string;
  result_summary: string;
  at: string;
  by: string;
  status?: string;
  error_code?: string;
}

export interface SpaceDetail extends Space {
  steps?: SpaceStep[];
  human_actions?: Array<{
    action: string;
    actor: string;
    reason: string;
    at: string;
  }>;
}

export interface LearningRecord {
  id: string | number;
  equipment_id?: string | null;
  equipment_class: string;
  title: string;
  version: number;
  source_sha256: string;
  approved_by?: string | null;
  created_at?: string;
}

export interface LearningUpload {
  equipment_id?: string;
  equipment_class: string;
  title: string;
  content: string;
  source_sha256: string;
}

type SpaceWire = Omit<Partial<Space>, 'state'> & {
  space_id: string;
  workorder_id: string;
  equipment_id: string;
  state?: SpaceState;
  status?: SpaceState;
};

type SpaceStepWire = Partial<SpaceStep> & {
  seq: number;
  tool: string;
  created_at?: string;
  actor?: string;
  result_hash?: string;
};

function normalizeSpace(raw: SpaceWire): Space {
  return {
    ...raw,
    state: raw.state ?? raw.status ?? 'pending',
    last_step_at: raw.last_step_at ?? raw.updated_at,
  };
}

function normalizeStep(raw: SpaceStepWire): SpaceStep {
  return {
    seq: raw.seq,
    tool: raw.tool,
    args_hash: raw.args_hash ?? '',
    result_summary: raw.result_summary ?? raw.result_hash ?? '',
    at: raw.at ?? raw.created_at ?? new Date(0).toISOString(),
    by: raw.by ?? raw.actor ?? 'system',
    status: raw.status,
    error_code: raw.error_code,
  };
}

export const api = {
  listWorkorders: () => instance.get<{ workorders: WorkorderEvent[] }>('/workorders').then((r) => r.data),
  getWorkorder: (id: string) => instance.get<{ workorder: WorkorderEvent }>(`/workorders/${encodeURIComponent(id)}`).then((r) => r.data),
  createWorkorder: (payload: WorkorderEvent) =>
    instance
      .post<{ ok: true; space_id: string; deduped?: boolean }>('/workorders', payload)
      .then((r) => r.data),
  listSpaces: () =>
    instance.get<{ spaces: SpaceWire[] }>('/spaces').then((r) => ({ ...r.data, spaces: r.data.spaces.map(normalizeSpace) })),
  getSpace: (id: string) =>
    instance
      .get<{ space: SpaceWire; steps?: SpaceStepWire[]; human_actions?: SpaceDetail['human_actions'] }>(
        `/spaces/${encodeURIComponent(id)}`,
      )
      .then((r) => ({
        space: {
          ...normalizeSpace(r.data.space),
          steps: (r.data.steps ?? []).map(normalizeStep),
          human_actions: r.data.human_actions ?? [],
        } as SpaceDetail,
      })),
  claimSpace: (id: string, engineerId: string) =>
    instance.post<{ ok: true }>(`/spaces/${encodeURIComponent(id)}/claim`, { engineer_id: engineerId }).then((r) => r.data),
  completeSpace: (id: string) =>
    instance.post<{ ok: true }>(`/spaces/${encodeURIComponent(id)}/complete`).then((r) => r.data),
  handOffSpace: (id: string, reason: string, by: string) =>
    instance.post<{ ok: true }>(`/spaces/${encodeURIComponent(id)}/handOff`, { reason, by }).then((r) => r.data),
  replaySpace: (id: string) =>
    instance.post<{ ok: true; sequence: string[] }>(`/spaces/${encodeURIComponent(id)}/replay`).then((r) => r.data),
  listLearnings: () => instance.get<{ learnings: LearningRecord[] }>('/learnings').then((r) => r.data),
  uploadLearning: (payload: LearningUpload) =>
    instance.post<{ id: string | number; approved: boolean }>('/learnings', payload).then((r) => r.data),
  approveLearning: (id: string, approvedBy: string) =>
    instance
      .put<{ id: string; approved: true; approved_by: string }>(`/learnings/${encodeURIComponent(id)}/approve`, {
        approved_by: approvedBy,
      })
      .then((r) => r.data),
  getAudit: (spaceId: string) =>
    instance.get<{ audit: unknown }>(`/audit/${encodeURIComponent(spaceId)}`).then((r) => r.data),
  exportAudit: (spaceId: string, format: 'json' | 'csv') =>
    instance
      .get<string>(`/audit/${encodeURIComponent(spaceId)}/export`, { params: { format }, responseType: 'text' })
      .then((r) => r.data),
  health: () => instance.get<unknown>('/health', { baseURL: '/' }).then((r) => r.data),
  ready: () => instance.get<unknown>('/ready', { baseURL: '/' }).then((r) => r.data),
};

export default api;