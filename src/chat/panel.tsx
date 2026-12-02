import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Check, History, Layers, Pencil, Plus, Settings2, Shrink, Sparkles, Square, Trash2, TriangleAlert, Wrench, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { contextOf, useChat, type Msg } from "./chat";
import { Markdown } from "./markdown";
import { openSettings, pickModel, useModels } from "./models";
import { listSkills, type SkillItem } from "./skills";
import { TOOL_NAME } from "./tools";
import { SkillManager } from "./skill-manager";
import { useWheelZoom } from "@/lib/zoom";

const EXAMPLES = [
  "看看画布上有什么，帮我整理一下",
  "帮我搭一个“文生图 → 图生视频”的流程，主题是雨夜霓虹街头的少女",
  "用分镜脚本技能，把“小猫第一次见到雪”拆成 4 个镜头",
  "给选中的节点写一段更好的提示词",
];
const when = (t: number) => {
  const d = new Date(t), days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : days === 1 ? "昨天" : d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
};
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));

export function ChatPanel() {
  const c = useChat();
  const models = useModels((s) => s.list), loadModels = useModels((s) => s.load);
  const [history, setHistory] = useState(false);
  useEffect(() => { void loadModels(); void c.loadList(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const model = pickModel(models, c.cur?.model ?? localStorage.getItem("chat.model"));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b px-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-sm">
          <span className="min-w-0 truncate text-muted-foreground">{history ? "历史会话" : c.cur?.messages.length ? c.cur.title : ""}</span>
          {c.busy && <Spinner className="size-3.5 shrink-0" />}
        </span>
        <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={c.busy} onClick={() => { c.fresh(); setHistory(false); }}><Plus />新对话</Button>
        <Button size="icon-sm" variant="ghost" aria-label="历史会话" title="历史会话" aria-pressed={history} className={cn(history && "bg-accent")} onClick={() => { setHistory(!history); void c.loadList(); }}><History /></Button>
      </div>
      {(history ? <Sessions onPick={() => setHistory(false)} /> : !models ? <div className="grid flex-1 place-items-center"><Spinner /></div> : !models.models.length ? <NoModel /> : <Thread modelId={model?.id ?? ""} />)}
    </div>
  );
}

function NoModel() {
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6 text-center">
      <div className="space-y-3">
        <Sparkles className="mx-auto size-6 text-primary" />
        <div className="space-y-1"><div className="font-medium text-sm">先接入一个语言模型</div><div className="text-balance text-muted-foreground text-xs">DeepSeek、豆包、通义、Kimi 等都可以。接入后，助手能帮你写提示词、拆分镜，还能直接在画布上加节点、连线、运行</div></div>
        <Button size="sm" onClick={() => openSettings()}>去接入</Button>
      </div>
    </div>
  );
}

function Sessions({ onPick }: { onPick: () => void }) {
  const c = useChat();
  const [edit, setEdit] = useState<string | null>(null);
  const [name, setName] = useState("");
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="space-y-0.5 px-2 pb-2">
        {!c.list.length && <div className="py-10 text-center text-muted-foreground text-xs">还没有历史会话</div>}
        {c.list.map((s) => (
          <div key={s.id} className={cn("group flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-accent", c.cur?.id === s.id && "bg-accent")}>
            {edit === s.id ? (
              <input autoFocus aria-label="会话名称" value={name} maxLength={40} className="min-w-0 flex-1 rounded border bg-background px-1.5 py-0.5 text-sm outline-none" onChange={(e) => setName(e.target.value)} onBlur={() => setEdit(null)}
                onKeyDown={(e) => { if (e.key === "Enter") { if (c.cur?.id === s.id) c.rename(name); else void api.chat(s.id).then((v) => api.saveChat(s.id, { ...(v as object), title: name.trim() || s.title })).then(() => c.loadList()); setEdit(null); } if (e.key === "Escape") setEdit(null); }} />
            ) : (
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => { void c.open(s.id); onPick(); }} disabled={c.busy}>
                <div className="truncate text-sm">{s.title}</div>
                <div className="text-muted-foreground text-xs">{when(s.updatedAt)} · {s.count} 条</div>
              </button>
            )}
            <span className="flex opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
              <Button size="icon-xs" variant="ghost" aria-label="重命名" onClick={() => { setEdit(s.id); setName(s.title); }}><Pencil /></Button>
              <Button size="icon-xs" variant="ghost" aria-label="删除会话" onClick={() => confirm(`删除会话「${s.title}」？`) && void c.remove(s.id)}><Trash2 /></Button>
            </span>
          </div>
        ))}
      </div>
    </ScrollArea>
  );
}

function Thread({ modelId }: { modelId: string }) {
  const c = useChat(), models = useModels((s) => s.list);
  const box = useRef<HTMLDivElement>(null);
  const [showSum, setShowSum] = useState(false);
  // 聊天记录和输入框一起放大
  const wrap = useRef<HTMLDivElement>(null);
  const zoom = useWheelZoom("chat.zoom", wrap, "AI 助手");
  const msgs = c.cur?.messages ?? [];
  // 新内容来了就滚到底，用户往上翻着看时不打扰
  const stick = useRef(true);
  useEffect(() => {
    const el = box.current?.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs.length, c.live, c.status, c.confirm]);
  const onScroll = (e: React.UIEvent) => {
    const el = e.target as HTMLElement;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  };
  const items = (models?.models ?? []).map((m) => ({ value: m.id, label: m.name }));

  return (
    <div ref={wrap} className="flex min-h-0 flex-1 flex-col">
      <div ref={box} className="min-h-0 flex-1" onScrollCapture={onScroll}>
        <ScrollArea className="h-full">
          <div className="space-y-3 px-3 pt-2 pb-3 text-sm" style={{ zoom }}>
            {!msgs.length && (
              <div className="space-y-2 pt-2">
                <div className="text-muted-foreground text-xs">可以让我写提示词、拆分镜，也可以直接在画布上加节点、连线、运行。比如：</div>
                {EXAMPLES.map((e) => <button key={e} type="button" className="block w-full rounded-lg border px-2.5 py-1.5 text-left text-xs hover:bg-accent" onClick={() => void c.send(e, [])}>{e}</button>)}
              </div>
            )}
            {msgs.map((m, i) => (
              <div key={m.id}>
                {c.cur?.cut === i && c.cur.summary && (
                  <div className="my-2 space-y-1">
                    <button type="button" className="flex w-full items-center gap-2 text-muted-foreground text-xs" onClick={() => setShowSum(!showSum)}><span className="h-px flex-1 bg-border" />以上 {i} 条已压缩成摘要{showSum ? "（收起）" : "（查看）"}<span className="h-px flex-1 bg-border" /></button>
                    {showSum && <div className="rounded-lg bg-muted p-2 text-xs"><Markdown text={c.cur.summary} /></div>}
                  </div>
                )}
                <Bubble m={m} />
              </div>
            ))}
            {c.live && (c.live.text || c.live.think || c.live.tool) && (
              <div className="space-y-1.5">
                {c.live.think && !c.live.text && <div className="line-clamp-3 border-l-2 pl-2 text-muted-foreground text-xs">{c.live.think.slice(-300)}</div>}
                {c.live.text && <Markdown text={c.live.text} />}
                {c.live.tool && <div className="flex items-center gap-1.5 text-muted-foreground text-xs"><Spinner className="size-3" />准备{TOOL_NAME[c.live.tool] ?? c.live.tool}</div>}
              </div>
            )}
            {c.busy && !c.confirm && (c.status || !c.live?.text) && <div className="flex items-center gap-1.5 text-muted-foreground text-xs"><Spinner className="size-3" />{c.status ?? "思考中…"}</div>}
            {c.confirm && (
              <div className="space-y-2 rounded-xl border border-warning/40 bg-warning/8 p-3">
                <div className="flex items-center gap-1.5 font-medium"><TriangleAlert className="size-4 text-warning" />{c.confirm.title}</div>
                <ul className="space-y-0.5 text-xs">{c.confirm.items.map((x, j) => <li key={j}>• {x}</li>)}</ul>
                <div className="flex gap-2"><Button size="sm" onClick={() => c.confirm!.done(true)}>{c.confirm.yes}</Button><Button size="sm" variant="outline" onClick={() => c.confirm!.done(false)}>不要</Button></div>
              </div>
            )}
          </div>
        </ScrollArea>
      </div>
      <Composer modelId={modelId} items={items} zoom={zoom} />
    </div>
  );
}

function Bubble({ m }: { m: Msg }) {
  const focus = (id?: string) => id && useStore.getState().nodes.some((n) => n.id === id) && useStore.getState().set({ selected: [id], focus: id });
  if (m.role === "user") return (
    <div className="flex justify-end">
      <div className="max-w-[88%] space-y-1 rounded-2xl rounded-br-md bg-primary/10 px-3 py-2">
        {m.skills?.length ? <div className="flex flex-wrap gap-1">{m.skills.map((s) => <span key={s} className="inline-flex items-center gap-1 rounded-md bg-primary/15 px-1.5 py-0.5 text-primary text-xs"><Layers className="size-3" />{s}</span>)}</div> : null}
        <div className="select-text whitespace-pre-wrap break-words">{m.content}</div>
      </div>
    </div>
  );
  if (m.role === "tool") return (
    <button type="button" disabled={!m.node} onClick={() => focus(m.node)} className={cn("flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs", m.node && "hover:bg-accent", !m.ok && "border-warning/40 text-warning-foreground")}>
      {m.ok ? <Check className="size-3.5 shrink-0 text-success" /> : <Wrench className="size-3.5 shrink-0 text-warning" />}
      <span className="shrink-0 text-muted-foreground">{TOOL_NAME[m.name ?? ""] ?? m.name}</span>
      <span className="min-w-0 truncate">{m.brief}</span>
    </button>
  );
  if (m.error) return (
    <div className="space-y-1.5 rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-destructive-foreground text-xs">
      <div>{m.error}</div>
      {/语言模型|API 密钥|Base URL|模型名/.test(m.error) && <Button size="xs" variant="outline" onClick={() => openSettings()}>去检查模型设置</Button>}
    </div>
  );
  if (!m.content.trim() && !m.think) return null;
  return (
    <div className="select-text space-y-1.5">
      {m.think && <details className="text-muted-foreground text-xs"><summary className="cursor-pointer select-none">思考过程</summary><div className="mt-1 whitespace-pre-wrap border-l-2 pl-2">{m.think}</div></details>}
      {m.content.trim() && <Markdown text={m.content} />}
    </div>
  );
}

function Composer({ modelId, items, zoom }: { modelId: string; items: { value: string; label: string }[]; zoom: number }) {
  const c = useChat(), models = useModels((s) => s.list);
  const [text, setText] = useState("");
  const [attached, setAttached] = useState<string[]>([]);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [pick, setPick] = useState(false);
  const [hi, setHi] = useState(0);
  const [manage, setManage] = useState(false);
  const [ctx, setCtx] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const reload = () => void listSkills().then(setSkills);
  useEffect(reload, []);
  useEffect(() => {
    if (!c.cur || c.busy) return;
    const t = setTimeout(() => void contextOf(c.cur!).then(setCtx, () => {}), 300);
    return () => clearTimeout(t);
  }, [c.cur, c.busy]);
  const slash = /^\/(\S*)$/.exec(text);
  const open = pick || !!slash;
  const q = (slash?.[1] ?? "").toLowerCase();
  const hits = useMemo(() => skills.filter((s) => !attached.includes(s.name) && (s.name + s.description).toLowerCase().includes(q)), [skills, attached, q]);
  const choose = (s: SkillItem) => { setAttached([...attached, s.name]); setPick(false); if (slash) setText(""); ta.current?.focus(); };
  const send = () => {
    if (c.busy || (!text.trim() && !attached.length)) return;
    void c.send(text, attached);
    setText("");
    setAttached([]);
  };
  const limit = (pickModel(models, modelId)?.context ?? 64) * 1000;
  const active = c.cur?.skills ?? [];

  return (
    <div className="relative shrink-0 space-y-1.5 border-t p-2" style={{ zoom }}>
      {open && (
        <div className="absolute inset-x-2 bottom-full z-30 mb-1 overflow-hidden rounded-xl border bg-popover shadow-lg">
          <div className="flex items-center gap-2 border-b px-3 py-1.5 text-muted-foreground text-xs"><Layers className="size-3.5" /><span className="flex-1">选择技能</span><button type="button" aria-label="关闭" onClick={() => { setPick(false); if (slash) setText(""); }}><X className="size-3.5" /></button></div>
          <div className="max-h-56 overflow-y-auto p-1">
            {hits.map((s, i) => (
              <div key={s.id} className={cn("group flex items-center rounded-lg", i === hi && "bg-accent")} onMouseEnter={() => setHi(i)}>
                <button type="button" className="min-w-0 flex-1 px-2 py-1.5 text-left" onClick={() => choose(s)}>
                  <div className="flex items-center gap-1.5 text-sm">{s.title ?? s.name}{s.official ? <span className="rounded bg-info/10 px-1 text-[10px] text-info-foreground">官方</span> : s.builtin && <span className="rounded bg-muted px-1 text-muted-foreground text-[10px]">内置</span>}</div>
                  <div className="truncate text-muted-foreground text-xs">{s.summary ?? s.description}</div>
                </button>
              </div>
            ))}
            {!hits.length && <div className="px-2 py-3 text-center text-muted-foreground text-xs">没有匹配的技能</div>}
          </div>
          <div className="flex gap-1 border-t p-1">
            <Button size="xs" variant="ghost" onClick={() => { setManage(true); setPick(false); if (slash) setText(""); }}><Settings2 />管理技能（安装、卸载、新建）</Button>
          </div>
        </div>
      )}
      {(active.length > 0 || attached.length > 0) && (
        <div className="flex flex-wrap gap-1">
          {active.map((s) => <span key={s} title="本会话已启用" className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-primary text-xs"><Layers className="size-3" />{s}<button type="button" aria-label={`停用技能${s}`} disabled={c.busy} onClick={() => c.dropSkill(s)}><X className="size-3" /></button></span>)}
          {attached.map((s) => <span key={s} className="inline-flex items-center gap-1 rounded-md border border-primary/40 border-dashed px-1.5 py-0.5 text-primary text-xs"><Layers className="size-3" />{s}<button type="button" aria-label={`去掉技能${s}`} onClick={() => setAttached(attached.filter((x) => x !== s))}><X className="size-3" /></button></span>)}
        </div>
      )}
      <div className="rounded-xl border border-input bg-background focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24">
        <textarea
          ref={ta} aria-label="给 AI 助手发消息" rows={2} value={text} placeholder="说说想做什么，输入 / 选技能" className="field-sizing-content block max-h-40 min-h-12 w-full resize-none bg-transparent px-3 pt-2 text-sm outline-none placeholder:text-muted-foreground"
          onChange={(e) => { setText(e.target.value); setHi(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (open && hits.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); setHi((hi + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length); return; }
            if (open && e.key === "Enter" && hits[hi]) { e.preventDefault(); choose(hits[hi]); return; }
            if (open && e.key === "Escape") { setPick(false); if (slash) setText(""); return; }
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
          }}
        />
        <div className="flex items-center gap-1 px-1.5 pb-1.5">
          <Button size="icon-xs" variant="ghost" aria-label="选择技能" title="技能" aria-pressed={open} onClick={() => { setPick(!pick); reload(); }}><Layers /></Button>
          {items.length > 1 ? (
            <Select items={items} value={modelId} onValueChange={(v) => c.setModel(String(v))}>
              <SelectTrigger size="sm" aria-label="选择模型" className="h-6 min-h-6 w-auto min-w-0 max-w-32 border-none bg-transparent px-1.5 text-xs shadow-none"><SelectValue /></SelectTrigger>
              <SelectPopup>{items.map((i) => <SelectItem key={i.value} value={i.value}>{i.label}</SelectItem>)}</SelectPopup>
            </Select>
          ) : <span className="truncate px-1 text-muted-foreground text-xs">{items[0]?.label}</span>}
          <span className="flex-1" />
          {c.cur && ctx > 0 && (
            <button type="button" title={`上下文约 ${ctx} / ${limit} tokens，超过 75% 会自动压缩。点击手动压缩`} disabled={c.busy} onClick={() => void c.compact()} className={cn("flex items-center gap-0.5 rounded px-1 text-xs tabular-nums hover:bg-accent", ctx > limit * 0.6 ? "text-warning-foreground" : "text-muted-foreground")}>
              <Shrink className="size-3" />{k(ctx)}/{k(limit)}
            </button>
          )}
          {c.busy ? <Button size="icon-xs" variant="outline" aria-label="停止" title="停止" onClick={c.stop}><Square className="fill-current" /></Button>
            : <Button size="icon-xs" aria-label="发送" title="发送（Enter）" disabled={!text.trim() && !attached.length} onClick={send}><ArrowUp /></Button>}
        </div>
      </div>
      <SkillManager open={manage} onClose={() => setManage(false)} onChanged={reload} />
    </div>
  );
}
