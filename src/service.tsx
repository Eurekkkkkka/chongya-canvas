// 专属客服：每台电脑固定一位
import { useEffect, useState } from "react";
import { Headset, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";

// 换二维码：覆盖同名文件；加人：加 s6、s7……文件名就是客服编号，不要改已有的
const QR = Object.fromEntries(Object.entries(import.meta.glob<string>("./service/*.{png,jpg}", { eager: true, query: "?url", import: "default" })).map(([k, v]) => [k.split("/").pop()!.split(".")[0], v]));

export function ServiceButton({ wide }: { wide?: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const open = () => api.service(Object.keys(QR).sort()).then((r) => setUrl(QR[r.id] ?? null), (e) => useStore.setState({ notice: (e as Error).message }));
  return (
    <>
      {wide ? <Button size="sm" variant="outline" className="w-full" onClick={() => void open()}><Headset />联系专属客服</Button>
        : <button type="button" aria-label="联系专属客服" title="联系专属客服" className="grid w-10 place-items-center gap-0.5 rounded-lg py-1.5 text-muted-foreground text-xs outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => void open()}><Headset className="size-5" />客服</button>}
      <Dialog open={!!url} onOpenChange={(o) => !o && setUrl(null)}>
        <DialogPopup className="max-w-xs">
          <DialogHeader className="text-center [&_[data-slot=dialog-description]]:text-balance"><DialogTitle>联系专属客服</DialogTitle><DialogDescription>微信扫码添加。使用问题、专业版咨询都可以问</DialogDescription></DialogHeader>
          <DialogPanel>{url && <img src={url} alt="客服企业微信二维码" draggable={false} className="mx-auto w-60 rounded-xl border bg-white p-2" />}</DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

let closed = false; // 关掉后这次不再弹，下次打开软件还会有
/** 打开软件就在右上角显示的专属客服，和右下角是同一位 */
export function ServiceFloat({ home }: { home?: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const [hide, setHide] = useState(closed);
  useEffect(() => {
    if (!closed) api.service(Object.keys(QR).sort()).then((r) => setUrl(QR[r.id] ?? null), () => {});
  }, []);
  if (hide || !url) return null;
  return (
    <aside data-float aria-label="专属客服" className={`pop absolute right-4 z-10 w-44 rounded-2xl border bg-popover p-3 text-popover-foreground shadow-lg ${home ? "top-28" : "top-4"}`}>
      <div className="flex items-center gap-1.5 pb-2"><Headset className="size-4 text-muted-foreground" /><span className="flex-1 font-medium text-sm">专属客服</span><Button size="icon-xs" variant="ghost" aria-label="关闭客服窗口" title="关闭" onClick={() => { closed = true; setHide(true); }}><X /></Button></div>
      <img src={url} alt="客服企业微信二维码" draggable={false} className="w-full rounded-xl border bg-white p-1.5" />
      <p className="pt-2 text-center text-muted-foreground text-xs">微信扫码，有问题随时问</p>
    </aside>
  );
}
