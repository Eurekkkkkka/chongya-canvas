import { useCallback, useEffect, useRef, useState } from "react";
import { Zh } from "@/components/zh";
import { Download, Ellipsis, FolderInput, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { api, assetUrl, type ProjectMeta } from "@/lib/api";
import { exportProject, importProject } from "@/lib/archive";
import { useStore } from "@/lib/store";
import { VersionLine } from "@/update";

const when = (t: number) => {
  const d = new Date(t), days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5);
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return days === 0 ? `今天 ${hm}` : days === 1 ? `昨天 ${hm}` : d.toLocaleDateString("zh-CN", { month: "long", day: "numeric" });
};

export function Home() {
  const open = useStore((s) => s.open);
  const say = (notice: string) => useStore.setState({ notice });
  const [list, setList] = useState<ProjectMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rename, setRename] = useState<ProjectMeta | null>(null);
  const [name, setName] = useState("");
  const [del, setDel] = useState<ProjectMeta | null>(null);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const refresh = useCallback(() => api.projects().then((l) => { setList(l); setError(null); }, (e) => setError((e as Error).message)), []);
  useEffect(() => void refresh(), [refresh]);
  const guard = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try { await f(); } catch (e) { say((e as Error).message); } finally { setBusy(false); }
  };
  const create = () => guard(async () => {
    const used = new Set(list?.map((p) => p.name));
    let i = 1;
    while (used.has(`漫剧项目 ${i}`)) i++;
    await open((await api.createProject({ version: 1, name: `漫剧项目 ${i}`, nodes: [], edges: [], viewport: { x: 60, y: 40, k: 1 } })).id);
  });
  const doRename = (e: React.FormEvent) => {
    e.preventDefault();
    const p = rename!, n = name.trim();
    if (!n) return;
    void guard(async () => {
      await api.saveProject(p.id, { ...(await api.loadProject(p.id)), name: n });
      setRename(null);
      await refresh();
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl px-8 pt-10">
        <div className="flex flex-wrap items-end gap-3 pb-6">
          <div className="flex-1">
            <h1 className="font-semibold text-2xl">我的项目</h1>
            <Zh className="text-muted-foreground text-sm">项目和素材都存在这台电脑上</Zh>
          </div>
          <Button variant="outline" loading={busy} onClick={() => file.current?.click()}><FolderInput />导入</Button>
          <Button loading={busy} onClick={() => void create()}><Plus />新建项目</Button>
          <input ref={file} hidden type="file" accept=".zip" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void guard(async () => { await importProject(f); await refresh(); say("已导入"); }); }} />
        </div>
        {error && <div className="space-y-3 rounded-xl border p-6 text-center"><Zh className="text-destructive-foreground text-sm">{error}</Zh><Button size="sm" variant="outline" onClick={() => void refresh()}>重试</Button></div>}
        {list && !list.length && (
          <button type="button" className="grid w-full place-items-center gap-2 rounded-2xl border border-dashed py-20 text-center hover:bg-accent" onClick={() => void create()}>
            <Sparkles className="size-7 text-muted-foreground" />
            <span className="font-medium">新建第一个漫剧项目</span>
            <span className="text-muted-foreground text-sm">角色图、多视角、镜头视频，都在一张画布上完成</span>
          </button>
        )}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          {list?.map((p) => (
            <div key={p.id} className="lift group relative overflow-hidden rounded-2xl border bg-card">
              <button type="button" className="block w-full text-left outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => void guard(() => open(p.id))}>
                <div className="aspect-[16/10] bg-muted">{p.cover ? <img src={assetUrl(p.cover)!} alt="" className="size-full object-cover" /> : <div className="canvas-dots size-full" />}</div>
                <div className="p-3 pr-11"><div className="truncate font-medium text-sm">{p.name}</div><div className="text-muted-foreground text-xs">{when(p.updatedAt)} · {p.nodeCount} 个节点</div></div>
              </button>
              <Menu>
                <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={`${p.name} 更多操作`} className="absolute right-2 bottom-2.5" />}><Ellipsis /></MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem onClick={() => { setRename(p); setName(p.name); }}><Pencil />重命名</MenuItem>
                  <MenuItem onClick={() => void guard(async () => { if (await exportProject(await api.loadProject(p.id))) say("已导出"); })}><Download />导出</MenuItem>
                  <MenuSeparator />
                  <MenuItem variant="destructive" onClick={() => setDel(p)}><Trash2 />删除</MenuItem>
                </MenuPopup>
              </Menu>
            </div>
          ))}
        </div>
      </div>
      <VersionLine />
      <Dialog open={!!rename} onOpenChange={(o) => !o && setRename(null)}>
        <DialogPopup className="max-w-sm">
          <form onSubmit={doRename} className="contents">
            <DialogHeader><DialogTitle>重命名</DialogTitle></DialogHeader>
            <DialogPanel><Input aria-label="项目名称" autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></DialogPanel>
            <DialogFooter><Button type="button" variant="ghost" onClick={() => setRename(null)}>取消</Button><Button type="submit" disabled={!name.trim()} loading={busy}>保存</Button></DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
      <AlertDialog open={!!del} onOpenChange={(o) => !o && setDel(null)}>
        <AlertDialogPopup className="max-w-sm">
          <AlertDialogHeader><AlertDialogTitle>删除「{del?.name}」？</AlertDialogTitle><AlertDialogDescription>项目会移到本机的“已删除”文件夹，素材文件不删。</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><Button variant="ghost" onClick={() => setDel(null)}>取消</Button><Button variant="destructive" onClick={() => { const p = del!; setDel(null); void guard(async () => { await api.deleteProject(p.id); await refresh(); }); }}>删除</Button></AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
