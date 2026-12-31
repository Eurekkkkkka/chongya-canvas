import { useEffect, useRef, useState } from "react";
import { Zh, zh } from "@/components/zh";
import { ArrowLeft, Cloud, CloudAlert, Download, Monitor, Moon, Repeat, Sun } from "lucide-react";
import { Accounts, type AccountTab } from "@/accounts";
import { ErrorBoundary } from "@/error-boundary";
import { Board } from "@/canvas/board";
import { Media } from "@/canvas/node-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Home } from "@/home";
import { Library } from "@/library";
import { exportProject } from "@/lib/archive";
import { desktop, type OutputItem, type Workflow } from "@/lib/api";
import { Brand } from "@/brand";
import { AssetsPanel } from "@/assets-panel";
import { MissingGuide } from "@/missing";
import { ServiceFloat } from "@/service";
import { Tips } from "@/tip";
import { OutputButtons, OutputDialog } from "@/output";
import { UpdateButton } from "@/update";
import { WindowButtons } from "@/window-buttons";
import { OptimizeDialog } from "@/canvas/optimize";
import { isBusy, isLooping, nodeW, projectFile, saveResult, useStore, useStatic } from "@/lib/store";

type Theme = "system" | "light" | "dark";
const NEXT: Record<Theme, Theme> = { system: "light", light: "dark", dark: "system" };
const LABEL: Record<Theme, string> = { system: "外观：跟随系统", light: "外观：浅色", dark: "外观：深色" };

function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("theme") as Theme) || "system");
  useEffect(() => {
    localStorage.setItem("theme", theme);
    const m = matchMedia("(prefers-color-scheme: dark)");
    const f = () => document.documentElement.classList.toggle("dark", theme === "dark" || (theme === "system" && m.matches));
    f();
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, [theme]);
  return [theme, () => setTheme(NEXT[theme])] as const;
}

export function App() {
  const s = useStatic();
  const [accounts, setAccounts] = useState(false);
  const [accountTab, setAccountTab] = useState<AccountTab | null>(null);
  useEffect(() => {
    const f = (e: Event) => { setAccountTab((e as CustomEvent<AccountTab>).detail); setAccounts(true); };
    window.addEventListener("open-accounts", f);
    return () => window.removeEventListener("open-accounts", f);
  }, []);
  const [theme, cycle] = useTheme();
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    void useStore.getState().loadWorkflows();
    void useStore.getState().syncConnection();
    const t = setInterval(() => void useStore.getState().syncConnection(), 10000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!s.notice) return;
    const t = setTimeout(() => useStore.setState({ notice: null }), 4000);
    return () => clearTimeout(t);
  }, [s.notice]);

  // 第一个放在视野左侧；之后放在选中节点右边，被占了就往下挪，视野跟过去
  const add = (w: Workflow) => {
    const r = main.current!.getBoundingClientRect(), { viewport: v, nodes, selected } = useStore.getState();
    if (!nodes.length) return void s.addWorkflow(w, { x: (80 - v.x) / v.k, y: (80 - v.y) / v.k });
    const base = nodes.find((n) => n.id === selected.at(-1)) ?? nodes.reduce((m, n) => (n.x > m.x ? n : m));
    const p = { x: base.x + nodeW(base) + 80, y: base.y };
    while (nodes.some((n) => Math.abs(n.x - p.x) < 330 && Math.abs(n.y - p.y) < 420)) p.y += 460;
    s.addWorkflow(w, p);
    if (w.status === "pro") return; // 由画布定位过去
    const right = (p.x + 350) * v.k + v.x, bottom = (p.y + 440) * v.k + v.y;
    s.set({ viewport: { ...v, x: v.x - Math.max(0, right - r.width), y: v.y - Math.max(0, bottom - r.height) } });
  };
  // 放在视野中间，被占了就往右下挪
  const addOutput = (i: OutputItem) => {
    const r = main.current!.getBoundingClientRect(), { viewport: v, nodes } = useStore.getState();
    const p = { x: (r.width / 2 - 160 - v.x) / v.k, y: (r.height / 4 - v.y) / v.k };
    for (let k = 0; k < 60 && nodes.some((n) => p.x < n.x + nodeW(n) + 30 && p.x + 350 > n.x && Math.abs(n.y - p.y) < 380); k++) p.x += 120;
    s.addAsset({ name: i.name, type: i.type, label: i.title?.split("丨")[0] ?? "结果" }, p);
    const id = useStore.getState().selected[0], right = (p.x + 340) * v.k + v.x;
    if (id && right > r.width) s.set({ viewport: { ...v, x: v.x - (right - r.width) } });
  };
  const running = s.nodes.filter(isBusy).length;
  const previewNode = s.previewNode ? s.nodes.find((x) => x.id === s.previewNode) : undefined;
  const previewLoop = isLooping(previewNode, s.videoLoop);
  const togglePreviewLoop = () => {
    if (previewNode) { s.mark(); s.patch(previewNode.id, { loop: !previewLoop }); }
    else s.setVideoLoop(!s.videoLoop);
  };
  const ThemeIcon = { system: Monitor, light: Sun, dark: Moon }[theme];

  return (
    <div className="flex h-dvh flex-col overflow-clip text-foreground">
      <header data-tauri-drag-region className="flex h-12 shrink-0 select-none items-center gap-2 border-b pl-3">
        {s.projectId ? <>
          <Brand className="pl-1" />
          <span className="mx-1 h-5 w-px bg-border" />
          <Button size="icon-sm" variant="ghost" aria-label="返回项目列表" onClick={() => void s.close()}><ArrowLeft /></Button>
          <input aria-label="项目名称" maxLength={60} className="w-56 truncate rounded-md bg-transparent px-2 py-1 font-medium text-sm outline-none hover:bg-accent focus:bg-accent" value={s.projectName} onChange={(e) => s.set({ projectName: e.target.value })} onBlur={() => !s.projectName.trim() && s.set({ projectName: "未命名项目" })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
          <span className="text-muted-foreground text-xs" role="status">{s.saveState === "error" ? "" : s.saveState === "saving" ? "保存中…" : "已保存到本机"}</span>
          {s.saveState === "error" && <Badge variant="error"><CloudAlert />没有保存成功：{s.saveError}</Badge>}
        </> : <Brand className="pl-1" />}
        <span data-tauri-drag-region className="h-full flex-1" />
        <UpdateButton />
        {running > 0 && <Badge variant="info">{running} 个任务进行中</Badge>}
        <OutputButtons />
        {s.projectId && <Button size="icon-sm" variant="ghost" aria-label="导出项目" title="导出项目" onClick={() => exportProject(projectFile()).then((ok) => ok && s.set({ notice: "已导出" }), (e) => s.set({ notice: (e as Error).message }))}><Download /></Button>}
        <Button size="icon-sm" variant="ghost" aria-label={LABEL[theme]} title={LABEL[theme]} onClick={cycle}><ThemeIcon /></Button>
        <Button size="sm" variant="outline" onClick={() => setAccounts(true)}>{s.connection.connected ? <><span className="size-2 rounded-full bg-success" />{s.connection.name}{s.connection.info?.gpu && <span className="text-muted-foreground">{s.connection.info.gpu}</span>}</> : <><Cloud />连接实例</>}</Button>
        {desktop ? <WindowButtons /> : <span className="w-3" />}
      </header>
      {s.projectId ? (
        <div className="flex min-h-0 flex-1">
          <ErrorBoundary><Library onAdd={add} onConnect={() => setAccounts(true)} /></ErrorBoundary>
          <main ref={main} className="relative min-w-0 flex-1">
            <ErrorBoundary key={s.projectId} resetLabel="返回项目列表" onReset={() => { localStorage.removeItem("map"); void s.close(); }}><Board /></ErrorBoundary>
            <ServiceFloat />
            {!s.nodes.length && (
              <div className="pointer-events-none absolute inset-0 grid place-items-center p-6 text-center">
                <div className="max-w-sm space-y-1.5">
                  <Zh className="font-medium">{s.live ? "从左边点一条工作流开始" : "先连接实例"}</Zh>
                  <Zh className="text-muted-foreground text-sm">{s.live ? "双击空白处也能搜索添加；图片、视频、音频可以直接拖进来。从节点右侧圆点拖到空白处，会列出能接上的下一步。" : "点右上角“连接实例”，选麒扉（本机）或云平台实例点“使用这台”。素材和文字现在就可以先放进来。"}</Zh>
                </div>
              </div>
            )}
          </main>
          <ErrorBoundary><AssetsPanel onAdd={addOutput} /></ErrorBoundary>
        </div>
      ) : <div className="relative flex min-h-0 flex-1 flex-col"><ErrorBoundary><Home /></ErrorBoundary><ServiceFloat home /></div>}
      {s.notice && <div role="alert" className="toast fixed bottom-20 left-1/2 z-50 w-max max-w-[min(90vw,480px)] -translate-x-1/2 text-pretty rounded-xl border bg-popover px-4 py-2.5 text-sm shadow-lg">{zh(s.notice)}</div>}
      <ErrorBoundary><OutputDialog /></ErrorBoundary>
      {s.projectId && <ErrorBoundary><MissingGuide /></ErrorBoundary>}
      <Tips />
      {s.projectId && <ErrorBoundary><OptimizeDialog /></ErrorBoundary>}
      <ErrorBoundary><Accounts open={accounts} tab={accountTab} onOpenChange={(o) => { setAccounts(o); if (!o) setAccountTab(null); }} /></ErrorBoundary>
      <Dialog open={!!s.preview} onOpenChange={(o) => !o && s.set({ preview: null, previewNode: null })}>
        <DialogPopup className="max-w-[min(92vw,1100px)] p-3">
          <DialogTitle className="flex items-center gap-2 px-1 pr-9 pb-2 text-sm"><span className="min-w-0 truncate">{s.preview?.label}</span>{s.preview?.url && s.preview.type === "video" && !s.preview.demo && <Button size="xs" variant={previewLoop ? "default" : "outline"} aria-pressed={previewLoop} onClick={togglePreviewLoop}><Repeat />{previewLoop ? "循环播放中" : "循环播放"}</Button>}{s.preview?.url && !s.preview.demo && <Button size="xs" variant="outline" onClick={() => s.preview && void saveResult(s.preview)}><Download />另存为</Button>}</DialogTitle>
          <div className="relative overflow-hidden rounded-xl bg-muted [&_img]:max-h-[76vh] [&_video]:max-h-[76vh]">{s.preview && <Media r={s.preview} loop={previewLoop} />}</div>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
