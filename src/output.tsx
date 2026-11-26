// 输出文件夹：首次设置、打开、修改
import { useEffect } from "react";
import { Zh } from "@/components/zh";
import { create } from "zustand";
import { FolderCog, FolderOpen, FolderOutput } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { api, type OutputSettings } from "@/lib/api";
import { useStore } from "@/lib/store";

type S = OutputSettings & { loaded: boolean; open: boolean; busy: boolean; error: string | null };
const useOutput = create<S>(() => ({ dir: null, suggested: "", loaded: false, open: false, busy: false, error: null }));
const set = useOutput.setState;
const say = (notice: string) => useStore.setState({ notice });

async function change(f: () => Promise<OutputSettings | null>) {
  set({ busy: true, error: null });
  try {
    const r = await f();
    if (r) { set({ ...r, open: false }); say("输出文件夹已设置"); }
  } catch (e) {
    set({ error: (e as Error).message });
  } finally {
    set({ busy: false });
  }
}

/** 路径只在文件夹之间断行 */
const folds = (s: string) => s.split(/(?<=[\\/])/).map((x, i) => <span key={i} className="inline-block max-w-full">{x}</span>);
export function OutputButtons() {
  return (
    <>
      <Button size="icon-sm" variant="ghost" aria-label="打开输出文件夹" title="打开输出文件夹" onClick={() => api.openOutput().catch((e) => { say((e as Error).message); set({ open: true }); })}><FolderOpen /></Button>
      <Button size="icon-sm" variant="ghost" aria-label="修改输出文件夹" title="修改输出文件夹" onClick={() => set({ open: true, error: null })}><FolderCog /></Button>
    </>
  );
}

export function OutputDialog() {
  const { dir, suggested, loaded, open, busy, error } = useOutput();
  useEffect(() => { api.settings().then((r) => set({ ...r, loaded: true }), (e) => say((e as Error).message)); }, []);
  const first = loaded && !dir; // 没设置过必须先设
  const day = new Date().toLocaleDateString("sv-SE").replaceAll("-", "");
  const sep = (dir ?? suggested).includes("/") ? "/" : "\\";
  return (
    <Dialog open={first || open} onOpenChange={(o) => !o && !first && !busy && set({ open: false })}>
      <DialogPopup className="max-w-lg" showCloseButton={!first && !busy}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FolderOutput className="size-5" />{first ? "先选一个输出文件夹" : "输出文件夹"}</DialogTitle>
          <DialogDescription>跑出来的图片、视频、音频会自动存到这里，按日期分开放。自己上传的素材不放进来。</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-2 text-sm">
            <Zh className="text-muted-foreground text-xs">{first ? "默认位置" : "当前位置"}</Zh>
            <p className="select-text break-all rounded-lg border bg-muted px-3 py-2">{folds(dir ?? suggested)}</p>
            <p className="break-all text-muted-foreground text-xs">今天生成的会在 {folds(`${dir ?? suggested}${sep}${day}${sep}`)}</p>
            {!first && <Zh className="text-muted-foreground text-xs">换文件夹只影响之后生成的，已经存好的不会移动。</Zh>}
            {error && <Zh role="alert" className="text-destructive-foreground">{error}</Zh>}
          </div>
        </DialogPanel>
        <DialogFooter>
          {first ? <>
            <Button variant="outline" loading={busy} onClick={() => void change(api.pickOutput)}>选其他文件夹</Button>
            <Button loading={busy} onClick={() => void change(api.defaultOutput)}>用默认位置</Button>
          </> : <>
            <Button variant="ghost" disabled={busy} onClick={() => set({ open: false })}>取消</Button>
            <Button loading={busy} onClick={() => void change(api.pickOutput)}>换文件夹</Button>
          </>}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
