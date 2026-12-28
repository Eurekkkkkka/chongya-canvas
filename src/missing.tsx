// 这台实例缺模型或节点：说清缺什么，并引导同步云扉公模库
import { useEffect, useRef, useState } from "react";
import { Zh } from "@/components/zh";
import { ChevronRight, Copy, ExternalLink, RefreshCw, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { ServiceButton } from "@/service";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import step1 from "@/guide/sync-1.webp";
import step2 from "@/guide/sync-2.webp";

const say = (notice: string) => useStore.setState({ notice });
const show = (open: boolean) => useStore.setState({ guide: open });

export function MissingNotice() {
  const flows = useStore((s) => s.workflows);
  const bad = flows.filter((w) => w.missing);
  if (!bad.length) return null;
  const model = bad.some((w) => w.missing!.models.length);
  return (
    <button type="button" className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 text-left text-xs outline-none hover:bg-warning/15 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => show(true)}>
      <TriangleAlert className="size-4 shrink-0 text-warning-foreground" /><span className="flex-1">{bad.length} 条缺{model ? "模型" : "节点"}，点这里{model ? "看怎么同步" : "查看"}</span><ChevronRight className="size-4 text-muted-foreground" />
    </button>
  );
}

export function MissingGuide() {
  const open = useStore((s) => s.guide), flows = useStore((s) => s.workflows), connection = useStore((s) => s.connection), live = useStore((s) => s.live);
  const load = useStore((s) => s.loadWorkflows);
  const [busy, setBusy] = useState(false);
  const asked = useRef("");
  const bad = flows.filter((w) => w.missing);
  const uniq = (k: "models" | "nodes") => [...new Set(bad.flatMap((w) => w.missing![k]))].sort();
  const models = uniq("models"), nodes = uniq("nodes");
  const aigate = connection.key?.startsWith("aigate:") ?? false;
  const local = !!connection.local || (connection.key?.startsWith("local:") ?? false);
  // 连上一台缺模型的实例，主动提示一次
  useEffect(() => {
    if (!live || !connection.key || !models.length || asked.current === connection.key) return;
    asked.current = connection.key;
    show(true);
  }, [live, connection.key, models.length]);
  const again = async () => {
    setBusy(true);
    try {
      await api.refreshWorkflows();
      await load();
      const left = useStore.getState().workflows.filter((w) => w.missing);
      if (!left.length) { show(false); say("模型齐了，可以用了"); }
      else say(`还有 ${left.length} 条缺${left.some((w) => w.missing!.models.length) ? "模型" : "节点"}`);
    } catch (e) {
      say((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const text = [`实例：${connection.name ?? ""}`, `用不了的工作流：${bad.length} / ${flows.length}`, `缺模型 ${models.length} 个：`, ...models, `缺节点 ${nodes.length} 个：`, ...nodes].join("\n");
  const sync = aigate && (models.length > 0 || !bad.length);
  return (
    <Dialog open={open} onOpenChange={show}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{sync ? "先同步云扉公模库" : "这台实例缺什么"}</DialogTitle>
          <DialogDescription>{sync ? `${bad.length ? `这台实例有 ${bad.length} 条工作流缺模型。` : "运行时缺模型。"}新实例第一次用要同步一次，之后就不用了。` : "下面这些在实例里没找到，用到它们的工作流暂时不能运行。"}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            {sync && (
              <ol className="space-y-4">
                <Step n={1}>在云扉控制台打开这台实例的 <b>ComfyUI</b> 页面</Step>
                <Step n={2} img={step1} w="w-28">点页面左上角的 <b>云扉公模库</b></Step>
                <Step n={3} img={step2}>勾选 <b>models/</b>（全选），点右上角 <b>同步</b>，等它完成</Step>
                <Step n={4}>回到这里点 <b>重新读取</b>。如果还缺，在 ComfyUI 页面点一下 <b>刷新models</b> 再试</Step>
              </ol>
            )}
            {!sync && local && models.length > 0 && <Zh>这是本机实例。请确认麒扉镜像里已包含上述模型或节点，再回来重新读取。</Zh>}
            {!sync && !aigate && !local && models.length > 0 && <Zh>按你所用镜像的说明补齐模型，再回来重新读取；不清楚就联系客服。</Zh>}
            {bad.length > 0 && (
              <details className="rounded-lg border px-3 py-2 text-xs" open={!sync}>
                <summary className="text-muted-foreground">缺少清单：{models.length > 0 && `模型 ${models.length} 个`}{models.length > 0 && nodes.length > 0 && "，"}{nodes.length > 0 && `节点 ${nodes.length} 个`}</summary>
                <div className="max-h-48 select-text space-y-2 overflow-y-auto pt-2">
                  {([["模型", models], ["节点", nodes]] as const).map(([k, l]) => l.length > 0 && <section key={k}><h3 className="pb-0.5 text-muted-foreground">{k}</h3><ul className="space-y-0.5">{l.map((x) => <li key={x} className="break-all">{x}</li>)}</ul></section>)}
                </div>
              </details>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          {bad.length > 0 && <Button variant="ghost" onClick={() => void navigator.clipboard.writeText(text).then(() => say("已复制，可发给客服"), () => say("复制失败"))}><Copy />复制清单</Button>}
          <span className="[&_button]:h-9 sm:[&_button]:h-8"><ServiceButton wide /></span>
          {aigate && <Button variant="outline" onClick={() => api.openConsole().catch((e) => say((e as Error).message))}><ExternalLink />打开云扉</Button>}
          <Button loading={busy} onClick={() => void again()}><RefreshCw />重新读取</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
function Step({ n, img, w, children }: { n: number; img?: string; w?: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground text-xs">{n}</span>
      <div className="min-w-0 flex-1 space-y-2 pt-0.5"><Zh>{children}</Zh>{img && <img src={img} alt={`第 ${n} 步示意图`} draggable={false} className={`rounded-lg border ${w ?? "w-full"}`} />}</div>
    </li>
  );
}
