import { create } from "zustand";
import { api, type LlmList, type LlmModel } from "@/lib/api";

type S = { list: LlmList | null; error: string | null; load: () => Promise<void>; put: (l: LlmList) => void };
export const useModels = create<S>((set) => ({
  list: null, error: null,
  load: async () => {
    try { set({ list: await api.llm(), error: null }); } catch (e) { set({ error: (e as Error).message }); }
  },
  put: (list) => set({ list }),
}));
/** 用户在这里选过的模型；没选过或已删掉就用默认的 */
export function pickModel(list: LlmList | null, chosen: string | null | undefined): LlmModel | null {
  const ms = list?.models ?? [];
  return ms.find((m) => m.id === chosen) ?? ms.find((m) => m.id === list?.default) ?? ms[0] ?? null;
}
/** 粗略估算 token：中文一字约一个，其余约四个字符一个 */
export function tokens(s: string) {
  let cjk = 0;
  for (const c of s) if (c.charCodeAt(0) > 0x2e80) cjk++;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}
export const openSettings = (tab = "llm") => window.dispatchEvent(new CustomEvent("open-accounts", { detail: tab }));
