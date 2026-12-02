// 前端只和这一层打交道：桌面端走 Tauri 命令，浏览器开发时走本地 Node 服务，两边接口一致。
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { DirectorRule } from "./shots";

export type PlatformId = "aigate" | "xiangong";
export type MediaType = "image" | "video" | "audio" | "text";
export type Instance = { id: string; name: string; state: string; gpu: string | null; region: string | null; imageId: string | null; pricePerHour: number | null; ssh?: { host: string; port: number | null; user: string; hasPassword: boolean } | null };
export type Overview = { balance: { amount: number | null; unit: string }; instances: Instance[]; canIdleStop: boolean };
export type ProItem = { kind: "demo" | "contact" | "preview"; type: MediaType; caption: string };
export type WorkflowInput = { key: string; type: MediaType; label: string; mask?: "required" | "optional"; optional?: boolean };
/** values[0] 是默认值；没写 kind 的是下拉 */
export type WorkflowOption = { key: string; label: string; values: string[]; kind?: "number" | "pad" | "size" | "search" | "text" | "layout" | "place"; min?: number; max?: number; step?: number; bg?: string; fg?: string; side?: number | null; note?: string | null };
export type Workflow = {
  id: string; name: string; category: string; inputs: WorkflowInput[]; output: MediaType; hasPrompt: boolean; promptDefault?: string; promptRequired?: boolean; reason?: string | null; help?: string; missing?: { models: string[]; nodes: string[] };
  status: "ready" | "adapting" | "unsupported" | "pro";
  pro?: { heading: string; items: ProItem[] };
  director?: DirectorRule;
  dynamic?: { type: MediaType; max: number; start: number; label: string; more?: { type: MediaType; max: number; label: string }[] };
  options?: WorkflowOption[];
};
export type TaskResult = { type: MediaType; name?: string; text?: string; label?: string | null };
/** ComfyUI 里走到第几个节点；max 是当前节点的步数，没有就是 0 */
export type Stage = { done: number; total: number; node: string | null; value: number; max: number };
export type Task = { id: string; status: "queued" | "running" | "done" | "cancelled" | "failed"; progress: number | null; stage?: Stage | null; ahead?: number; output: MediaType; results?: TaskResult[] | null; message?: string | null; warn?: string | null; demo?: boolean };
export type TaskInput = { clientTaskId: string; workflowId: string; inputs: Record<string, string>; masks: Record<string, string>; refs: { name: string; asset: string; type?: MediaType }[]; prompt: string; options: Record<string, string>; trims: Record<string, Record<string, number>>; shots?: { start?: string; end?: string; images: string[]; videos: string[]; audios: string[]; text: string; seconds: number }[] };
/** id 有值的是本软件提交的，可以终止 */
export type QueueItem = { key: string; id: string | null; title: string | null; output: MediaType | null; status: "running" | "queued" };
export type OutputSettings = { dir: string | null; suggested: string };
export type OutputItem = { id: string; name: string; type: MediaType; label?: string | null; title?: string | null; workflow: string; at: number; file?: string | null };
export type Connection = { connected: boolean; lost?: boolean; key?: string; name?: string; workflows?: number; info?: { gpu: string | null; vramGB: number | null; comfy: string | null; image?: string } };
export type ProjectMeta = { id: string; name: string; updatedAt: number; nodeCount: number; cover: string | null };
export type ProjectFile = { version: 1; name: string; nodes: unknown[]; edges: unknown[]; viewport: { x: number; y: number; k: number }; cover?: string | null };

export class ApiError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
export const desktop = isTauri();

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (desktop) {
    try {
      return await invoke<T>("api", { method, path, body: body ?? null });
    } catch (e) {
      const x = e as { code?: string; message?: string };
      throw new ApiError(x?.code ?? "UNKNOWN", x?.message ?? "请求失败");
    }
  }
  let r: Response;
  try {
    r = await fetch("/api" + path, { method, headers: { "x-canvas": "1", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError("OFFLINE", "本地服务没有运行");
  }
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(j?.code ?? "UNKNOWN", j?.message ?? "请求失败");
  return j as T;
}
async function upload(data: Blob, type: string): Promise<{ name: string; type: string }> {
  if (desktop) {
    try {
      return await invoke("put_asset", new Uint8Array(await data.arrayBuffer()), { headers: { "x-type": type } });
    } catch (e) {
      const x = e as { code?: string; message?: string };
      throw new ApiError(x?.code ?? "UNKNOWN", x?.message ?? "素材保存失败");
    }
  }
  const r = await fetch("/api/assets", { method: "POST", body: data, headers: { "x-canvas": "1", "content-type": type } });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(j?.code ?? "UNKNOWN", j?.message ?? "素材保存失败");
  return j;
}
/** 结果里只存素材文件名，显示时再换成地址 */
export function assetUrl(u: string | null): string | null {
  if (!u || u.startsWith("data:")) return u;
  const name = u.replace(/^\/api\/assets\//, "");
  return desktop ? `http://canvas.localhost/${name}` : `/api/assets/${name}`;
}
export const thumbUrl = (name: string) => (desktop ? `http://canvas.localhost/thumb/${name}` : `/api/assets/${name}`);
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    const x = e as { code?: string; message?: string };
    throw new ApiError(x?.code ?? "UNKNOWN", x?.message ?? "请求失败");
  }
}
/** 素材另存为，返回是否已保存 */
export async function saveAsset(asset: string, name: string): Promise<boolean> {
  if (desktop) return call<boolean>("save_asset", { asset, name });
  const a = document.createElement("a");
  a.href = assetUrl(asset)!;
  a.download = `${name}.${asset.split(".").pop()}`;
  a.click();
  return true;
}
/** 另存为：桌面端弹系统对话框，浏览器走下载。返回是否已保存 */
export async function saveAs(name: string, data: Uint8Array): Promise<boolean> {
  if (desktop) return invoke<boolean>("save_as", data, { headers: { "x-name": encodeURIComponent(name) } });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data as BlobPart]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}

const enc = encodeURIComponent;
export const api = {
  accounts: () => req<{ id: PlatformId; hasToken: boolean }[]>("GET", "/accounts"),
  saveToken: (p: PlatformId, token: string) => req("PUT", `/accounts/${p}/token`, { token }),
  clearToken: (p: PlatformId) => req("DELETE", `/accounts/${p}/token`),
  overview: (p: PlatformId) => req<Overview>("GET", `/accounts/${p}/overview`),
  instance: (p: PlatformId, id: string) => req<Instance>("GET", `/accounts/${p}/instances/${enc(id)}`),
  shutdown: (p: PlatformId, id: string) => req("POST", `/accounts/${p}/instances/${enc(id)}/shutdown`, { confirm: true }),
  release: (p: PlatformId, id: string) => req("POST", `/accounts/${p}/instances/${enc(id)}/release`, { confirm: true }),
  idleStop: (p: PlatformId, id: string) => req("POST", `/accounts/${p}/instances/${enc(id)}/idle-stop`, {}),
  connection: () => req<Connection>("GET", "/connection"),
  connect: (p: PlatformId, id: string) => req<Connection>("POST", `/accounts/${p}/instances/${enc(id)}/connect`, {}),
  forgetHost: (p: PlatformId, id: string) => req("DELETE", `/accounts/${p}/instances/${enc(id)}/host`),
  disconnect: () => req("DELETE", "/connection"),
  pro: (id: string, i: number, fresh = false) => req<{ name: string | null }>(fresh ? "POST" : "GET", `/pro/${enc(id)}/${i}`, fresh ? {} : undefined),
  refreshWorkflows: () => req<Connection>("POST", "/workflows/refresh", {}),
  workflows: () => req<{ source: string; workflows: Workflow[] }>("GET", "/workflows"),
  settings: () => req<OutputSettings>("GET", "/settings"),
  defaultOutput: () => req<OutputSettings>("POST", "/settings/default", {}),
  pickOutput: (): Promise<OutputSettings | null> => (desktop ? call("pick_output") : req<OutputSettings>("POST", "/settings/default", {})),
  openOutput: () => req("POST", "/settings/open", {}),
  openConsole: () => req("POST", "/open-console", {}),
  service: (ids: string[]) => req<{ id: string }>("POST", "/service", { ids }),
  outputs: () => req<OutputItem[]>("GET", "/outputs"),
  reveal: (id: string) => req("POST", `/outputs/${enc(id)}/reveal`, {}),
  values: (id: string, key: string) => req<string[]>("GET", `/values/${enc(id)}/${enc(key)}`),
  projects: () => req<ProjectMeta[]>("GET", "/projects"),
  createProject: (p: ProjectFile) => req<{ id: string }>("POST", "/projects", p),
  loadProject: (id: string) => req<ProjectFile>("GET", `/projects/${id}`),
  saveProject: (id: string, p: ProjectFile) => req("PUT", `/projects/${id}`, p),
  deleteProject: (id: string) => req("DELETE", `/projects/${id}`),
  upload: (f: Blob) => upload(f, f.type),
  queue: () => req<QueueItem[]>("GET", "/queue"),
  submit: (t: TaskInput) => req<Task>("POST", "/tasks", t),
  task: (id: string) => req<Task>("GET", `/tasks/${enc(id)}`),
  cancel: (id: string) => req<Task>("DELETE", `/tasks/${enc(id)}`),
};
