// 技能管理：查看、安装（文件夹 / zip / md）、卸载、新建和编辑自己的技能。
import { useEffect, useRef, useState } from "react";
import { FileArchive, FolderOpen, FolderUp, Layers, Pencil, Plus, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { api, type Skill, type SkillMeta } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Markdown } from "./markdown";
import { install } from "./skills";

type Draft = { id?: string; name: string; description: string; content: string };
const say = (notice: string) => useStore.setState({ notice });

export function SkillManager({ open, onClose, onChanged }: { open: boolean; onClose: () => void; onChanged: () => void }) {
  const [list, setList] = useState<SkillMeta[] | null>(null);
  const [view, setView] = useState<Skill | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [drop, setDrop] = useState(false);
  const folder = useRef<HTMLInputElement>(null), file = useRef<HTMLInputElement>(null);
  const load = () => void api.skills().then(setList, (e) => say((e as Error).message));
  useEffect(() => { if (open) load(); else { setView(null); setDraft(null); } }, [open]);
  const changed = () => { load(); onChanged(); };

  const add = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    try {
      const names = await install(files);
      say(`已安装：${names.join("、")}`);
      changed();
    } catch (e) {
      say((e as Error).message);
    } finally {
      setBusy(false);
      if (folder.current) folder.current.value = "";
      if (file.current) file.current.value = "";
    }
  };
  const remove = async (s: SkillMeta) => {
    if (!confirm(`卸载技能「${s.name}」？它的文件夹会一起删掉`)) return;
    try { await api.deleteSkill(s.id); say(`已卸载「${s.name}」`); setView(null); changed(); } catch (e) { say((e as Error).message); }
  };
  const mine = list?.filter((s) => !s.builtin) ?? [], builtin = list?.filter((s) => s.builtin) ?? [];

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Layers className="size-4 text-primary" />技能</DialogTitle>
          <DialogDescription>技能是一份写好的做法，AI 助手觉得用得上会自己载入，聊天时输入 / 也能手动选。可以装别人分享的技能文件夹、zip 包或 .md 文件。</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <input ref={folder} type="file" hidden multiple {...{ webkitdirectory: "" }} onChange={(e) => void add([...(e.target.files ?? [])])} />
          <input ref={file} type="file" hidden multiple accept=".zip,.md,.markdown" onChange={(e) => void add([...(e.target.files ?? [])])} />
          <div className="mb-3 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => folder.current?.click()}><FolderUp />安装文件夹</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => file.current?.click()}><FileArchive />安装 zip / md</Button>
            <Button size="sm" variant="outline" onClick={() => setDraft({ name: "", description: "", content: "" })}><Plus />新建</Button>
            <span className="flex-1" />
            <Button size="sm" variant="ghost" onClick={() => api.openSkills().catch((e) => say((e as Error).message))}><FolderOpen />打开技能文件夹</Button>
          </div>
          <div
            className={cn("rounded-xl border", drop && "border-primary bg-primary/5")}
            onDragOver={(e) => { e.preventDefault(); setDrop(true); }} onDragLeave={() => setDrop(false)}
            onDrop={(e) => { e.preventDefault(); setDrop(false); void add([...e.dataTransfer.files]); }}
          >
            <ScrollArea className="h-80">
              {!list ? <div className="grid h-40 place-items-center"><Spinner /></div> : (
                <div className="divide-y">
                  <Group title="我装的" empty="还没有。把技能文件夹、zip 或 .md 拖到这里也能安装" items={mine} onView={(s) => void api.skill(s.id).then(setView)} onEdit={(s) => void api.skill(s.id).then((x) => setDraft({ id: x.id, name: x.name, description: x.description, content: x.content }))} onRemove={(s) => void remove(s)} />
                  <Group title="内置" items={builtin} onView={(s) => void api.skill(s.id).then(setView)} />
                </div>
              )}
            </ScrollArea>
          </div>
          {busy && <div className="mt-2 flex items-center gap-1.5 text-muted-foreground text-xs"><Spinner className="size-3" />正在安装…</div>}
        </DialogPanel>
        <SkillView skill={view} onClose={() => setView(null)} onRemove={(s) => void remove(s)} />
        <SkillEditor value={draft} onClose={() => setDraft(null)} onSaved={() => { setDraft(null); changed(); }} />
      </DialogPopup>
    </Dialog>
  );
}

function Group({ title, empty, items, onView, onEdit, onRemove }: { title: string; empty?: string; items: SkillMeta[]; onView: (s: SkillMeta) => void; onEdit?: (s: SkillMeta) => void; onRemove?: (s: SkillMeta) => void }) {
  return (
    <section className="p-1">
      <h3 className="px-2 pt-1.5 pb-1 text-muted-foreground text-xs">{title} {items.length}</h3>
      {!items.length && empty && <div className="px-2 pb-3 text-muted-foreground text-xs">{empty}</div>}
      {items.map((s) => (
        <div key={s.id} className="group flex items-center gap-1 rounded-lg hover:bg-accent">
          <button type="button" className="min-w-0 flex-1 px-2 py-1.5 text-left" onClick={() => onView(s)}>
            <div className="flex items-center gap-1.5 text-sm">
              <span className="truncate font-medium">{s.title ?? s.name}</span>{s.title && <span className="truncate text-muted-foreground text-xs">{s.name}</span>}
              {s.official ? <Badge variant="info">官方</Badge> : s.builtin ? <Badge variant="secondary">内置</Badge> : null}
              {s.files?.length ? <span className="text-muted-foreground text-xs">+{s.files.length} 个资料</span> : null}
            </div>
            <div className="line-clamp-2 text-muted-foreground text-xs">{s.summary ?? s.description}</div>
          </button>
          {onEdit && <Button size="icon-xs" variant="ghost" className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100" aria-label={`编辑${s.name}`} title="编辑" onClick={() => onEdit(s)}><Pencil /></Button>}
          {onRemove && <Button size="icon-xs" variant="ghost" className="mr-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100" aria-label={`卸载${s.name}`} title="卸载" onClick={() => onRemove(s)}><Trash2 /></Button>}
        </div>
      ))}
    </section>
  );
}

function SkillView({ skill, onClose, onRemove }: { skill: Skill | null; onClose: () => void; onRemove: (s: SkillMeta) => void }) {
  return (
    <Dialog open={!!skill} onOpenChange={(o) => !o && onClose()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">{skill?.title ?? skill?.name}{skill?.official ? <Badge variant="info">官方</Badge> : skill?.builtin ? <Badge variant="secondary">内置</Badge> : null}</DialogTitle>
          <DialogDescription>{skill?.summary ?? skill?.description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {skill?.files?.length ? <div className="mb-2 text-muted-foreground text-xs">附带资料（助手按需读取）：{skill.files.join("、")}</div> : null}
          <ScrollArea className="h-96 rounded-lg border"><div className="select-text p-3 text-sm">{skill && <Markdown text={skill.content} />}</div></ScrollArea>
        </DialogPanel>
        <DialogFooter>
          {skill && !skill.builtin && <Button variant="destructive-outline" className="mr-auto" onClick={() => onRemove(skill)}><Trash2 />卸载</Button>}
          <Button variant="ghost" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function SkillEditor({ value, onClose, onSaved }: { value: Draft | null; onClose: () => void; onSaved: (name: string) => void }) {
  const [f, setF] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setF(value); setError(null); }, [value]);
  const save = async () => {
    if (!f) return;
    setBusy(true);
    try { const r = await api.saveSkill(f); onSaved(r.id); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog open={!!value} onOpenChange={(o) => !o && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader><DialogTitle>{value?.id ? "编辑技能" : "新建技能"}</DialogTitle><DialogDescription>写清楚什么时候用、具体怎么做。助手靠“什么时候用”判断要不要载入。</DialogDescription></DialogHeader>
        {f && <DialogPanel className="space-y-3">
          <label className="block space-y-1 text-sm"><span>名字</span><Input value={f.name} maxLength={60} placeholder="例如：古风人物设定" onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label className="block space-y-1 text-sm"><span>什么时候用</span><Input value={f.description} maxLength={200} placeholder="一句话，助手靠它判断要不要载入" onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          <label className="block space-y-1 text-sm"><span>具体做法</span><textarea value={f.content} rows={10} placeholder={"1. 先问清楚……\n2. 提示词按这个结构写……\n3. 需要时在画布上……"} onChange={(e) => setF({ ...f, content: e.target.value })} className="block w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24" /></label>
          {error && <div className="text-destructive-foreground text-sm">{error}</div>}
        </DialogPanel>}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button loading={busy} disabled={!f?.name.trim() || !f?.content.trim()} onClick={() => void save()}>保存</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
