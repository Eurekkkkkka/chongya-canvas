//! 本机文件：项目、素材。先写临时文件再改名，避免写一半损坏。
use crate::{err, Res};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

pub const TYPES: [(&str, &str); 9] = [
    ("image/png", "png"), ("image/jpeg", "jpg"), ("image/webp", "webp"), ("video/mp4", "mp4"),
    ("video/webm", "webm"), ("audio/mpeg", "mp3"), ("audio/wav", "wav"), ("audio/mp4", "m4a"),
    ("audio/flac", "flac"),
];
const MAX: usize = 600 * 1024 * 1024;

pub struct Store {
    dir: PathBuf,
}
fn io(e: std::io::Error) -> crate::ApiError {
    err("DISK", if e.kind() == ErrorKind::StorageFull { "磁盘空间不足" } else { "读写本机文件失败" })
}
pub fn type_of(ext: &str) -> Option<&'static str> {
    TYPES.iter().find(|t| t.1 == if ext == "jpeg" { "jpg" } else { ext }).map(|t| t.0)
}
pub fn write(f: &Path, d: &[u8]) -> Res<()> {
    fs::create_dir_all(f.parent().unwrap()).map_err(io)?;
    let tmp = f.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let r = (|| {
        let mut h = fs::File::create(&tmp)?;
        h.write_all(d)?;
        h.sync_all()?;
        drop(h);
        fs::rename(&tmp, f)
    })();
    if r.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    r.map_err(io)
}
fn check(v: &Value) -> Res<Vec<u8>> {
    let ok = v["version"] == json!(1) && v["name"].is_string() && v["nodes"].is_array() && v["edges"].is_array();
    if !ok {
        return Err(err("BAD_REQUEST", "项目内容不完整"));
    }
    serde_json::to_vec(v).map_err(|_| err("BAD_REQUEST", "项目内容不完整"))
}
fn valid_id(id: &str) -> bool {
    (1..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
pub fn valid_asset(n: &str) -> bool {
    n.split_once('.').is_some_and(|(h, e)| h.len() == 32 && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && TYPES.iter().any(|t| t.1 == e))
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }
    pub fn dir(&self) -> &Path {
        &self.dir
    }
    pub fn asset_path(&self, name: &str) -> PathBuf {
        self.dir.join("assets").join(name)
    }
    fn project(&self, id: &str) -> Res<PathBuf> {
        if !valid_id(id) {
            return Err(err("NOT_FOUND", "没有这个项目"));
        }
        Ok(self.dir.join("projects").join(format!("{id}.json")))
    }
    /// 旧版单项目文件转成第一个项目
    fn migrate(&self) -> Res<()> {
        let old = self.dir.join("project.json");
        let Ok(t) = fs::read(&old) else { return Ok(()) };
        let Ok(j) = serde_json::from_slice::<Value>(&t) else { return Ok(()) };
        let or = |k: &str, d: Value| if j[k].is_null() { d } else { j[k].clone() };
        let v = json!({"version": 1, "name": "未命名项目", "nodes": or("nodes", json!([])), "edges": or("edges", json!([])), "viewport": or("viewport", json!({"x": 60, "y": 40, "k": 1})), "cover": null});
        write(&self.dir.join("projects").join("migrated.json"), &check(&v)?)?;
        fs::rename(&old, old.with_extension("json.migrated")).map_err(io)
    }
    pub fn list(&self) -> Res<Value> {
        self.migrate()?;
        let mut l: Vec<(f64, Value)> = vec![];
        let rd = match fs::read_dir(self.dir.join("projects")) {
            Ok(r) => r,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(json!([])),
            Err(e) => return Err(io(e)),
        };
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            let Some(id) = n.strip_suffix(".json").filter(|i| valid_id(i)) else { continue };
            let at = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_millis() as f64);
            let v = match fs::read(e.path()).ok().and_then(|t| serde_json::from_slice::<Value>(&t).ok()) {
                Some(j) => json!({"id": id, "name": j["name"].as_str().unwrap_or("未命名项目"), "updatedAt": at, "nodeCount": j["nodes"].as_array().map_or(0, Vec::len), "cover": j["cover"]}),
                None => json!({"id": id, "name": format!("（文件损坏）{n}"), "updatedAt": 0, "nodeCount": 0, "cover": null}),
            };
            l.push((at, v));
        }
        l.sort_by(|a, b| b.0.total_cmp(&a.0));
        Ok(Value::Array(l.into_iter().map(|x| x.1).collect()))
    }
    pub fn create(&self, v: &Value) -> Res<Value> {
        let id = uuid::Uuid::new_v4().to_string();
        write(&self.project(&id)?, &check(v)?)?;
        Ok(json!({"id": id}))
    }
    pub fn load(&self, id: &str) -> Res<Value> {
        let t = fs::read(self.project(id)?).map_err(|_| err("NOT_FOUND", "没有这个项目"))?;
        serde_json::from_slice(&t).map_err(|_| err("DISK", "项目文件损坏，原文件未改动"))
    }
    pub fn save(&self, id: &str, v: &Value) -> Res<()> {
        let f = self.project(id)?;
        if !f.exists() {
            return Err(err("NOT_FOUND", "这个项目已被删除"));
        }
        write(&f, &check(v)?)
    }
    /// 移到 deleted 文件夹，不真删
    pub fn delete(&self, id: &str) -> Res<()> {
        let f = self.project(id)?;
        let d = self.dir.join("deleted");
        fs::create_dir_all(&d).map_err(io)?;
        fs::rename(f, d.join(format!("{}-{id}.json", uuid::Uuid::new_v4()))).map_err(io)
    }
    pub fn put_asset(&self, ty: &str, data: &[u8]) -> Res<Value> {
        let ext = TYPES.iter().find(|t| t.0 == ty).ok_or_else(|| err("BAD_REQUEST", "只支持 PNG、JPG、WebP、MP4、WebM、MP3、WAV、M4A"))?.1;
        if data.len() > MAX {
            return Err(err("TOO_LARGE", "文件太大，上限 600 MB"));
        }
        let h: String = Sha256::digest(data).iter().take(16).map(|b| format!("{b:02x}")).collect();
        let name = format!("{h}.{ext}");
        let f = self.dir.join("assets").join(&name);
        if !f.exists() {
            write(&f, data)?;
        }
        Ok(json!({"name": name, "type": ty, "size": data.len()}))
    }
    pub fn has_asset(&self, name: &str) -> bool {
        valid_asset(name) && self.dir.join("assets").join(name).exists()
    }
    /// 读素材，支持 Range（视频拖动进度要用）。返回 (类型, 内容, 起点, 总长)
    pub fn read_asset(&self, name: &str, range: Option<(u64, Option<u64>)>) -> Option<(&'static str, Vec<u8>, u64, u64)> {
        if !valid_asset(name) {
            return None;
        }
        let ext = name.rsplit('.').next()?;
        let ty = TYPES.iter().find(|t| t.1 == ext)?.0;
        let mut f = fs::File::open(self.dir.join("assets").join(name)).ok()?;
        let len = f.metadata().ok()?.len();
        let (a, b) = match range {
            Some((a, b)) => (a, b.unwrap_or(u64::MAX).min(a.saturating_add(4 * 1024 * 1024 - 1)).min(len.saturating_sub(1))),
            None => (0, len.saturating_sub(1)),
        };
        if a > b || a >= len {
            return Some((ty, vec![], a, len));
        }
        f.seek(SeekFrom::Start(a)).ok()?;
        let mut v = vec![];
        f.take(b - a + 1).read_to_end(&mut v).ok()?;
        Some((ty, v, a, len))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn s() -> Store {
        Store::new(std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4())))
    }
    #[test]
    fn project_round_trip_and_soft_delete() {
        let s = s();
        let mut p = json!({"version":1,"name":"甲","nodes":[],"edges":[]});
        let id = s.create(&p).unwrap()["id"].as_str().unwrap().to_string();
        p["name"] = json!("乙");
        s.save(&id, &p).unwrap();
        assert_eq!(s.list().unwrap()[0]["name"], "乙");
        assert!(s.save(&id, &json!({"name":"坏"})).is_err());
        assert!(s.load("../tokens").is_err());
        s.delete(&id).unwrap();
        assert!(s.save(&id, &p).is_err());
        assert_eq!(fs::read_dir(s.dir.join("deleted")).unwrap().count(), 1);
    }
    #[test]
    fn corrupt_file_is_kept() {
        let s = s();
        fs::create_dir_all(s.dir.join("projects")).unwrap();
        fs::write(s.dir.join("projects/x.json"), "{").unwrap();
        assert!(s.load("x").is_err());
        assert!(s.list().unwrap()[0]["name"].as_str().unwrap().contains("损坏"));
        assert_eq!(fs::read_to_string(s.dir.join("projects/x.json")).unwrap(), "{");
    }
    #[test]
    fn migrates_single_project() {
        let s = s();
        fs::create_dir_all(&s.dir).unwrap();
        fs::write(s.dir.join("project.json"), r#"{"nodes":[{"id":"a"}],"edges":[]}"#).unwrap();
        assert_eq!(s.list().unwrap()[0]["nodeCount"], 1);
        assert_eq!(s.list().unwrap().as_array().unwrap().len(), 1);
    }
    #[test]
    fn assets_dedupe_range_and_bad_names() {
        let s = s();
        let a = s.put_asset("image/png", b"abcdef").unwrap();
        assert_eq!(a["name"], s.put_asset("image/png", b"abcdef").unwrap()["name"]);
        let n = a["name"].as_str().unwrap();
        assert_eq!(s.read_asset(n, Some((2, Some(3)))).unwrap().1, b"cd");
        assert_eq!(s.read_asset(n, Some((99, None))).unwrap().1.len(), 0);
        assert!(s.read_asset("../project.json", None).is_none());
        assert!(s.put_asset("text/html", b"x").is_err());
    }
}
