# 冲呀AI画布 隐私说明

Privacy policy

软件不收集、不上传你的个人信息、项目和素材，也没有统计或广告。只有下面这些情况会联网：

1. 你填写云平台令牌、选择实例后，软件用令牌访问对应平台（智算云扉 waas.aigate.cc、仙宫云 api.xiangongyun.com）查询余额和实例，并通过 SSH 连接你选的实例，把你放进工作流的素材发过去生成。令牌保存在 Windows 凭据管理器，只发给对应平台。
2. 检查更新：默认每次打开软件时，向 www.modelscope.cn 读取最新版本号，不附带任何个人信息。可在首页底部取消“打开时自动检查更新”，之后只在你点“检查更新”时联网。
3. 安装时，如果电脑没有 WebView2 运行库，安装程序会从微软下载安装。

项目、素材和生成结果都存在你自己的电脑上（%LOCALAPPDATA%\ComfyCanvasPrototype 和你选的输出文件夹）。卸载：Windows 设置 → 应用 → 冲呀AI画布 → 卸载。

The app collects no personal data and has no analytics. It connects only to the cloud platforms and instances you choose (with your token), to www.modelscope.cn for update checks (can be turned off on the home screen), and to Microsoft for WebView2 if it is missing during installation.

本软件按 GNU GPL v3 开源：https://github.com/Eurekkkkkka/chongya-canvas
