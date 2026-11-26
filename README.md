# 冲呀AI画布

把 ComfyUI 工作流连成一张画布的 Windows 桌面软件。角色、分镜、视频、配音，在一张画布上做完：连上你在云平台（智算云扉、仙宫云）开的实例，读取镜像里的工作流，按节点卡片填素材、点生成，结果存回本机。

- 下载：[GitHub Releases](https://github.com/Eurekkkkkka/chongya-canvas/releases)，或[介绍网页](https://wt5sgbzvjn.feishuapp.com/app/app_17jravstpr0)
- 系统：Windows 10 / 11 64 位，本机不需要独立显卡（生成在云端实例上跑）
- 卸载：Windows 设置 → 应用 → 冲呀AI画布 → 卸载
- 隐私：见 [PRIVACY.md](PRIVACY.md)。软件不收集个人信息，只连接你选择的平台和实例，以及检查更新（可关闭）

## 主要功能

- 无限画布：节点连线即流程，文字、图片、视频、音频都能往下接
- 工作流自动解析：读取实例里的 ComfyUI 工作流，转成看得懂的参数控件（比例、角度、扩图边距、涂抹蒙版等）
- 导演台：分镜写内容、接参考素材、调每镜秒数，支持 MiniMax H3、Bernini、LTX 2.3 的多种模式
- 任务队列、断线续取结果、实例余额与关机/释放、素材截取
- 镜像鉴权：只连接装有对应鉴权插件的镜像（见 `scripts/image-auth.mjs`）

## 开发

- 技术栈：Tauri 2 + Rust，前端 React 19 + Vite + Tailwind CSS 4 + coss ui
- 打包：`npm ci` 后 `npx tauri build`（需要 Rust 与微软 C++ 生成工具），产物在 `src-tauri/target/release/bundle/nsis`
- 测试：`cd src-tauri && cargo test --lib`；`npm test`
- 浏览器里开发界面：`npm run build` 后 `node bridge/mock.mjs`（假平台，不访问外网）。`bridge/data/catalog.json` 是示例目录
- 镜像鉴权公钥在 `src-tauri/image-auth.pub`，自己分发时请用 `node scripts/image-auth.mjs keygen` 换成自己的

## 代码签名策略 / Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- 发布包由本仓库的 [GitHub Actions](.github/workflows/release.yml) 从源码构建，经 SignPath 签名后发布到 Releases
- Committers and reviewers: [Eurekkkkkka](https://github.com/Eurekkkkkka)
- Approvers: [Eurekkkkkka](https://github.com/Eurekkkkkka)
- Privacy: [PRIVACY.md](PRIVACY.md)

## 许可

本软件以 [GNU GPL v3](LICENSE) 发布，© 2026 上海冲呀实业有限公司。

包含的第三方部分：画布视口改自 [ZhuYichuan/infinite-canvas](https://github.com/ZhuYichuan/infinite-canvas)（MIT），界面组件来自 [coss ui](https://coss.com/ui)（MIT），许可见 `LICENSE-*.txt`；`src-tauri/vendor/tauri-build` 为 Tauri 的构建组件（Apache-2.0 OR MIT）；界面字体思源黑体 Noto Sans SC、字样所用写意体均为 SIL OFL 1.1。
