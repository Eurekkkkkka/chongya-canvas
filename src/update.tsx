import { useEffect, useState } from "react";
import { Zh, zh } from "@/components/zh";
import { create } from "zustand";
import { Channel, invoke } from "@tauri-apps/api/core";
import { ArrowUp, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { desktop } from "@/lib/api";
import { flush, isBusy, useStore } from "@/lib/store";

type Info = { version: string; notes: string | null; date: string | null };
type S = { info: Info | null; open: boolean; checking: boolean; progress: number | null; error: string | null };
const useUpdate = create<S>(() => ({ info: null, open: false, checking: false, progress: null, error: null }));
const set = useUpdate.setState;
const say = (notice: string) => useStore.setState({ notice });
const msg = (e: unknown) => (e as { message?: string })?.message ?? "检查更新失败";

/** 自动检查更新的开关，默认开；关了只在点“检查更新”时联网 */
export const autoUpdate = { get: () => localStorage.getItem("update.auto") !== "0", set: (on: boolean) => localStorage.setItem("update.auto", on ? "1" : "0") };
let first = true; // 每次打开软件只主动弹一次，之后只留右上角的按钮
/** quiet：启动时自动查，查不到不打扰 */
export async function checkUpdate(quiet: boolean) {
  if (!desktop || useUpdate.getState().checking || useUpdate.getState().progress !== null) return;
  set({ checking: true });
  try {
    const info = await invoke<Info | null>("update_check");
    set({ info, open: !!info && (!quiet || first), error: null });
    if (info) first = false;
    if (!quiet && !info) say("已经是最新版本");
  } catch (e) {
    if (!quiet) say(msg(e));
  } finally {
    set({ checking: false });
  }
}

async function install() {
  // 先存好再更新；存不下就不更新
  await flush();
  if (useStore.getState().saveState === "error") return set({ error: "项目还没保存成功，先不要更新" });
  set({ progress: 0, error: null });
  const progress = new Channel<number>();
  progress.onmessage = (p) => set({ progress: p });
  try {
    await invoke("update_install", { progress });
  } catch (e) {
    set({ progress: null, error: msg(e) });
  }
}

export function UpdateButton() {
  const info = useUpdate((s) => s.info);
  useEffect(() => {
    const auto = () => autoUpdate.get() && void checkUpdate(true);
    const a = setTimeout(auto, 1500);
    const b = setInterval(auto, 6 * 3600 * 1000);
    return () => { clearTimeout(a); clearInterval(b); };
  }, []);
  return (
    <>
      {info && <button type="button" className="update-pill" title={`有新版本 ${info.version}`} onClick={() => set({ open: true })}><ArrowUp className="size-3.5" strokeWidth={2.5} />更新</button>}
      <UpdateDialog />
    </>
  );
}

function UpdateDialog() {
  const { info, open, progress, error } = useUpdate();
  const running = useStore((s) => s.nodes.filter(isBusy).length);
  const busy = progress !== null;
  return (
    <Dialog open={open && !!info} onOpenChange={(o) => !busy && set({ open: o })}>
      <DialogPopup className="max-w-lg" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Sparkles className="size-5 text-[#7a4dff]" />发现新版本 {info?.version}</DialogTitle>
          <DialogDescription>{info?.date ? `${info.date} 发布。` : ""}更新会关闭并重新打开软件，项目和素材不受影响。</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {info?.notes && <Notes text={info.notes} />}
          {busy && (
            <div className="space-y-1.5 pt-3" role="status">
              <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progress}%` }} /></div>
              <Zh className="text-muted-foreground text-xs">{progress! < 100 ? `下载中 ${progress}%` : "校验并安装，马上会重新打开"}</Zh>
            </div>
          )}
          {error && <Zh role="alert" className="pt-3 text-destructive-foreground text-sm">{error}</Zh>}
          {running > 0 && !busy && <Zh className="pt-3 text-muted-foreground text-sm">还有 {running} 个任务没完成，等它们结束再更新。</Zh>}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => set({ open: false })}>以后再说</Button>
          <Button loading={busy} disabled={running > 0} onClick={() => void install()}>{error ? "重试" : "立即更新"}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Notes({ text }: { text: string }) {
  return (
    <div className="max-h-72 select-text space-y-2 overflow-y-auto rounded-xl border bg-muted/50 p-4 text-sm">
      <h3 className="font-medium">更新内容</h3>
      <ul className="space-y-1.5">
        {text.split("\n").map((l) => l.replace(/^[-*]\s*/, "").trim()).filter(Boolean).map((l) => <li key={l} className="flex gap-2"><span className="mt-2 size-1.5 shrink-0 rounded-full bg-[#7a4dff]" /><span className="min-w-0 text-pretty">{zh(l)}</span></li>)}
      </ul>
    </div>
  );
}

export function VersionLine() {
  const checking = useUpdate((s) => s.checking);
  const [auto, setAuto] = useState(autoUpdate.get);
  return (
    <footer className="mt-auto space-y-1 pt-10 pb-5 text-center text-muted-foreground text-xs">
      <p>
        版本 {__APP_VERSION__}
        {desktop && <> · <button type="button" className="underline-offset-2 hover:text-foreground hover:underline" disabled={checking} onClick={() => void checkUpdate(false)}>{checking ? "检查中…" : "检查更新"}</button></>}
      </p>
      {desktop && <label className="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" className="accent-[#6a52ff]" checked={auto} onChange={(e) => { autoUpdate.set(e.target.checked); setAuto(e.target.checked); }} />打开时自动检查更新</label>}
      <p className="opacity-70">Typeset in Noto Sans SC · <a className="underline-offset-2 hover:text-foreground hover:underline" href="https://github.com/Eurekkkkkka/chongya-canvas" target="_blank" rel="noreferrer">GPL-3.0 开源</a></p>
    </footer>
  );
}
declare const __APP_VERSION__: string;
