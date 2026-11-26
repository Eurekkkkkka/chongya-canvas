import { createRoot } from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
// 思源黑体（Noto Sans SC，SIL OFL 1.1），按字块随软件打包
import "@fontsource-variable/noto-sans-sc";
import "./index.css";
import { App } from "./app";
import { ErrorBoundary } from "./error-boundary";
import { desktop } from "./lib/api";
import { flush, useStore } from "./lib/store";

// 桌面端关窗前先保存；保存失败就不关，免得丢内容
if (desktop) {
  let warned = false;
  void getCurrentWindow().onCloseRequested(async (e) => {
    await flush();
    if (useStore.getState().saveState === "error" && !warned) {
      warned = true;
      e.preventDefault();
      useStore.setState({ notice: "还没保存成功。再点一次关闭会丢弃最近的改动" });
    }
  });
}
createRoot(document.getElementById("root")!).render(<ErrorBoundary><App /></ErrorBoundary>);
