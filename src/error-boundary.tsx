import { Component, type ReactNode } from "react";
import { Zh } from "@/components/zh";
import { Button } from "@/components/ui/button";

/** 某一块出错时只影响这一块，不让整个窗口变白 */
export class ErrorBoundary extends Component<{ children: ReactNode; onReset?: () => void; resetLabel?: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
    return (
      <div role="alert" className="grid h-full min-h-40 flex-1 place-items-center p-6 text-center">
        <div className="max-w-md space-y-3">
          <Zh className="font-medium">这里出错了</Zh>
          <Zh className="text-muted-foreground text-sm">项目文件没有丢，已保存的内容还在。把下面的错误信息发给老师可以帮助定位。</Zh>
          <pre className="max-h-32 select-text overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 text-left text-xs">{e.message}</pre>
          <div className="flex justify-center gap-2">
            <Button variant="outline" onClick={() => void navigator.clipboard.writeText(`${e.message}\n${e.stack ?? ""}`)}>复制错误信息</Button>
            <Button onClick={() => { this.setState({ error: null }); this.props.onReset?.(); }}>{this.props.resetLabel ?? "重试"}</Button>
          </div>
        </div>
      </div>
    );
  }
}
