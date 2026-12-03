## 在冲呀AI画布里怎么用（本软件补充，不属于官方技能）

先看要写给哪种节点（get_canvas 里的工作流名称）：

1. **能一个个加参考图、参考视频、参考音频的节点（Ref2VA，比如多参考生视频丨H3、AI漫剧双采）**：画布会根据节点上的参考自动生成 `subject_definitions` 和 `retention_analysis`，并把提示词放进 `detailed_description:` 后面。所以填进这个节点的提示词：
   - 只写镜头描述，从 `[Shot 1]` 的内容写起（开头不要再写 `detailed_description:`），多镜头用 `[Shot 2]`、`[Shot 3]` 分开，每个镜头写清楚时间段；
   - 需要的话在后面接 `overall_soundscape:` 和 `non_diegetic_music:` 两段；
   - 不要写 `subject_definitions`、`summary`、`retention_analysis`；
   - 指代参考用“图1”“视频1”“音频1”或节点上给参考起的名字，画布会换成 `<Picture 1>`、`<Video 1>`、`<Audio 1>`；
   - 时长按节点上选的秒数来写。
2. **导演台丨Minimax H3**：镜头在节点上逐个编辑，助手不能直接改镜头。把每个镜头的描述写在回复里，让用户贴进对应镜头；整体提示词只写画风、人物和氛围。
3. **其他直接用文字提示词的 H3 节点（文生/图生/首尾帧）**：按官方的基础结构写完整提示词（需要时的对齐说明 + `integrated_multimodal_description` / `overall_soundscape` / `non_diegetic_music`）。

需要具体格式和范例时，用 read_skill_file 读 `references/base-en.txt`（文生、图生、首尾帧、尾帧）或 `references/ref-en.txt`（多参考）。提示词正文用英文写，台词、歌词和画面里的文字保持原语言。写完用 update_node 填进节点，运行前先问用户。
