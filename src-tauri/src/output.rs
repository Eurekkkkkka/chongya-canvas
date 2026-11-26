//! 输出文件夹：跑出来的图片、视频、音频按日期另存一份；另存为、打开文件夹、缩略图。
use crate::{
    err,
    store::{valid_asset, write, Store},
    Res,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
    sync::Mutex,
};

const DAY: &str = "%Y%m%d";
static THUMB: Mutex<()> = Mutex::new(());

fn clean(s: &str) -> String {
    let t: String = s.chars().map(|c| if c.is_control() || "\\/:*?\"<>|".contains(c) { '_' } else if c == '丨' { '-' } else { c }).take(60).collect();
    t.trim().trim_end_matches('.').to_string()
}
/// 选中的文件夹里统一放 output；本来就叫 output 的直接用
fn root(p: &Path) -> PathBuf {
    if p.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("output")) {
        p.to_path_buf()
    } else {
        p.join("output")
    }
}

impl Store {
    pub fn output(&self) -> Option<PathBuf> {
        self.setting()["output"].as_str().map(PathBuf::from)
    }
    fn setting(&self) -> Value {
        fs::read(self.dir().join("settings.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}))
    }
    fn set_setting(&self, k: &str, x: &str) -> Res<()> {
        let mut v = self.setting();
        v[k] = json!(x);
        write(&self.dir().join("settings.json"), &serde_json::to_vec(&v).unwrap_or_default())
    }
    /// 固定分给这台电脑的客服。分过就一直用；那位撤了才重新分
    pub fn service(&self, ids: &[&str]) -> Res<String> {
        let old = self.setting();
        if let Some(x) = old["service"].as_str().filter(|x| ids.contains(x)) {
            return Ok(x.into());
        }
        let x = assign(&machine(), ids).ok_or_else(|| err("BAD_REQUEST", "没有客服"))?;
        let _ = self.set_setting("service", x); // 存不下也没关系，同一台电脑算出来一样
        Ok(x.into())
    }
    pub fn set_output(&self, picked: &Path) -> Res<()> {
        let bad = |_| err("OUTPUT", "这个文件夹不能写入，换一个");
        if !picked.is_absolute() {
            return Err(err("OUTPUT", "这个文件夹不能用，换一个"));
        }
        let r = root(picked);
        fs::create_dir_all(&r).map_err(bad)?;
        // 真的写一下，免得生成完才发现存不进去
        let t = r.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
        fs::write(&t, b"ok").map_err(bad)?;
        let _ = fs::remove_file(t);
        self.set_setting("output", &r.to_string_lossy())
    }
    /// 存一份到当天的文件夹，返回完整路径
    pub fn export(&self, asset: &str, title: &str) -> Res<String> {
        let base = self.output().ok_or_else(|| err("OUTPUT", "还没设置输出文件夹"))?;
        let lost = |_| err("OUTPUT", "没能存到输出文件夹，结果已保留在软件里。检查磁盘空间或换个文件夹");
        if !valid_asset(asset) {
            return Err(err("NOT_FOUND", "素材文件不见了"));
        }
        let now = chrono::Local::now();
        let day = base.join(now.format(DAY).to_string());
        fs::create_dir_all(&day).map_err(lost)?;
        let ext = asset.rsplit('.').next().unwrap_or("bin");
        let name = format!("{}_{}", clean(title), now.format("%H%M%S"));
        // 先占住名字，不覆盖已有文件；写完再算数
        for i in 1..1000 {
            let f = day.join(if i == 1 { format!("{name}.{ext}") } else { format!("{name}_{i}.{ext}") });
            match fs::OpenOptions::new().write(true).create_new(true).open(&f) {
                Ok(mut to) => {
                    let done = fs::File::open(self.asset_path(asset)).and_then(|mut from| std::io::copy(&mut from, &mut to)).and_then(|_| to.sync_all());
                    if done.is_err() {
                        drop(to);
                        let _ = fs::remove_file(&f);
                    }
                    return done.map_err(lost).map(|_| f.to_string_lossy().into_owned());
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(lost(e)),
            }
        }
        Err(err("OUTPUT", "没能存到输出文件夹"))
    }
    pub fn copy_to(&self, asset: &str, to: &Path) -> Res<()> {
        if !self.has_asset(asset) {
            return Err(err("NOT_FOUND", "素材文件不见了"));
        }
        fs::copy(self.asset_path(asset), to).map(|_| ()).map_err(|_| err("DISK", "没有保存成功，请换个位置"))
    }
    /// 图片缩略图，算过一次就缓存。逐张算，免得一次占太多内存
    pub fn thumb(&self, asset: &str) -> Option<Vec<u8>> {
        if !valid_asset(asset) || !["png", "jpg", "webp"].iter().any(|e| asset.ends_with(e)) {
            return None;
        }
        let f = self.dir().join("thumbs").join(format!("{asset}.png"));
        if let Ok(b) = fs::read(&f) {
            return Some(b);
        }
        let _one = THUMB.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(b) = fs::read(&f) {
            return Some(b);
        }
        let i = image::load_from_memory(&fs::read(self.asset_path(asset)).ok()?).ok()?.thumbnail(320, 320);
        let mut c = Cursor::new(vec![]);
        i.write_to(&mut c, image::ImageFormat::Png).ok()?;
        let b = c.into_inner();
        let _ = write(&f, &b);
        Some(b)
    }
}

/// Windows 安装时生成的机器编号，只在本机参与计算，不上传
fn machine() -> String {
    #[cfg(windows)]
    if let Ok(g) = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey_with_flags("SOFTWARE\\Microsoft\\Cryptography", winreg::enums::KEY_READ | winreg::enums::KEY_WOW64_64KEY).and_then(|k| k.get_value::<String, _>("MachineGuid")) {
        return g;
    }
    uuid::Uuid::new_v4().to_string()
}
/// 每位客服和这台电脑各算一个分，最高的就是他。以后增减客服，其他人不受影响
fn assign<'a>(machine: &str, ids: &[&'a str]) -> Option<&'a str> {
    ids.iter().copied().max_by_key(|i| Sha256::digest(format!("canvas-service|{machine}|{i}")).to_vec())
}
/// 在资源管理器里打开；select 时选中这个文件
pub fn explore(p: &Path, select: bool) -> Res<()> {
    if !p.exists() {
        return Err(err("NOT_FOUND", if select { "文件已被移动或删除" } else { "文件夹不见了，重新设置一个" }));
    }
    let mut c = std::process::Command::new("explorer");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if select {
            c.raw_arg(format!("/select,\"{}\"", p.display()));
        } else {
            c.raw_arg(format!("\"{}\"", p.display()));
        }
    }
    c.spawn().map(|_| ()).map_err(|_| err("DISK", "没能打开文件夹"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exports_by_day_without_overwriting() {
        let d = std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4()));
        let s = Store::new(d.join("data"));
        let a = s.put_asset("image/png", b"abc").unwrap()["name"].as_str().unwrap().to_string();
        assert_eq!(s.export(&a, "x").unwrap_err().code, "OUTPUT");
        s.set_output(&d.join("我的")).unwrap();
        assert_eq!(s.output().unwrap(), d.join("我的").join("output"));
        s.set_output(&d.join("Output")).unwrap(); // 本来就叫 output 不再套一层
        assert_eq!(s.output().unwrap(), d.join("Output"));
        assert!(s.set_output(Path::new("相对")).is_err());
        let p = s.export(&a, "文生图丨Krea2/..\\a").unwrap();
        let q = s.export(&a, "文生图丨Krea2/..\\a").unwrap();
        assert_ne!(p, q);
        let day = chrono::Local::now().format(DAY).to_string();
        assert!(p.starts_with(&*d.join("Output").join(day).to_string_lossy()), "{p}");
        assert!(p.contains("文生图-Krea2_.._a"));
        assert_eq!(fs::read(p).unwrap(), b"abc");
        assert!(s.export("../x.png", "x").is_err());
        assert!(s.copy_to("../settings.json", &d.join("o")).is_err());
    }
    #[test]
    fn service_is_stable_and_even() {
        let d = std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4()));
        let ids = ["s1", "s2", "s3", "s4", "s5"];
        let a = Store::new(d.join("a")).service(&ids).unwrap();
        // 换个数据目录（重装、免安装版）还是同一位
        assert_eq!(Store::new(d.join("b")).service(&ids).unwrap(), a);
        let s = Store::new(d.join("a"));
        s.set_output(&d).unwrap(); // 改输出文件夹不冲掉
        assert_eq!(s.setting()["service"], json!(a));
        let mut more = ids.to_vec();
        more.push("s6");
        assert_eq!(s.service(&more).unwrap(), a); // 加人不换
        let less: Vec<&str> = ids.into_iter().filter(|x| *x != a).collect();
        assert_ne!(s.service(&less).unwrap(), a); // 撤了才换
        let mut n = std::collections::HashMap::new();
        for i in 0..5000 {
            *n.entry(assign(&format!("pc{i}"), &ids).unwrap()).or_insert(0) += 1;
        }
        assert!(ids.iter().all(|i| (850..1150).contains(&n[i])), "{n:?}");
    }
    #[test]
    fn thumbs_are_small_and_cached() {
        let s = Store::new(std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4())));
        let mut c = Cursor::new(vec![]);
        image::RgbImage::new(1000, 500).write_to(&mut c, image::ImageFormat::Png).unwrap();
        let a = s.put_asset("image/png", &c.into_inner()).unwrap()["name"].as_str().unwrap().to_string();
        let t = image::load_from_memory(&s.thumb(&a).unwrap()).unwrap();
        assert_eq!((t.width(), t.height()), (320, 160));
        assert!(s.dir().join("thumbs").join(format!("{a}.png")).exists());
        assert!(s.thumb("x.png").is_none());
    }
}
