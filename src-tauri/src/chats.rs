//! 聊天会话和技能（Skill）都存在本机数据目录里。
//! 技能是一个文件夹：SKILL.md（开头写 name 和 description）+ 可选的参考文件。
//! 内置技能编进程序里，不能卸载；用户装的放在 skills/<名字>/ 下，可以卸载。
use crate::{err, store::write, Res};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

pub struct Chats {
    chats: PathBuf,
    skills: PathBuf,
}

/// 内置技能：文件夹名和里面的文件。带 NOTICE 的是官方原版，显示“官方”
type Files = &'static [(&'static str, &'static str)];
macro_rules! skill {
    ($dir:literal, [$($f:literal),*]) => {
        ($dir, &[$(($f, include_str!(concat!("../../bridge/data/skills/", $dir, "/", $f)))),*] as Files)
    };
}
const BUILTIN: &[(&str, Files)] = &[
    skill!("h3-prompt-writing", ["SKILL.md", "CANVAS.md", "references/base-en.txt", "references/ref-en.txt", "LICENSE", "NOTICE"]),
    skill!("分镜脚本", ["SKILL.md"]),
    skill!("电商产品图", ["SKILL.md"]),
    skill!("口播文案", ["SKILL.md"]),
    skill!("视频提示词", ["SKILL.md"]),
];
const PRE: &str = "builtin:";
/// 界面上显示的中文名和说明（模型那边仍用原名和原说明）
const LABELS: &[(&str, &str, &str)] = &[("h3-prompt-writing", "MiniMax H3 提示词", "MiniMax 官方技能：把需求写成 H3 视频提示词，支持文生、图生、首尾帧、尾帧和多参考五种模式，按画面、音效、配乐的结构写")];
/// 这些文件不当作“参考文件”列给模型
const META: [&str; 4] = ["skill.md", "canvas.md", "license", "notice"];
const MAX_TOTAL: usize = 20 * 1024 * 1024;
const MAX_FILES: usize = 300;

fn valid_id(id: &str) -> bool {
    (4..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
/// 技能文件夹名：去掉路径和 Windows 不允许的字符
fn safe(name: &str) -> Res<String> {
    let s: String = name.trim().chars().filter(|c| !"\\/:*?\"<>|.".contains(*c) && !c.is_control()).take(60).collect();
    if s.trim().is_empty() {
        return Err(err("BAD_REQUEST", "技能名不能为空"));
    }
    Ok(s.trim().to_string())
}
/// 拆出开头 --- 之间的 name / description，剩下的是正文。description 支持 > 和 | 多行写法
pub fn front(t: &str) -> (Option<String>, Option<String>, String) {
    let t = t.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let Some(rest) = t.strip_prefix("---") else { return (None, None, t.trim().into()) };
    let Some(end) = rest.find("\n---") else { return (None, None, t.trim().into()) };
    let (head, body) = (&rest[..end], &rest[end + 4..]);
    let lines: Vec<&str> = head.lines().collect();
    let get = |k: &str| {
        let i = lines.iter().position(|l| l.strip_prefix(k).is_some_and(|r| r.trim_start().starts_with(':')))?;
        let v = lines[i][k.len()..].trim_start()[1..].trim();
        let v = if v.is_empty() || v == ">" || v == "|" || v == ">-" || v == "|-" {
            lines[i + 1..].iter().take_while(|l| l.starts_with([' ', '\t'])).map(|l| l.trim()).collect::<Vec<_>>().join(" ")
        } else {
            v.trim_matches('"').trim_matches('\'').to_string()
        };
        Some(v).filter(|v| !v.is_empty())
    };
    (get("name"), get("description"), body.trim().trim_start_matches('-').trim().into())
}
/// 只认文件夹内的相对路径
fn rel(p: &str) -> Option<PathBuf> {
    let p = Path::new(p.trim_start_matches(['/', '\\']));
    let ok = p.components().all(|c| matches!(c, Component::Normal(s) if !s.to_string_lossy().starts_with('.')));
    (ok && p.components().count() > 0).then(|| p.to_path_buf())
}
fn b64(s: &str) -> Res<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut buf, mut n) = (0u32, 0);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' | b'\n' | b'\r' | b' ' => continue,
            _ => return Err(err("BAD_REQUEST", "文件内容格式不对")),
        };
        buf = buf << 6 | v as u32;
        n += 6;
        if n >= 8 {
            n -= 8;
            out.push((buf >> n) as u8);
        }
    }
    Ok(out)
}
fn listing(id: String, t: &str, files: Vec<String>, builtin: bool, official: bool) -> Value {
    let (name, desc, body) = front(t);
    let desc = desc.unwrap_or_else(|| body.lines().find(|l| !l.trim().is_empty() && !l.starts_with('#')).unwrap_or("").chars().take(100).collect());
    let refs: Vec<String> = files.into_iter().filter(|f| !META.contains(&f.to_lowercase().as_str())).collect();
    let label = LABELS.iter().find(|l| builtin && id.strip_prefix(PRE) == Some(l.0));
    json!({"id": id, "name": name.unwrap_or_else(|| id.trim_start_matches(PRE).to_string()), "description": desc, "title": label.map(|l| l.1), "summary": label.map(|l| l.2), "builtin": builtin, "official": official, "files": refs})
}
/// 正文后面接上本软件的补充说明（CANVAS.md）
fn content(skill: &str, canvas: Option<&str>) -> String {
    let body = front(skill).2;
    match canvas {
        Some(c) if !c.trim().is_empty() => format!("{body}\n\n{}", c.trim()),
        _ => body,
    }
}

impl Chats {
    pub fn new(dir: &Path) -> Self {
        Self { chats: dir.join("chats"), skills: dir.join("skills") }
    }
    pub fn list(&self) -> Value {
        let mut out: Vec<Value> = fs::read_dir(&self.chats)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| serde_json::from_slice::<Value>(&fs::read(e.path()).ok()?).ok())
            .map(|v| json!({"id": v["id"], "title": v["title"], "updatedAt": v["updatedAt"], "count": v["messages"].as_array().map_or(0, Vec::len)}))
            .collect();
        out.sort_by(|a, b| b["updatedAt"].as_f64().unwrap_or(0.0).total_cmp(&a["updatedAt"].as_f64().unwrap_or(0.0)));
        Value::Array(out)
    }
    fn file(&self, id: &str) -> Res<PathBuf> {
        if !valid_id(id) {
            return Err(err("BAD_REQUEST", "会话编号不对"));
        }
        Ok(self.chats.join(format!("{id}.json")))
    }
    pub fn load(&self, id: &str) -> Res<Value> {
        let b = fs::read(self.file(id)?).map_err(|_| err("NOT_FOUND", "这个会话不见了"))?;
        serde_json::from_slice(&b).map_err(|_| err("DISK", "会话文件损坏"))
    }
    pub fn save(&self, id: &str, v: &Value) -> Res<()> {
        if v["id"] != id || !v["messages"].is_array() {
            return Err(err("BAD_REQUEST", "会话内容不完整"));
        }
        write(&self.file(id)?, &serde_json::to_vec(v).unwrap_or_default())
    }
    pub fn delete(&self, id: &str) -> Res<()> {
        match fs::remove_file(self.file(id)?) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(err("DISK", "没有删除成功")),
            _ => Ok(()),
        }
    }

    /// 用户装的技能：文件夹（含 SKILL.md）
    fn user_dirs(&self) -> Vec<(String, PathBuf)> {
        let mut v: Vec<(String, PathBuf)> = fs::read_dir(&self.skills)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().join("SKILL.md").is_file())
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
            .collect();
        v.sort();
        v
    }
    fn user_files(dir: &Path) -> Vec<String> {
        let mut out = vec![];
        let mut stack = vec![dir.to_path_buf()];
        while let Some(d) = stack.pop() {
            for e in fs::read_dir(&d).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let Ok(r) = p.strip_prefix(dir) {
                    out.push(r.to_string_lossy().replace('\\', "/"));
                }
            }
        }
        out.sort();
        out
    }
    fn builtin(id: &str) -> Option<&'static (&'static str, Files)> {
        BUILTIN.iter().find(|b| id.strip_prefix(PRE) == Some(b.0))
    }
    pub fn skills(&self) -> Value {
        let mut out: Vec<Value> = self
            .user_dirs()
            .into_iter()
            .filter_map(|(id, d)| Some(listing(id, &fs::read_to_string(d.join("SKILL.md")).ok()?, Self::user_files(&d), false, false)))
            .collect();
        for (dir, files) in BUILTIN {
            let official = files.iter().any(|f| f.0 == "NOTICE");
            out.push(listing(format!("{PRE}{dir}"), files[0].1, files.iter().map(|f| f.0.to_string()).collect(), true, official));
        }
        Value::Array(out)
    }
    pub fn skill(&self, id: &str) -> Res<Value> {
        let mut v = self.skills().as_array().into_iter().flatten().find(|s| s["id"] == id).cloned().ok_or_else(|| err("NOT_FOUND", "没有这个技能"))?;
        let text = if let Some((_, files)) = Self::builtin(id) {
            content(files[0].1, files.iter().find(|f| f.0 == "CANVAS.md").map(|f| f.1))
        } else {
            let d = self.skills.join(id);
            let t = fs::read_to_string(d.join("SKILL.md")).map_err(|_| err("DISK", "技能文件读不出来，要用 UTF-8 保存"))?;
            content(&t, fs::read_to_string(d.join("CANVAS.md")).ok().as_deref())
        };
        v["content"] = json!(text.chars().take(60000).collect::<String>());
        Ok(v)
    }
    /// 读技能里的参考文件（只读文本，最多 30 万字）
    pub fn skill_file(&self, id: &str, path: &str) -> Res<Value> {
        let r = rel(path).ok_or_else(|| err("BAD_REQUEST", "文件路径不对"))?;
        let key = r.to_string_lossy().replace('\\', "/");
        let text = if let Some((_, files)) = Self::builtin(id) {
            files.iter().find(|f| f.0 == key).map(|f| f.1.to_string())
        } else {
            self.user_dirs().iter().find(|x| x.0 == id).and_then(|(_, d)| fs::read(d.join(&r)).ok()).map(|b| String::from_utf8_lossy(&b).into_owned())
        }
        .ok_or_else(|| err("NOT_FOUND", "技能里没有这个文件"))?;
        let total = text.chars().count();
        Ok(json!({"path": key, "content": text.chars().take(300_000).collect::<String>(), "truncated": total > 300_000}))
    }
    pub fn put_skill(&self, b: &Value) -> Res<Value> {
        let name = safe(b["name"].as_str().unwrap_or(""))?;
        let desc = b["description"].as_str().unwrap_or("").replace(['\n', '\r'], " ");
        let text = b["content"].as_str().unwrap_or("").trim();
        if text.is_empty() {
            return Err(err("BAD_REQUEST", "技能内容不能为空"));
        }
        if let Some(old) = b["id"].as_str() {
            if old.starts_with(PRE) {
                return Err(err("BAD_REQUEST", "内置技能不能修改，可以新建一个同类的"));
            }
            // 改名：整个文件夹挪过去，参考文件跟着走
            if old != name && self.skills.join(old).is_dir() {
                if self.skills.join(&name).exists() {
                    return Err(err("BAD_REQUEST", "已经有同名技能了"));
                }
                fs::rename(self.skills.join(old), self.skills.join(&name)).map_err(|_| err("DISK", "改名失败"))?;
            }
        }
        write(&self.skills.join(&name).join("SKILL.md"), format!("---\nname: {name}\ndescription: {}\n---\n\n{text}\n", desc.trim()).as_bytes())?;
        Ok(json!({"id": name}))
    }
    /// 安装：收到一批文件（相对路径 + base64），里面每个 SKILL.md 所在文件夹算一个技能。
    /// 只有一个 .md 而没有 SKILL.md 时，把它当成 SKILL.md。同名的覆盖。
    pub fn install(&self, b: &Value) -> Res<Value> {
        let list = b["files"].as_array().ok_or_else(|| err("BAD_REQUEST", "没有收到文件"))?;
        if list.len() > MAX_FILES * 4 {
            return Err(err("BAD_REQUEST", "文件太多了，一次最多装 300 个文件"));
        }
        let mut files: Vec<(PathBuf, Vec<u8>)> = vec![];
        let mut total = 0;
        for f in list {
            let Some(p) = f["path"].as_str().and_then(rel) else { continue };
            let d = match (f["text"].as_str(), f["data"].as_str()) {
                (Some(t), _) => t.as_bytes().to_vec(),
                (_, Some(x)) => b64(x)?,
                _ => continue,
            };
            total += d.len();
            if total > MAX_TOTAL {
                return Err(err("TOO_LARGE", "技能太大了，最多 20 MB"));
            }
            files.push((p, d));
        }
        let is_skill = |p: &Path| p.file_name().is_some_and(|n| n.eq_ignore_ascii_case("SKILL.md"));
        let mut roots: Vec<PathBuf> = files.iter().filter(|f| is_skill(&f.0)).map(|f| f.0.parent().unwrap_or(Path::new("")).to_path_buf()).collect();
        roots.sort();
        roots.dedup();
        // 外层文件夹里套着的技能不重复算
        let roots: Vec<PathBuf> = roots.iter().filter(|r| !roots.iter().any(|o| o != *r && r.starts_with(o))).cloned().collect();
        if roots.is_empty() {
            let mds: Vec<&(PathBuf, Vec<u8>)> = files.iter().filter(|f| f.0.extension().is_some_and(|e| e.eq_ignore_ascii_case("md"))).collect();
            if mds.len() != 1 {
                return Err(err("BAD_REQUEST", "没找到 SKILL.md。技能要是一个带 SKILL.md 的文件夹、它的 zip 包，或者单个 .md 文件"));
            }
            let (p, d) = mds[0];
            let t = String::from_utf8_lossy(d);
            let name = front(&t).0.unwrap_or_else(|| p.file_stem().unwrap_or_default().to_string_lossy().into_owned());
            let dir = self.skills.join(safe(&name)?);
            let _ = fs::remove_dir_all(&dir);
            write(&dir.join("SKILL.md"), d)?;
            return Ok(json!({"installed": [dir.file_name().unwrap().to_string_lossy()]}));
        }
        let mut done = vec![];
        for r in roots {
            let mine: Vec<&(PathBuf, Vec<u8>)> = files.iter().filter(|f| f.0.starts_with(&r)).collect();
            if mine.len() > MAX_FILES {
                return Err(err("BAD_REQUEST", "一个技能最多 300 个文件"));
            }
            let skill = mine.iter().find(|f| f.0.parent() == Some(r.as_path()) && is_skill(&f.0)).unwrap();
            let t = String::from_utf8_lossy(&skill.1);
            let fallback = r.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "技能".into());
            let name = safe(&front(&t).0.unwrap_or(fallback))?;
            let dir = self.skills.join(&name);
            let _ = fs::remove_dir_all(&dir);
            for (p, d) in mine {
                let sub = p.strip_prefix(&r).unwrap();
                let to = if is_skill(sub) { dir.join("SKILL.md") } else { dir.join(sub) };
                write(&to, d)?;
            }
            done.push(name);
        }
        Ok(json!({"installed": done}))
    }
    /// 卸载：整个文件夹删掉。内置的不行
    pub fn delete_skill(&self, id: &str) -> Res<()> {
        if id.starts_with(PRE) {
            return Err(err("BAD_REQUEST", "内置技能不能卸载"));
        }
        let (_, d) = self.user_dirs().into_iter().find(|x| x.0 == id).ok_or_else(|| err("NOT_FOUND", "没有这个技能"))?;
        if !d.starts_with(&self.skills) || d == self.skills {
            return Err(err("BAD_REQUEST", "路径不对"));
        }
        fs::remove_dir_all(&d).map_err(|_| err("DISK", "没有卸载成功，可能有文件正被打开"))
    }
    pub fn skills_dir(&self) -> Res<PathBuf> {
        fs::create_dir_all(&self.skills).map_err(|_| err("DISK", "建不了技能文件夹"))?;
        let readme = self.skills.join("README.txt");
        if !readme.exists() {
            let _ = fs::write(&readme, "每个技能一个文件夹，里面放 SKILL.md（UTF-8），参考资料可以放在同一个文件夹里。\r\n文件开头这样写：\r\n---\r\nname: 技能名\r\ndescription: 一句话说明什么时候用\r\n---\r\n下面写具体做法。\r\n");
        }
        Ok(self.skills.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn front_matter() {
        let (n, d, b) = front("---\nname: 分镜\ndescription: \"拆镜头\"\n---\n\n正文");
        assert_eq!((n.as_deref(), d.as_deref(), b.as_str()), (Some("分镜"), Some("拆镜头"), "正文"));
        assert_eq!(front("只有正文").2, "只有正文");
        assert_eq!(front("---\nname: x\ndescription: >\n  第一行\n  第二行\n---\nb").1.as_deref(), Some("第一行 第二行"));
    }
    #[test]
    fn builtins_are_listed_and_protected() {
        let dir = std::env::temp_dir().join(format!("cc-sk-{}", uuid::Uuid::new_v4()));
        let c = Chats::new(&dir);
        let l = c.skills();
        let h3 = l.as_array().unwrap().iter().find(|s| s["id"] == "builtin:h3-prompt-writing").unwrap();
        assert_eq!(h3["official"], true);
        assert_eq!(h3["files"], json!(["references/base-en.txt", "references/ref-en.txt"]));
        let s = c.skill("builtin:h3-prompt-writing").unwrap();
        assert!(s["content"].as_str().unwrap().contains("H3 Prompt Writing") && s["content"].as_str().unwrap().contains("冲呀AI画布"));
        assert!(c.skill_file("builtin:h3-prompt-writing", "references/ref-en.txt").unwrap()["content"].as_str().unwrap().len() > 1000);
        assert!(c.skill_file("builtin:h3-prompt-writing", "../x").is_err());
        assert!(c.delete_skill("builtin:分镜脚本").is_err());
        assert!(c.put_skill(&json!({"id": "builtin:分镜脚本", "name": "a", "content": "b"})).is_err());
    }
    #[test]
    fn install_folder_zip_and_md_then_uninstall() {
        let dir = std::env::temp_dir().join(format!("cc-sk-{}", uuid::Uuid::new_v4()));
        let c = Chats::new(&dir);
        // 一个仓库里两个技能，带参考文件和不该装的东西
        let r = c.install(&json!({"files": [
            {"path": "repo/skills/a/SKILL.md", "text": "---\nname: 技能A\ndescription: d\n---\n做法"},
            {"path": "repo/skills/a/references/x.txt", "data": "5L2g5aW9"},
            {"path": "repo/skills/b/skill.md", "text": "无头"},
            {"path": "repo/../evil.txt", "text": "x"},
            {"path": "repo/.git/config", "text": "x"},
        ]})).unwrap();
        assert_eq!(r["installed"], json!(["技能A", "b"]));
        assert_eq!(c.skill_file("技能A", "references/x.txt").unwrap()["content"], "你好");
        assert!(dir.join("skills/b/SKILL.md").is_file());
        assert!(!dir.join("evil.txt").exists());
        let one = c.install(&json!({"files": [{"path": "笔记.md", "text": "---\nname: 单文件\n---\n内容"}]})).unwrap();
        assert_eq!(one["installed"], json!(["单文件"]));
        assert!(c.install(&json!({"files": [{"path": "a.txt", "text": "x"}]})).is_err());
        assert_eq!(c.skill("单文件").unwrap()["content"], "内容");
        c.put_skill(&json!({"id": "技能A", "name": "技能C", "description": "", "content": "新"})).unwrap();
        assert_eq!(c.skill_file("技能C", "references/x.txt").unwrap()["content"], "你好");
        c.delete_skill("技能C").unwrap();
        assert!(!dir.join("skills/技能C").exists());
        c.save("abcd1234", &json!({"id": "abcd1234", "title": "t", "updatedAt": 1, "messages": []})).unwrap();
        assert_eq!(c.list()[0]["title"], "t");
        assert!(c.load("../x").is_err());
        let _ = fs::remove_dir_all(dir);
    }
}
