import { load } from '../storage';
import { turnstileToken } from '../limits/client';
import type { SharedLink } from '../links';
import type { Expiry } from '../api';

// Project workspaces: real files on the server, a shell, and dev server previews.
export interface Template { id: string; name: string; group: string; description: string; dev: string; port?: number; open: string }
export interface WorkspaceInfo {
  id: string; template: Template; expiresAt: number; owner: boolean; running: boolean;
  previewUrl: string; // with {port} to fill in
  idleMinutes: number;
  /** A project lives at most this many days from today (extending stops there). */
  maxDays: number;
}
export interface DevInfo {
  autostart: boolean; command: string; defaultCommand: string;
  state: 'running' | 'stopped' | 'exited'; exitCode?: number;
}
export interface Entry { name: string; type: 'dir' | 'file' | 'link'; heavy?: boolean }
export interface FileData { size: number; binary: boolean; mtime: number; content: string | null }

/** The owner's key for a workspace: the link token kept by the browser that created it. */
export const workspaceToken = (id: string) => (load<SharedLink[]>('rv-links') ?? []).find(l => l.id === id)?.token;

export class ApiError extends Error {
  /** `limit`: which fair-sharing limit answered (rate, running, workspaces, queue, banned, flagged, databases…). */
  constructor(public status: number, message: string, public busy = false, public limit?: string) { super(message); }
}

async function req<T>(id: string | null, path: string, init: RequestInit = {}): Promise<T> {
  const token = id ? workspaceToken(id) : undefined;
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (token) headers['x-workspace-token'] = token;
  if (init.body && typeof init.body === 'string' && !headers['content-type']) headers['content-type'] = 'application/json';
  const res = await fetch('/api/workspaces' + path, { ...init, headers });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({ message: `The server returned ${res.status}.` }));
  if (res.status === 401) dispatchEvent(new Event('rv-unauthorized'));
  if (!res.ok) throw new ApiError(res.status, body.message ?? `The server returned ${res.status}.`, !!body.busy || res.status === 429, body.limit);
  return body as T;
}

const q = (path: string) => `?path=${encodeURIComponent(path)}`;

export const getTemplates = () => req<{ enabled: boolean; templates: Template[]; idleMinutes: number }>(null, '/templates');
// New projects and copies pass the Turnstile check when the server has it on.
const human = async (): Promise<Record<string, string>> => {
  const token = await turnstileToken();
  return token ? { 'x-turnstile-token': token } : {};
};
export const createWorkspace = async (template: string, expiresIn: Expiry) =>
  req<{ id: string; expiresAt: number; deleteToken: string }>(null, '', { method: 'POST', body: JSON.stringify({ template, expiresIn }), headers: await human() });
export const forkWorkspace = async (id: string, expiresIn: Expiry = '7d') =>
  req<{ id: string; expiresAt: number; deleteToken: string }>(id, `/${id}/fork`, { method: 'POST', body: JSON.stringify({ expiresIn }), headers: await human() });
export const getWorkspaceInfo = (id: string) => req<WorkspaceInfo>(id, `/${id}`);
/** A place in the waiting room: when every slot is taken, starting a workspace waits in line. */
export interface QueuePlace { position: number; waiting: number; etaSeconds: number }
export const workspaceAction = (id: string, action: 'start' | 'stop' | 'restart' | 'heartbeat', active = true) =>
  req<{ running: boolean; queued?: boolean; stoppedFor?: 'fuel'; message?: string } & Partial<QueuePlace>>(id, `/${id}/${action}`, { method: 'POST', headers: active ? {} : { 'x-rv-active': '0' } });
export const getQueuePlace = (id: string) => req<{ running: boolean; queued: boolean } & Partial<QueuePlace>>(id, `/${id}/queue`);
export const leaveQueue = (id: string) => req<{ left: boolean }>(id, `/${id}/queue`, { method: 'DELETE' });
export const deleteWorkspace = (id: string) => req<void>(id, `/${id}`, { method: 'DELETE' });
export const listDir = (id: string, path: string) => req<{ entries: Entry[]; truncated: boolean }>(id, `/${id}/tree${q(path)}`);
export const readFile = (id: string, path: string) => req<FileData>(id, `/${id}/file${q(path)}`);
export const writeFile = (id: string, path: string, content: string | Blob) =>
  req<{ mtime: number }>(id, `/${id}/file${q(path)}`, { method: 'PUT', body: content, headers: { 'content-type': 'application/octet-stream' } });
export const fsOp = (id: string, op: 'mkdir' | 'move' | 'delete', path: string, to?: string) =>
  req<{ ok: true }>(id, `/${id}/fs`, { method: 'POST', body: JSON.stringify({ op, path, ...(to !== undefined ? { to } : {}) }) });
export const zipUrl = (id: string, path = '') => `/api/workspaces/${id}/zip${q(path)}`;
export const rawUrl = (id: string, path: string) => `/api/workspaces/${id}/file${q(path)}&raw=1`;
export const terminalUrl = (id: string, cols: number, rows: number, view?: 'dev') => {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/api/workspaces/${id}/terminal?token=${encodeURIComponent(workspaceToken(id) ?? '')}&cols=${cols}&rows=${rows}${view ? `&view=${view}` : ''}`;
};
export const previewFor = (info: WorkspaceInfo, port: number) => info.previewUrl.replace('{port}', String(port));
export const extendWorkspace = (id: string, days: number) =>
  req<{ expiresAt: number; maxExpiresAt: number }>(id, `/${id}/extend`, { method: 'POST', body: JSON.stringify({ days }) });
/** Checks a recovery key (another browser's owner key) without storing anything. */
export const claimWorkspace = (id: string, key: string) =>
  req<{ id: string; expiresAt: number; template: { id: string; name: string } }>(null, `/${id}/claim`, { method: 'POST', body: JSON.stringify({ key }) });
export const getDev = (id: string) => req<DevInfo>(id, `/${id}/dev`);
export const saveDev = (id: string, s: { autostart: boolean; command: string }) =>
  req<{ autostart: boolean; command: string }>(id, `/${id}/dev`, { method: 'PUT', body: JSON.stringify(s) });
export const devAction = (id: string, action: 'start' | 'stop' | 'restart') =>
  req<Pick<DevInfo, 'state' | 'exitCode'>>(id, `/${id}/dev/${action}`, { method: 'POST' });
export const getPorts = (id: string) => req<{ running: boolean; ports: number[] }>(id, `/${id}/ports`);
