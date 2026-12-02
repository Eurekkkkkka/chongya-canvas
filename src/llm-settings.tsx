import { useEffect, useState } from "react";
import { Check, CircleAlert, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, type LlmForm, type LlmModel } from "@/lib/api";
import { useModels } from "@/chat/models";
import { cn } from "@/lib/utils";

const PRESETS: { name: string; baseUrl: string; model: string; hint?: string }[] = [
  { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { name: "豆包（火山方舟）", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "", hint: "模型名填方舟里的模型 ID 或接入点 ep-…" },
  { name: "通义千问", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  { name: "Kimi", baseUrl: "https://api.moonshot.cn/v1", model: "", hint: "模型名以月之暗面控制台为准" },
  { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "", hint: "模型名形如 厂商/模型" },
];
const CONTEXTS = [32, 64, 128, 256, 1000];
type Form = LlmForm & { id: string; hasKey?: boolean };
const blank = (): Form => ({ id: "m" + Math.random().toString(36).slice(2, 10), name: "", baseUrl: "", model: "", context: 64, key: "" });
const host = (u: string) => { try { return new URL(u).host; } catch { return u; } };

export function LlmSettings() {
  const list = useModels((s) => s.list), load = useModels((s) => s.load), put = useModels((s) => s.put);
  const [form, setForm] = useState<Form | null>(null);
  const [hint, setHint] = useState<string | undefined>();
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (list && !list.models.length && !form) setForm(blank()); }, [list, form]);
  const models = list?.models ?? [];

  const edit = (m?: LlmModel) => { setForm(m ? { ...m, key: "" } : blank()); setTest(null); setError(null); setHint(undefined); };
  const run = async (kind: "test" | "save") => {
    if (!form) return;
    setBusy(kind);
    setError(null);
    if (kind === "test") setTest(null);
    try {
      if (kind === "test") {
        const r = await api.testLlm({ ...form, id: models.some((m) => m.id === form.id) ? form.id : undefined });
        setTest({ ok: true, text: `可以用，${(r.ms / 1000).toFixed(1)} 秒回复${r.reply ? `“${r.reply}”` : ""}` });
      } else {
        put(await api.saveLlm(form.id, form));
        setForm(null);
      }
    } catch (e) {
      if (kind === "test") setTest({ ok: false, text: (e as Error).message });
      else setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const del = async (m: LlmModel) => {
    if (!confirm(`删除「${m.name}」？密钥也会一起清除`)) return;
    try { put(await api.deleteLlm(m.id)); } catch (e) { setError((e as Error).message); }
  };

  return (
    <div className="space-y-3">
      <div className="text-muted-foreground text-xs">用于优化提示词和 AI 助手。支持 OpenAI 兼容接口，密钥加密保存在这台电脑上，只发给你填的地址。</div>
      {models.length > 0 && (
        <div className="divide-y rounded-xl border">
          {models.map((m) => (
            <div key={m.id} className={cn("flex items-center gap-2 px-3 py-2", form?.id === m.id && "bg-accent/50")}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-sm"><span className="truncate font-medium">{m.name}</span>{list?.default === m.id && <Badge variant="secondary">默认</Badge>}{!m.hasKey && <Badge variant="warning">缺密钥</Badge>}</div>
                <div className="truncate text-muted-foreground text-xs">{m.model} · {host(m.baseUrl)} · {m.context}K 上下文</div>
              </div>
              {list?.default !== m.id && <Button size="icon-xs" variant="ghost" aria-label={`把${m.name}设为默认`} title="设为默认" onClick={() => void api.defaultLlm(m.id).then(put)}><Star /></Button>}
              <Button size="icon-xs" variant="ghost" aria-label={`编辑${m.name}`} title="编辑" onClick={() => edit(m)}><Pencil /></Button>
              <Button size="icon-xs" variant="ghost" aria-label={`删除${m.name}`} title="删除" onClick={() => void del(m)}><Trash2 /></Button>
            </div>
          ))}
        </div>
      )}
      {form ? (
        <div className="space-y-2.5 rounded-xl border p-3">
          {!models.some((m) => m.id === form.id) && (
            <div className="flex flex-wrap gap-1">
              {PRESETS.map((p) => <button key={p.name} type="button" className={cn("rounded-md border px-2 py-0.5 text-xs hover:bg-accent", form.baseUrl === p.baseUrl && "border-primary text-primary")} onClick={() => { setForm({ ...form, baseUrl: p.baseUrl, model: p.model || form.model, name: form.name || p.name }); setHint(p.hint); setTest(null); }}>{p.name}</button>)}
            </div>
          )}
          <label className="block space-y-1 text-sm"><span>Base URL</span><Input value={form.baseUrl} placeholder="https://api.deepseek.com/v1" onChange={(e) => { setForm({ ...form, baseUrl: e.target.value }); setTest(null); }} /></label>
          <label className="block space-y-1 text-sm"><span>API 密钥</span><Input type="password" autoComplete="off" value={form.key ?? ""} placeholder={form.hasKey ? "已保存，不改就留空" : "sk-…"} onChange={(e) => { setForm({ ...form, key: e.target.value }); setTest(null); }} /></label>
          <div className="grid grid-cols-[1fr_auto] gap-2">
            <label className="block space-y-1 text-sm"><span>模型</span><Input value={form.model} placeholder={hint ?? "例如 deepseek-chat"} onChange={(e) => { setForm({ ...form, model: e.target.value }); setTest(null); }} /></label>
            <label className="block space-y-1 text-sm"><span>上下文</span>
              <select aria-label="上下文长度" value={form.context ?? 64} onChange={(e) => setForm({ ...form, context: Number(e.target.value) })} className="h-9 rounded-lg border border-input bg-background px-2 text-sm outline-none sm:h-8">{CONTEXTS.map((c) => <option key={c} value={c}>{c >= 1000 ? "1M" : `${c}K`}</option>)}</select>
            </label>
          </div>
          {hint && <div className="text-muted-foreground text-xs">{hint}</div>}
          <label className="block space-y-1 text-sm"><span>显示名称 <span className="text-muted-foreground text-xs">可不填</span></span><Input value={form.name ?? ""} maxLength={40} placeholder={form.model || "例如 DeepSeek"} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          {test && <div role="status" className={cn("flex items-start gap-1.5 text-sm", test.ok ? "text-success-foreground" : "text-destructive-foreground")}>{test.ok ? <Check className="mt-0.5 size-4 shrink-0" /> : <CircleAlert className="mt-0.5 size-4 shrink-0" />}<span className="min-w-0 break-words">{test.text}</span></div>}
          {error && <div className="text-destructive-foreground text-sm">{error}</div>}
          <div className="flex gap-2">
            <Button size="sm" variant="outline" loading={busy === "test"} disabled={!!busy || !form.baseUrl.trim() || !form.model.trim() || (!form.key?.trim() && !form.hasKey)} onClick={() => void run("test")}>测试连通</Button>
            <span className="flex-1" />
            {models.length > 0 && <Button size="sm" variant="ghost" onClick={() => setForm(null)}>取消</Button>}
            <Button size="sm" loading={busy === "save"} disabled={!!busy || !form.baseUrl.trim() || !form.model.trim() || (!form.key?.trim() && !form.hasKey)} onClick={() => void run("save")}>保存</Button>
          </div>
        </div>
      ) : <Button size="sm" variant="outline" onClick={() => edit()}><Plus />添加模型</Button>}
    </div>
  );
}
