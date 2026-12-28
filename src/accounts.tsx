import { useCallback, useEffect, useState } from "react";
import { Zh } from "@/components/zh";
import { KeyRound, Laptop, Plug, Power, RefreshCw, Timer, Trash2, Unplug } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { api, ApiError, type Instance, type LocalInstance, type Overview, type PlatformId } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { LlmSettings } from "@/llm-settings";

const NAME: Record<PlatformId, string> = { aigate: "智算云扉", xiangong: "仙宫云" };
const WHERE: Record<PlatformId, string> = { aigate: "云扉控制台 → 开发者中心 → 查看令牌", xiangong: "仙宫云控制台里的 API 访问令牌" };
const STATE: Record<string, [string, "success" | "warning" | "secondary" | "info"]> = { running: ["运行中", "success"], stopped: ["已关机", "secondary"], creating: ["创建中", "info"], starting: ["启动中", "info"], stopping: ["关机中", "warning"], saving: ["保存镜像中", "info"], destroyed: ["已释放", "secondary"], unknown: ["状态未知", "warning"] };

// 两个平台一直都挂着、叠在同一格里：切换只换显隐，高度不变，数据不重新加载
const cache: Record<PlatformId, { has: boolean | null; data: Overview | null }> = { aigate: { has: null, data: null }, xiangong: { has: null, data: null } };

export type AccountTab = PlatformId | "local" | "llm";
export function Accounts({ open, onOpenChange, tab: want }: { open: boolean; onOpenChange: (o: boolean) => void; tab?: AccountTab | null }) {
  const [tab, setTab] = useState<AccountTab>("aigate");
  useEffect(() => { if (open && want) setTab(want); }, [open, want]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>连接实例</DialogTitle>
          <DialogDescription>{tab === "local" ? "直连本机 127.0.0.1 运行的麒扉实例，无需令牌。" : tab === "llm" ? "接入语言模型，用来优化提示词和 AI 助手。" : "令牌加密保存在这台电脑上，只发给对应平台。"}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Tabs value={tab} onValueChange={(v) => setTab(v as AccountTab)}>
            <TabsList>
              <TabsTab value="local">麒扉（本机）</TabsTab>
              <TabsTab value="aigate">智算云扉</TabsTab>
              <TabsTab value="xiangong">仙宫云</TabsTab>
              <TabsTab value="llm">语言模型</TabsTab>
            </TabsList>
            <div className="grid min-h-56 pt-3">
              <TabsPanel value="local" keepMounted hidden={false} className={cn("[grid-area:1/1]", tab !== "local" && "invisible")} inert={tab !== "local"}><LocalKeaFlow active={open && tab === "local"} /></TabsPanel>
              {(["aigate", "xiangong"] as const).map((p) => <TabsPanel key={p} value={p} keepMounted hidden={false} className={cn("[grid-area:1/1]", tab !== p && "invisible")} inert={tab !== p}><Platform id={p} /></TabsPanel>)}
              <TabsPanel value="llm" keepMounted hidden={false} className={cn("[grid-area:1/1]", tab !== "llm" && "invisible")} inert={tab !== "llm"}><LlmSettings /></TabsPanel>
            </div>
          </Tabs>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function LocalKeaFlow({ active }: { active: boolean }) {
  const conn = useStore((s) => s.connection);
  const sync = useStore((s) => s.syncConnection);
  const running = useStore((s) => s.nodes.filter((n) => ["queued", "running"].includes(n.run.status)).length);
  const [list, setList] = useState<LocalInstance[] | null>(null);
  const [manual, setManual] = useState(() => localStorage.getItem("local.url") ?? "");
  const [busy, setBusy] = useState(false);
  const [linkingKey, setLinkingKey] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const probe = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setList(await api.localInstances());
    } catch (e) {
      setError((e as Error).message);
      setList([]);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (active) void probe();
  }, [active, probe]);

  const formatConnected = (c: { info?: { image?: string; gpu: string | null; vramGB: number | null; comfy: string | null }; workflows?: number }) => {
    const img = c.info?.image;
    const parts = [img, c.info?.gpu, c.info?.vramGB && `${c.info.vramGB} GB`, c.info?.comfy && `ComfyUI ${c.info.comfy}`].filter(Boolean);
    return `已连上：${parts.join(" · ")}，读到 ${c.workflows ?? 0} 条工作流`;
  };

  const connectOne = async (payload: { url?: string; port?: number; name?: string }, key: string) => {
    setLinkingKey(key);
    setError(null);
    setMsg("正在连接本机实例并读取工作流…");
    try {
      const c = await api.connectLocal(payload);
      await sync();
      setMsg(formatConnected(c));
    } catch (e) {
      setMsg(null);
      setError((e as Error).message);
    } finally {
      setLinkingKey(null);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.disconnect();
      await sync();
      setMsg("已断开本机连接");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submitManual = (e: React.FormEvent) => {
    e.preventDefault();
    const val = manual.trim();
    if (!val) return;
    localStorage.setItem("local.url", val);
    void connectOne({ url: val }, "manual");
  };

  const localConnected = conn.connected && !!conn.local;

  return (
    <div className="space-y-4">
      {error && <Alert variant="error"><AlertTitle>没有连上本机实例</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      <div className="flex items-center gap-3 rounded-xl border p-3">
        <Laptop className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 text-sm">
          <div className="font-medium">本机直连（127.0.0.1）</div>
          <Zh className="text-muted-foreground text-xs">{list === null ? "正在探测本机运行中的麒扉实例…" : list.length ? `发现 ${list.length} 个可用实例` : "暂未探测到运行中的实例，可先启动麒扉或手动填地址"}</Zh>
        </div>
        <Button size="icon-sm" variant="ghost" aria-label="重新探测" title="重新探测本机实例" loading={busy} onClick={() => void probe()}><RefreshCw /></Button>
      </div>

      {list && list.length > 0 && (
        <ul className="space-y-2">
          {list.map((i) => {
            const mine = conn.connected && conn.key === `local:${i.port}`;
            return (
              <li key={i.port} className="rounded-xl border p-3">
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-sm">{i.name}</div>
                    <div className="truncate text-muted-foreground text-xs">{[i.url, i.gpu, i.vramGB != null && `${i.vramGB} GB`, i.comfy && `ComfyUI ${i.comfy}`].filter(Boolean).join(" · ")}</div>
                  </div>
                  {mine && <Badge variant="info">使用中</Badge>}
                  <Badge variant="success">运行中</Badge>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {mine ? (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void disconnect()}><Unplug />断开</Button>
                  ) : (
                    <Button size="sm" loading={linkingKey === `port:${i.port}`} disabled={busy || running > 0} title={running > 0 ? "有任务在跑，先等它完成" : undefined} onClick={() => void connectOne({ port: i.port, name: i.name }, `port:${i.port}`)}><Plug />使用这台</Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {localConnected && !(list ?? []).some((i) => conn.key === `local:${i.port}`) && (
        <div className="flex items-center gap-2 rounded-xl border p-3">
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-sm">{conn.name}</div>
            <div className="truncate text-muted-foreground text-xs">{[conn.key?.replace(/^local:/, "http://127.0.0.1:"), conn.info?.gpu, conn.info?.vramGB != null && `${conn.info.vramGB} GB`].filter(Boolean).join(" · ")}</div>
          </div>
          <Badge variant="info">使用中</Badge>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void disconnect()}><Unplug />断开</Button>
        </div>
      )}

      <form onSubmit={submitManual} className="space-y-2">
        <label htmlFor="local-keaflow-url" className="font-medium text-sm">手动填写本机地址</label>
        <div className="flex gap-2">
          <Input id="local-keaflow-url" autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:8188 或端口号" value={manual} onChange={(e) => setManual(e.target.value)} />
          <Button type="submit" loading={linkingKey === "manual"} disabled={!manual.trim() || busy || running > 0}>连接</Button>
        </div>
        <Zh className="text-muted-foreground text-xs">先在麒扉客户端启动实例（如「图片编辑丨Krea2」），再点探测或粘贴本机端口。仅允许本机 127.0.0.1 地址，无需令牌，不会暴露到局域网。</Zh>
      </form>
      {msg && <Zh role="status" className="text-muted-foreground text-xs">{msg}</Zh>}
    </div>
  );
}

function Platform({ id }: { id: PlatformId }) {
  const [has, setHas] = useState<boolean | null>(cache[id].has);
  const [token, setToken] = useState("");
  const [data, setData] = useState<Overview | null>(cache[id].data);
  useEffect(() => void (cache[id] = { has, data }), [id, has, data]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setData(await api.overview(id));
    } catch (e) {
      setError((e as Error).message); // 保留上次的列表，不清空
    } finally {
      setBusy(false);
    }
  }, [id]);
  useEffect(() => {
    api.accounts().then((l) => {
      const h = !!l.find((x) => x.id === id)?.hasToken;
      setHas(h);
      if (h) void refresh();
    }, (e) => setError((e as Error).message));
  }, [id, refresh]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.saveToken(id, token);
      setToken("");
      setHas(true);
      await refresh();
    } catch (x) {
      setError((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const clear = async () => {
    try {
      await api.clearToken(id);
      setHas(false);
      setData(null);
      setError(null);
    } catch (x) {
      setError((x as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      {error && <Alert variant="error"><AlertTitle>没有连上{NAME[id]}</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      {has === null && !error && <div className="space-y-3" aria-hidden><div className="h-16 animate-pulse rounded-xl bg-muted" /><div className="h-24 animate-pulse rounded-xl bg-muted" /></div>}
      {has === false && (
        <form onSubmit={save} className="space-y-2">
          <label htmlFor={`token-${id}`} className="font-medium text-sm">访问令牌</label>
          <div className="flex gap-2">
            <Input id={`token-${id}`} type="password" autoComplete="off" spellCheck={false} placeholder="粘贴令牌" value={token} onChange={(e) => setToken(e.target.value)} />
            <Button type="submit" loading={busy} disabled={!token.trim()}>验证并保存</Button>
          </div>
          <Zh className="text-muted-foreground text-xs">在 {WHERE[id]} 生成。令牌权限很大，不要发给别人。</Zh>
        </form>
      )}
      {has && (
        <>
          <div className="flex items-center gap-3 rounded-xl border p-3">
            <KeyRound className="size-4 text-muted-foreground" />
            <div className="min-w-0 flex-1 text-sm">
              <div className="text-muted-foreground text-xs">账户余额</div>
              <div className="font-medium tabular-nums">{data?.balance.amount != null ? `${data.balance.amount} ${data.balance.unit}` : "—"}</div>
            </div>
            <Button size="icon-sm" variant="ghost" aria-label="刷新" loading={busy} onClick={() => void refresh()}><RefreshCw /></Button>
            <Button size="sm" variant="outline" onClick={() => void clear()}>清除令牌</Button>
          </div>
          {!data && !error && <div className="h-24 animate-pulse rounded-xl bg-muted" aria-hidden />}
          {data && (data.instances.length ? <ul className="space-y-2">{data.instances.map((i) => <Row key={i.id} p={id} i={i} idle={data.canIdleStop} onChanged={refresh} />)}</ul> : <Zh className="py-4 text-center text-muted-foreground text-sm">没有正在计费的实例。在平台开机后点刷新。</Zh>)}
          <Zh className="text-muted-foreground text-xs">清除只删除本机保存的令牌，要让它彻底失效请到平台作废。费用以平台为准。</Zh>
        </>
      )}
    </div>
  );
}

function Row({ p, i, idle, onChanged }: { p: PlatformId; i: Instance; idle: boolean; onChanged: () => Promise<void> }) {
  const conn = useStore((s) => s.connection);
  const sync = useStore((s) => s.syncConnection);
  const mine = conn.connected && conn.key === `${p}:${i.id}`;
  const [linking, setLinking] = useState(false);
  const [badHost, setBadHost] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [ask, setAsk] = useState(false);
  const [free, setFree] = useState(false);
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useStore((s) => s.nodes.filter((n) => ["queued", "running"].includes(n.run.status)).length);
  const [label, variant] = STATE[i.state] ?? STATE.unknown;

  const act = async (f: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await f();
      if (ok) setMsg(ok);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const link = async (forget = false) => {
    setLinking(true);
    setBadHost(false);
    setMsg("正在连接并读取工作流，第一次约 10–30 秒…");
    try {
      if (forget) await api.forgetHost(p, i.id);
      const c = await api.connect(p, i.id);
      await sync();
      setMsg(`已连上：${[c.info?.image && c.info.image + "（已验证）", c.info?.gpu, c.info?.vramGB && c.info.vramGB + " GB", "ComfyUI " + c.info?.comfy].filter(Boolean).join(" · ")}，读到 ${c.workflows} 条工作流`);
    } catch (e) {
      setBadHost(e instanceof ApiError && e.code === "HOST_KEY");
      setMsg((e as Error).message);
    } finally {
      setLinking(false);
    }
  };
  // 关机是异步的：查到已关机才算成功
  const shutdown = () => act(async () => {
    await api.shutdown(p, i.id);
    setMsg("已发出关机，正在等平台确认…");
    for (let k = 0; k < 20; k++) {
      await new Promise((r) => setTimeout(r, 3000));
      const now = await api.instance(p, i.id).catch(() => null);
      if (now && ["stopped", "destroyed"].includes(now.state)) {
        setMsg("平台已确认关机");
        await onChanged();
        return;
      }
    }
    throw new Error("一分钟内没有确认关机，请到平台检查");
  }, "");

  // 释放也是异步的：查到已释放，或列表里已经没有它
  const release = () => act(async () => {
    await api.release(p, i.id);
    setMsg("已发出释放，正在等平台确认…");
    await sync();
    for (let k = 0; k < 20; k++) {
      await new Promise((r) => setTimeout(r, 3000));
      const now = await api.overview(p).catch(() => null);
      const me = now?.instances.find((x) => x.id === i.id);
      if (now && (!me || me.state === "destroyed")) {
        useStore.setState({ notice: `「${i.name}」已释放` });
        await onChanged();
        return;
      }
    }
    throw new Error("一分钟内没有确认释放，请到平台检查");
  }, "");

  return (
    <li className="rounded-xl border p-3">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-sm">{i.name}</div>
          <div className="truncate text-muted-foreground text-xs">{[i.gpu, i.region, i.pricePerHour != null && `${i.pricePerHour} 元/时`].filter(Boolean).join(" · ") || i.id}</div>
        </div>
        {mine && <Badge variant="info">使用中</Badge>}
        <Badge variant={variant}>{label}</Badge>
      </div>
      {i.state === "running" && (
        <div className="mt-2 flex flex-wrap gap-2">
          {mine ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(async () => { await api.disconnect(); await sync(); }, "已断开。实例还在运行，仍在计费")}><Unplug />断开</Button> : <Button size="sm" loading={linking} disabled={busy || running > 0} title={running > 0 ? "有任务在跑，先等它完成" : undefined} onClick={() => void link()}><Plug />使用这台</Button>}
          {idle && <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => api.idleStop(p, i.id), "已开启：GPU 闲置 30 分钟自动关机")}><Timer />闲置自动关机</Button>}
          <Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => setAsk(true)}><Power />关机</Button>
          <Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => { setSure(false); setFree(true); }}><Trash2 />释放</Button>
        </div>
      )}
      {i.state === "stopped" && <div className="mt-2 flex"><Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => { setSure(false); setFree(true); }}><Trash2 />释放</Button></div>}
      {badHost && <Button size="xs" variant="outline" className="mt-2" onClick={() => void link(true)}>我换过镜像，清除记录并重新连接</Button>}
      {msg && <Zh role="status" className="mt-2 text-muted-foreground text-xs">{msg}</Zh>}
      <Dialog open={ask} onOpenChange={setAsk}>
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>关机「{i.name}」？</DialogTitle>
            <DialogDescription>{running ? `还有 ${running} 个任务没完成，关机会中断。` : ""}系统盘会保留并可能产生少量存储费，再开机时可能没有空闲显卡。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setAsk(false)}>先不关</Button>
            <Button variant="destructive" onClick={() => { setAsk(false); void shutdown(); }}>关机</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog open={free} onOpenChange={setFree}>
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>释放「{i.name}」？</DialogTitle>
            <DialogDescription>{running ? `还有 ${running} 个任务没完成，会中断，取不回结果。` : ""}实例和系统盘会一起删除，不能恢复。没保存的镜像、装过的模型和节点都会没有。已经存到这台电脑的作品不受影响。</DialogDescription>
          </DialogHeader>
          <DialogPanel><label className="flex cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-foreground" checked={sure} onChange={(e) => setSure(e.target.checked)} />我知道释放后不能恢复</label></DialogPanel>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setFree(false)}>先不释放</Button>
            <Button variant="destructive" disabled={!sure} onClick={() => { setFree(false); void release(); }}>释放</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </li>
  );
}
