//! 已连接的实例：读工作流、提交任务、取回结果。
use crate::{
    auth::{self, License},
    err, media,
    store::Store,
    tunnel::{Comfy, SshTarget},
    workflow::{analyse, Fill, Flow},
    Res,
};
use bytes::Bytes;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::Duration,
};

const FOLDER: &str = "按用途分类（最常使用）/";
pub const LOCAL_LABEL: &str = "本机实例";
fn enc(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

pub struct Session {
    pub key: String,
    pub name: String,
    comfy: Comfy,
    image: Option<String>, // 平台说的镜像编号
    local: bool,
    flows: Vec<Flow>,
    info: Value,
    client: String, // 提交任务和收进度用同一个编号，ComfyUI 只把进度发给它
}
/// 正在跑的任务在 ComfyUI 里走到哪了
#[derive(Default)]
struct Live {
    titles: HashMap<String, String>,
    total: usize,
    done: HashSet<String>,
    node: Option<String>,
    value: f64,
    max: f64,
}
type Lives = Arc<Mutex<HashMap<String, Live>>>;
#[derive(Serialize, Deserialize, Clone)]
struct Rec {
    prompt_id: String,
    session: String,
    workflow: String,
    output: String,
    results: Option<Vec<Value>>,
    cancelled: bool,
    failed: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    at: u64, // 完成时间；旧记录是 0
    #[serde(default)]
    warn: Option<String>,
}
#[derive(Default)]
pub struct Engine {
    session: Mutex<Option<Arc<Session>>>,
    tasks: Mutex<HashMap<String, Rec>>,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    connecting: tokio::sync::Mutex<()>,
    media: Mutex<()>,
    dir: PathBuf,
    key: Vec<u8>, // 镜像鉴权公钥
    live: Lives,
    cur: Arc<Mutex<Option<Weak<Session>>>>,
    gen: Arc<AtomicU64>, // 换实例或断开时加一，旧的进度连接自己退出
}

impl Engine {
    pub fn new(dir: PathBuf) -> Self {
        let tasks = std::fs::read(dir.join("tasks.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { tasks: Mutex::new(tasks), dir, key: auth::public_key(), ..Default::default() }
    }
    fn file(&self, n: &str) -> PathBuf {
        self.dir.join(n)
    }
    fn save_tasks(&self) -> Res<()> {
        let t = serde_json::to_vec(&*self.tasks.lock().unwrap()).unwrap_or_default();
        crate::store::write(&self.file("tasks.json"), &t)
    }
    fn hosts(&self) -> HashMap<String, String> {
        std::fs::read(self.file("hosts.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    pub fn forget_host(&self, key: &str) -> Res<()> {
        let mut h = self.hosts();
        h.remove(key);
        crate::store::write(&self.file("hosts.json"), &serde_json::to_vec(&h).unwrap())
    }
    pub fn current(&self) -> Option<Arc<Session>> {
        self.session.lock().unwrap().clone().filter(|s| !s.comfy.closed())
    }
    fn need(&self) -> Res<Arc<Session>> {
        self.current().ok_or_else(|| err("NOT_CONNECTED", "还没连实例。点右上角“连接云平台”，选一台点“使用这台”"))
    }
    pub fn disconnect(&self) {
        *self.session.lock().unwrap() = None;
        *self.cur.lock().unwrap() = None;
        self.gen.fetch_add(1, Ordering::SeqCst);
    }
    pub fn status(&self) -> Value {
        match self.current() {
            Some(s) => json!({"connected": true, "key": s.key, "name": s.name, "local": s.local, "info": s.info, "workflows": s.flows.len()}),
            None => json!({"connected": false, "lost": self.session.lock().unwrap().is_some()}),
        }
    }
    pub fn workflows(&self) -> Option<Value> {
        self.current().map(|s| json!({"source": "live", "workflows": s.flows.iter().map(|f| &f.public).collect::<Vec<_>>()}))
    }
    pub async fn connect(&self, key: String, name: String, image: Option<String>, t: SshTarget) -> Res<Value> {
        let _one = self.connecting.try_lock().map_err(|_| err("BUSY", "正在连接，请稍等"))?;
        let (c, fp) = Comfy::ssh(&t, self.hosts().get(&key).cloned()).await?;
        let mut h = self.hosts();
        if h.get(&key) != Some(&fp) {
            h.insert(key.clone(), fp);
            crate::store::write(&self.file("hosts.json"), &serde_json::to_vec(&h).unwrap())?;
        }
        self.attach(key, name, image, c).await
    }
    /// 直连本机麒扉（KeaFlow）实例，仅限 127.0.0.1:<port>
    pub async fn connect_local(&self, key: String, name: String, port: u16) -> Res<Value> {
        let _one = self.connecting.try_lock().map_err(|_| err("BUSY", "正在连接，请稍等"))?;
        self.attach_mode(key, name, None, Comfy::local(port), true).await
    }
    /// 探测 ComfyUI 端口、读取工作流（云端默认严格要求鉴权插件）
    pub async fn attach(&self, key: String, name: String, image: Option<String>, c: Comfy) -> Res<Value> {
        self.attach_mode(key, name, image, c, false).await
    }
    async fn attach_mode(&self, key: String, name: String, image: Option<String>, mut c: Comfy, allow_unsigned_local: bool) -> Res<Value> {
        let ports: Vec<u32> = if allow_unsigned_local && c.is_local() { vec![c.port] } else { vec![8188, 80] };
        let mut stats = None;
        for p in ports {
            c.port = p;
            if let Ok(r) = c.get("/system_stats").await {
                if let Some(v) = r.json().ok().filter(|v| v["system"].is_object()) {
                    stats = Some(v);
                    break;
                }
            }
        }
        let stats = stats.ok_or_else(|| err("COMFY_DOWN", if allow_unsigned_local { "连不上本机 ComfyUI，确认麒扉实例已启动且端口正确" } else { "实例连上了，但 ComfyUI 没有响应。刚开机的话等一两分钟再试" }))?;
        let (flows, seal) = load(&c, &self.key, image.as_deref(), allow_unsigned_local).await?;
        let info = crate::local::info_from_stats(&stats, &seal);
        let client = format!("course-canvas-{}", uuid::Uuid::new_v4().simple());
        let s = Arc::new(Session { key, name, comfy: c, image, local: allow_unsigned_local, flows, info, client: client.clone() });
        *self.cur.lock().unwrap() = Some(Arc::downgrade(&s));
        *self.session.lock().unwrap() = Some(s);
        self.watch(client);
        Ok(self.status())
    }
    pub async fn refresh(&self) -> Res<Value> {
        let s = self.need()?;
        let (flows, seal) = load(&s.comfy, &self.key, s.image.as_deref(), s.local).await?;
        let mut info = s.info.clone();
        info["image"] = json!(seal);
        // 连接放在会话里不可克隆，刷新时换出旧会话再装回
        let mut g = self.session.lock().unwrap();
        drop(s);
        let old = g.take().ok_or_else(|| err("NOT_CONNECTED", "连接已断开"))?;
        match Arc::try_unwrap(old) {
            Ok(o) => {
                let s = Arc::new(Session { flows, info, ..o });
                *self.cur.lock().unwrap() = Some(Arc::downgrade(&s));
                *g = Some(s);
            }
            Err(o) => {
                *g = Some(o);
                return Err(err("BUSY", "有任务正在查询，稍后再刷新"));
            }
        }
        drop(g);
        Ok(self.status())
    }

    /// 取一个介绍素材（在实例的输入目录里）。取过的直接用本机缓存，一天后或要求刷新时重取
    pub async fn pro(&self, store: &Store, id: &str, index: usize, fresh: bool) -> Res<Value> {
        let s = self.need()?;
        let f = s.flows.iter().find(|f| f.id() == id).ok_or_else(|| err("NOT_FOUND", "这台实例里没有这条"))?;
        let file = f.pro.get(index).ok_or_else(|| err("NOT_FOUND", "没有这个素材"))?.trim_end_matches(" [input]").to_string();
        let key = format!("{}|{file}", s.key);
        let lock = self.lock(&key);
        let _g = lock.lock().await; // 预取和点开同时来时只下一次
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let path = self.file("media.json");
        let read = || -> HashMap<String, (String, u64)> { std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default() };
        if let Some((name, at)) = read().get(&key).filter(|_| !fresh) {
            if now.saturating_sub(*at) < 86400 && store.has_asset(name) {
                return Ok(json!({"name": name, "cached": true}));
            }
        }
        let (sub, name) = file.rsplit_once('/').unwrap_or(("", &file));
        let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
        let Some(ty) = crate::store::type_of(&ext) else { return Ok(json!({"name": null})) };
        let base = format!("/view?filename={}&subfolder={}&type=input", enc(name), enc(sub));
        // 截图较大，让实例压成 webp 再传；二维码保持原图
        let shrink = ty.starts_with("image/") && f.public["pro"]["items"][index]["kind"] != json!("contact");
        let mut got = None;
        if shrink {
            let r = s.comfy.request("GET", &format!("{base}&preview=webp%3B80"), None, Bytes::new(), 60).await?;
            if r.status == 200 && r.body.get(8..12) == Some(b"WEBP") {
                got = Some(("image/webp", r.body));
            }
        }
        if got.is_none() {
            let r = s.comfy.request("GET", &base, None, Bytes::new(), 300).await?;
            got = (r.status == 200 && !r.body.is_empty()).then_some((ty, r.body));
        }
        let Some((ty, body)) = got else { return Ok(json!({"name": null})) };
        let a = store.put_asset(ty, &body)?["name"].as_str().unwrap_or("").to_string();
        let _w = self.media.lock().unwrap();
        let mut m = read();
        m.insert(key, (a.clone(), now));
        crate::store::write(&path, &serde_json::to_vec(&m).unwrap_or_default())?;
        Ok(json!({"name": a}))
    }

    async fn upload(&self, s: &Session, store: &Store, asset: &str) -> Res<String> {
        let (ty, data) = read(store, asset)?;
        self.send(s, &format!("canvas_{asset}"), ty, &data).await // 文件名来自内容，同一素材不会重复占空间
    }
    async fn send(&self, s: &Session, name: &str, ty: &str, data: &[u8]) -> Res<String> {
        let b = format!("canvas{}", uuid::Uuid::new_v4().simple());
        let mut body = format!("--{b}\r\nContent-Disposition: form-data; name=\"overwrite\"\r\n\r\ntrue\r\n--{b}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{name}\"\r\nContent-Type: {ty}\r\n\r\n").into_bytes();
        body.extend_from_slice(data);
        body.extend_from_slice(format!("\r\n--{b}--\r\n").as_bytes());
        let r = s.comfy.request("POST", "/upload/image", Some(&format!("multipart/form-data; boundary={b}")), Bytes::from(body), 600).await?;
        if r.status != 200 {
            return Err(err("UPLOAD", if r.status == 413 { "素材太大，实例不接收" } else { "素材上传失败" }));
        }
        Ok(r.json()?["name"].as_str().unwrap_or(name).to_string())
    }
    /// 跑出来的全部图片、视频、音频，新的在前。
    /// 在资产里删过的不列；存过输出文件夹、但那份文件已经被删掉的也不列（文件回来了会重新出现）
    pub fn outputs(&self, store: &Store) -> Value {
        let mut l: Vec<(u64, Value)> = vec![];
        for (id, t) in self.tasks.lock().unwrap().iter() {
            for (i, r) in t.results.iter().flatten().enumerate() {
                if r["deleted"] == json!(true) || r["file"].as_str().is_some_and(|f| !Path::new(f).exists()) {
                    continue;
                }
                let Some(name) = r["name"].as_str().filter(|n| store.has_asset(n)) else { continue };
                let at = if t.at > 0 { t.at } else { std::fs::metadata(store.asset_path(name)).and_then(|m| m.modified()).ok().and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs()) };
                l.push((at, json!({"id": format!("{id}-{i}"), "name": name, "type": r["type"], "label": r["label"], "title": t.title, "workflow": t.workflow, "at": at, "file": r["file"]})));
            }
        }
        l.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1["id"].as_str().cmp(&b.1["id"].as_str())));
        Value::Array(l.into_iter().map(|x| x.1).collect())
    }
    /// 从资产里删掉：输出文件夹里那份移到回收站，列表里不再出现。
    /// 已经放到画布上的结果还在，项目不受影响。移不进回收站的（比如正被打开）保留原样
    pub fn delete_outputs(&self, ids: &[&str]) -> Res<Value> {
        let (mut done, mut failed) = (0, 0);
        {
            let mut tasks = self.tasks.lock().unwrap();
            for id in ids {
                let Some((task, i)) = id.rsplit_once('-') else { continue };
                let Some(r) = tasks.get_mut(task).and_then(|t| t.results.as_mut()).and_then(|l| l.get_mut(i.parse::<usize>().ok()?)) else { continue };
                if let Some(f) = r["file"].as_str().map(PathBuf::from).filter(|f| f.exists()) {
                    if to_bin(&f).is_err() {
                        failed += 1;
                        continue;
                    }
                }
                r["deleted"] = json!(true);
                done += 1;
            }
        }
        self.save_tasks()?;
        Ok(json!({"deleted": done, "failed": failed}))
    }
    /// 只能打开自己存过的文件
    pub fn reveal(&self, id: &str) -> Res<()> {
        let (task, i) = id.rsplit_once('-').ok_or_else(|| err("NOT_FOUND", "没有这个文件"))?;
        let f = self.tasks.lock().unwrap().get(task).and_then(|t| t.results.as_ref()?.get(i.parse::<usize>().ok()?)?["file"].as_str().map(PathBuf::from));
        crate::output::explore(&f.ok_or_else(|| err("NOT_FOUND", "没有这个文件"))?, true)
    }
    pub fn values(&self, id: &str, key: &str) -> Res<Value> {
        let s = self.need()?;
        let l = s.flows.iter().find(|f| f.id() == id).and_then(|f| f.values(key)).ok_or_else(|| err("NOT_FOUND", "没有这个参数"))?;
        Ok(json!(l))
    }
    pub async fn submit(&self, store: &Store, b: &Value) -> Res<Value> {
        let id = b["clientTaskId"].as_str().filter(|s| (1..=64).contains(&s.len())).ok_or_else(|| err("BAD_REQUEST", "缺少任务编号"))?.to_string();
        let lock = self.lock(&id);
        let _g = lock.lock().await;
        if self.tasks.lock().unwrap().contains_key(&id) {
            return self.query(store, &id).await; // 同一编号不重复提交
        }
        let s = self.need()?;
        let f = s.flows.iter().find(|f| f.public["id"] == b["workflowId"]).ok_or_else(|| err("BAD_REQUEST", "这台实例里没有这条工作流"))?;
        if f.public["status"] != json!("ready") {
            return Err(err("BAD_REQUEST", "这条工作流暂不能运行"));
        }
        let mut files = HashMap::new();
        for (k, v) in b["inputs"].as_object().into_iter().flatten() {
            let asset = v.as_str().unwrap_or("");
            let name = match (b["masks"][k].as_str(), f.needs_mask(k)) {
                (Some(m), Some(_)) => {
                    let (img, mask) = (read(store, asset)?, read(store, m)?);
                    let png = tokio::task::spawn_blocking(move || media::with_mask(&img.1, &mask.1)).await.map_err(|_| err("MASK", "涂抹没有合成成功"))??;
                    self.send(&s, &format!("canvas_{asset:.20}_{m:.20}.png"), "image/png", &png).await?
                }
                (None, Some(true)) => return Err(err("BAD_REQUEST", "还没涂抹要处理的区域")),
                _ => self.upload(&s, store, asset).await?,
            };
            files.insert(k.clone(), name);
        }
        let mut refs = vec![];
        for r in b["refs"].as_array().into_iter().flatten() {
            let kind = match r["type"].as_str() {
                Some("video") => "video",
                Some("audio") => "audio",
                _ => "image",
            };
            refs.push((r["name"].as_str().unwrap_or("").to_string(), self.upload(&s, store, r["asset"].as_str().unwrap_or("")).await?, kind.to_string()));
        }
        // 导演台：分镜按顺序来，素材按模式带
        let mut shots = vec![];
        for x in b["shots"].as_array().into_iter().flatten().take(13) {
            let mut shot = crate::director::Shot { text: s_of(&x["text"]), seconds: x["seconds"].as_f64().unwrap_or(0.0), ..Default::default() };
            for (k, to) in [("start", &mut shot.start), ("end", &mut shot.end)] {
                if let Some(a) = x[k].as_str() {
                    *to = Some(self.upload(&s, store, a).await?);
                }
            }
            for (k, to) in [("images", &mut shot.images), ("videos", &mut shot.videos), ("audios", &mut shot.audios)] {
                for a in x[k].as_array().into_iter().flatten().take(9).filter_map(Value::as_str) {
                    to.push(self.upload(&s, store, a).await?);
                }
            }
            shots.push(shot);
        }
        let seed = (uuid::Uuid::new_v4().as_u128() as u32) >> 1;
        let api = f.fill(&Fill { prompt: b["prompt"].as_str().unwrap_or(""), files: &files, refs: &refs, options: &b["options"], shots: &shots, trims: &b["trims"], seed })?;
        // 任务号由编号推出：提交后断线也能按它查
        let prompt_id = uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, id.as_bytes()).to_string();
        let rec = Rec { prompt_id: prompt_id.clone(), session: s.key.clone(), workflow: f.id().into(), output: f.media().into(), results: None, cancelled: false, failed: None, title: Some(s_of(&f.public["name"])), at: 0, warn: None };
        self.tasks.lock().unwrap().insert(id.clone(), rec);
        self.save_tasks()?;
        let titles = api.iter().map(|(k, n)| (k.clone(), n["_meta"]["title"].as_str().or(n["class_type"].as_str()).unwrap_or(k).to_string())).collect();
        self.live.lock().unwrap().insert(prompt_id.clone(), Live { titles, total: api.len(), ..Default::default() });
        let r = s.comfy.post("/prompt", &json!({"prompt": api, "prompt_id": prompt_id, "client_id": s.client})).await;
        match r {
            Ok(r) if r.status == 200 => {
                // 老版本可能不认自带的任务号，以返回的为准
                if let Some(p) = r.json()?["prompt_id"].as_str() {
                    let mut l = self.live.lock().unwrap();
                    if let Some(x) = l.remove(&prompt_id) {
                        l.insert(p.into(), x);
                    }
                    drop(l);
                    if let Some(t) = self.tasks.lock().unwrap().get_mut(&id) {
                        t.prompt_id = p.into();
                    }
                    self.save_tasks()?;
                }
                self.view(&id, "queued", 0)
            }
            Ok(r) => {
                let m = reject_for(&r.json().unwrap_or(Value::Null), s.local);
                self.tasks.lock().unwrap().remove(&id);
                self.save_tasks()?;
                Err(err("REJECTED", &m))
            }
            Err(e) => Err(e), // 不确定有没有收到：保留记录，之后按任务号查
        }
    }
    fn lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks.lock().unwrap().entry(id.into()).or_default().clone()
    }
    fn view(&self, id: &str, status: &str, ahead: usize) -> Res<Value> {
        let t = self.tasks.lock().unwrap().get(id).cloned().ok_or_else(|| err("UNKNOWN_TASK", "结果未知，请确认后再重新生成"))?;
        let mut l = self.live.lock().unwrap();
        let (progress, stage) = match (status, l.get(&t.prompt_id)) {
            ("running", Some(x)) => stage(x),
            ("running" | "queued", _) => (Value::Null, Value::Null),
            _ => {
                l.remove(&t.prompt_id); // 结束了就不用再记
                (Value::Null, Value::Null)
            }
        };
        drop(l);
        Ok(json!({"id": id, "workflowId": t.workflow, "output": t.output, "status": status, "progress": progress, "stage": stage, "ahead": ahead, "results": t.results, "message": t.failed, "warn": t.warn}))
    }
    fn fail(&self, id: &str, m: &str) -> Res<Value> {
        if let Some(t) = self.tasks.lock().unwrap().get_mut(id) {
            t.failed = Some(m.into());
        }
        self.save_tasks()?;
        self.view(id, "failed", 0)
    }
    pub async fn task(&self, store: &Store, id: &str) -> Res<Value> {
        let lock = self.lock(id);
        let _g = lock.lock().await;
        self.query(store, id).await
    }
    async fn query(&self, store: &Store, id: &str) -> Res<Value> {
        let t = self.tasks.lock().unwrap().get(id).cloned().ok_or_else(|| err("UNKNOWN_TASK", "结果未知，请确认后再重新生成"))?;
        if t.results.is_some() {
            return self.view(id, "done", 0);
        }
        if t.failed.is_some() {
            return self.view(id, "failed", 0);
        }
        if t.cancelled {
            return self.view(id, "cancelled", 0);
        }
        let s = self.current().ok_or_else(|| err("LOST", "和实例的连接断了，重新连上后会继续取结果"))?;
        if s.key != t.session {
            return Err(err("OTHER_INSTANCE", "任务在另一台实例上，连回那台后才能取结果"));
        }
        let h = s.comfy.get(&format!("/history/{}", enc(&t.prompt_id))).await?.json()?;
        let e = &h[&t.prompt_id];
        if e.is_object() {
            if e["status"]["status_str"] == json!("error") {
                return self.fail(id, &execution_error_for(&e["status"]["messages"], s.local));
            }
            let f = s.flows.iter().find(|f| f.id() == t.workflow);
            let mut results = self.collect(&s, store, e, f).await?;
            if results.is_empty() {
                return self.fail(id, "工作流跑完了，但没有产出文件");
            }
            // 全部取回后再按日期存一份；存不进去不影响结果
            let title = t.title.clone().or_else(|| f.map(|f| s_of(&f.public["name"]))).unwrap_or_else(|| "结果".into());
            let mut warn = None;
            for r in results.iter_mut().filter(|r| r["name"].is_string()) {
                let full = r["label"].as_str().map_or(title.clone(), |l| format!("{title}-{l}"));
                match store.export(r["name"].as_str().unwrap_or(""), &full) {
                    Ok(p) => r["file"] = json!(p),
                    Err(e) => warn = Some(e.message),
                }
            }
            if let Some(x) = self.tasks.lock().unwrap().get_mut(id) {
                x.results = Some(results);
                x.at = now();
                x.warn = warn;
            }
            self.save_tasks()?;
            return self.view(id, "done", 0);
        }
        let q = s.comfy.get("/queue").await?.json()?;
        let has = |k: &str| q[k].as_array().and_then(|a| a.iter().position(|x| x[1] == json!(t.prompt_id)));
        if has("queue_running").is_some() {
            return self.view(id, "running", 0);
        }
        if let Some(p) = q["queue_pending"].as_array().and_then(|a| {
            let me = a.iter().find(|x| x[1] == json!(t.prompt_id))?[0].as_f64()?;
            Some(a.iter().filter(|x| x[0].as_f64().is_some_and(|n| n < me)).count())
        }) {
            let run = q["queue_running"].as_array().map_or(0, Vec::len);
            return self.view(id, "queued", p + run);
        }
        // 可能刚好跑完：再看一次历史，还没有就是丢了
        let h = s.comfy.get(&format!("/history/{}", enc(&t.prompt_id))).await?.json()?;
        if h[&t.prompt_id].is_object() {
            return self.view(id, "running", 0);
        }
        Err(err("UNKNOWN_TASK", "实例里查不到这个任务（可能重启过），请确认后再重新生成"))
    }
    /// 全部下载完才算完成
    async fn collect(&self, s: &Session, store: &Store, e: &Value, f: Option<&Flow>) -> Res<Vec<Value>> {
        let mut out = vec![];
        let empty = Map::new();
        let got = e["outputs"].as_object().unwrap_or(&empty);
        // 按工作流里的输出顺序排，不按完成先后
        let order: Vec<&String> = match f {
            Some(f) => f.outputs.iter().filter(|o| got.contains_key(*o)).collect(),
            None => got.keys().collect(),
        };
        for node in order {
            let (o, label) = (&got[node], f.and_then(|f| f.label(node)));
            for (k, list) in o.as_object().unwrap_or(&empty) {
                for x in list.as_array().into_iter().flatten() {
                    if let Some(t) = x.as_str().filter(|_| k == "text" || k == "string") {
                        out.push(json!({"type": "text", "text": t, "label": label}));
                        continue;
                    }
                    let (Some(name), false) = (x["filename"].as_str(), x["type"] == json!("temp")) else { continue };
                    let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
                    let Some(ty) = crate::store::type_of(&ext) else { continue };
                    let path = format!("/view?filename={}&subfolder={}&type={}", enc(name), enc(x["subfolder"].as_str().unwrap_or("")), enc(x["type"].as_str().unwrap_or("output")));
                    let r = s.comfy.request("GET", &path, None, Bytes::new(), 900).await?;
                    if r.status != 200 || r.body.is_empty() {
                        return Err(err("LOST", "结果下载不完整，稍后会重试"));
                    }
                    let a = store.put_asset(ty, &media::strip(&ext, r.body.to_vec()))?;
                    out.push(json!({"type": ty.split('/').next(), "name": a["name"], "label": label}));
                }
            }
        }
        Ok(out)
    }
    /// 实例上的任务顺序：先是正在跑的，再按排队先后。不是本软件提交的只给个占位
    pub async fn queue(&self) -> Res<Value> {
        let s = self.need()?;
        let q = s.comfy.get("/queue").await?.json()?;
        let mut l: Vec<(bool, f64, &str)> = vec![];
        for (k, run) in [("queue_running", true), ("queue_pending", false)] {
            l.extend(q[k].as_array().into_iter().flatten().map(|x| (run, x[0].as_f64().unwrap_or(0.0), x[1].as_str().unwrap_or(""))));
        }
        l.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.total_cmp(&b.1)));
        let t = self.tasks.lock().unwrap();
        let rows = l.into_iter().map(|(run, _, p)| {
            let mine = t.iter().find(|(_, r)| r.prompt_id == p && r.session == s.key && r.results.is_none() && r.failed.is_none() && !r.cancelled);
            json!({"key": p, "id": mine.map(|m| m.0), "title": mine.and_then(|m| m.1.title.as_deref()), "output": mine.map(|m| &m.1.output), "status": if run { "running" } else { "queued" }})
        });
        Ok(Value::Array(rows.collect()))
    }
    pub async fn cancel(&self, store: &Store, id: &str) -> Res<Value> {
        let lock = self.lock(id);
        let _g = lock.lock().await;
        let v = self.query(store, id).await?;
        if !matches!(v["status"].as_str(), Some("queued" | "running")) {
            return Ok(v);
        }
        let s = self.need()?;
        let p = self.tasks.lock().unwrap()[id].prompt_id.clone();
        // 只动自己的任务：排队的按号删，运行中的按号中断
        s.comfy.post("/queue", &json!({"delete": [p]})).await?;
        // 删的时候可能刚好轮到它，再看一眼
        let running = v["status"] == json!("running") || s.comfy.get("/queue").await?.json()?["queue_running"].as_array().is_some_and(|a| a.iter().any(|x| x[1] == json!(p)));
        if running {
            s.comfy.post("/interrupt", &json!({"prompt_id": p})).await?;
        }
        if let Some(t) = self.tasks.lock().unwrap().get_mut(id) {
            t.cancelled = true;
        }
        self.save_tasks()?;
        self.view(id, "cancelled", 0)
    }
}

impl Engine {
    /// 一直开着到 ComfyUI 的 WebSocket，收执行进度；断了过几秒重连
    fn watch(&self, client: String) {
        let gen = self.gen.fetch_add(1, Ordering::SeqCst) + 1;
        let (g, cur, live) = (self.gen.clone(), self.cur.clone(), self.live.clone());
        tauri::async_runtime::spawn(async move {
            use futures_util::StreamExt;
            while g.load(Ordering::SeqCst) == gen {
                let Some(s) = cur.lock().unwrap().as_ref().and_then(Weak::upgrade) else { break };
                let port = s.comfy.port;
                let io = s.comfy.stream().await;
                drop(s);
                if let Ok(io) = io {
                    let url = format!("ws://127.0.0.1:{port}/ws?clientId={client}");
                    if let Ok(Ok((mut ws, _))) = tokio::time::timeout(Duration::from_secs(20), tokio_tungstenite::client_async(url, io)).await {
                        // 太久没消息也重连一次，免得连接悄悄断了还在等
                        while let Ok(Some(Ok(m))) = tokio::time::timeout(Duration::from_secs(120), ws.next()).await {
                            if g.load(Ordering::SeqCst) != gen {
                                return;
                            }
                            if let tokio_tungstenite::tungstenite::Message::Text(t) = m {
                                if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                                    on_message(&mut live.lock().unwrap(), &v);
                                }
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        });
    }
}
/// 移到回收站；测试里直接删，不往用户的回收站里放东西
#[cfg(not(test))]
fn to_bin(f: &Path) -> Result<(), ()> {
    trash::delete(f).map_err(|_| ())
}
#[cfg(test)]
fn to_bin(f: &Path) -> Result<(), ()> {
    std::fs::remove_file(f).map_err(|_| ())
}
/// ComfyUI 的执行消息记到对应任务上
fn on_message(live: &mut HashMap<String, Live>, m: &Value) {
    let d = &m["data"];
    let Some(l) = d["prompt_id"].as_str().and_then(|p| live.get_mut(p)) else { return };
    let id = |v: &Value| v.as_str().map(String::from).or_else(|| v.as_i64().map(|x| x.to_string()));
    match m["type"].as_str().unwrap_or("") {
        "execution_cached" => l.done.extend(d["nodes"].as_array().into_iter().flatten().filter_map(id)),
        "executing" => {
            if let Some(prev) = l.node.take() {
                l.done.insert(prev);
            }
            l.node = id(&d["node"]);
            (l.value, l.max) = (0.0, 0.0);
        }
        "progress" => {
            if let Some(n) = id(&d["node"]) {
                l.node = Some(n);
            }
            (l.value, l.max) = (d["value"].as_f64().unwrap_or(0.0), d["max"].as_f64().unwrap_or(0.0));
        }
        "executed" => l.done.extend(id(&d["node"])),
        // 新版 ComfyUI 一次给出所有节点的状态
        "progress_state" => {
            for (k, v) in d["nodes"].as_object().into_iter().flatten() {
                let k = id(&v["display_node_id"]).filter(|x| l.titles.contains_key(x)).unwrap_or_else(|| k.clone());
                match v["state"].as_str() {
                    Some("finished") => {
                        l.done.insert(k);
                    }
                    Some("running") => {
                        (l.value, l.max) = (v["value"].as_f64().unwrap_or(0.0), v["max"].as_f64().unwrap_or(0.0));
                        l.node = Some(k);
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}
/// 百分比，以及“第几个节点、在做什么”
fn stage(l: &Live) -> (Value, Value) {
    let total = l.total.max(1);
    let done = l.done.iter().filter(|k| l.titles.contains_key(*k)).count().min(total);
    let running = l.node.as_ref().filter(|n| !l.done.contains(*n));
    let step = if running.is_some() && l.max > 0.0 { (l.value / l.max).clamp(0.0, 1.0) } else { 0.0 };
    let pct = (((done as f64 + step) / total as f64) * 100.0).floor().min(99.0);
    let title = running.map(|n| l.titles.get(n).cloned().unwrap_or_else(|| n.clone()));
    let st = json!({"done": done, "total": total, "node": title, "value": l.value, "max": if running.is_some() { l.max } else { 0.0 }});
    (json!(pct), st)
}
fn s_of(v: &Value) -> String {
    v.as_str().unwrap_or("").into()
}
fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}
fn read(store: &Store, asset: &str) -> Res<(&'static str, Vec<u8>)> {
    store.read_asset(asset, None).map(|x| (x.0, x.1)).ok_or_else(|| err("NOT_FOUND", "素材文件不见了"))
}
/// 先和镜像的鉴权插件握手，通过了才解析工作流。另外返回镜像名。
/// 云端（云扉/仙宫云）始终校验慎银镜像；本机麒扉模式完全跳过镜像鉴权，任意镜像都能直接用。
async fn load(c: &Comfy, key: &[u8], image: Option<&str>, skip_image_auth: bool) -> Res<(Vec<Flow>, String)> {
    let seal = if skip_image_auth {
        LOCAL_LABEL.into()
    } else {
        let nonce = auth::nonce();
        let r = c.post(auth::PATH, &json!({"nonce": nonce})).await?;
        if matches!(r.status, 404 | 405) {
            return Err(auth::missing()); // 云端没装插件
        }
        if r.status != 200 {
            return Err(err("COMFY", "镜像鉴权没有响应，稍后再试"));
        }
        License::open(key, &nonce, &r.body, image)?.name
    };
    let oi = c.get("/object_info").await?.json()?;
    let lr = c.get("/userdata?dir=workflows&recurse=true&split=false&full_info=true").await?;
    // 未修改过的本机 ComfyUI 若还没有 workflows/ 目录可能返回 404，视为暂无工作流而非连接失败
    let l = if lr.status == 200 { lr.json().unwrap_or(Value::Null) } else if skip_image_auth && matches!(lr.status, 404 | 405) { Value::Array(vec![]) } else { lr.json()? };
    let all: Vec<&str> = l.as_array().into_iter().flatten().filter_map(|f| f["path"].as_str()).filter(|p| p.ends_with(".json")).collect();
    // 有“按用途分类”就只读它和根目录下直接放的（用户自己加的定制工作流）；
    // 别的分类文件夹是同一批工作流换个分法，不重复读。多参考工作流放哪都认
    let by_use = all.iter().any(|p| p.starts_with(FOLDER));
    let mut flows: Vec<Flow> = vec![];
    for p in all {
        let stem = p.rsplit('/').next().unwrap_or(p).trim_end_matches(".json");
        let multi = stem.starts_with("多参考生视频");
        if by_use && !p.starts_with(FOLDER) && !multi && p.contains('/') {
            continue;
        }
        let dir = p.rsplit('/').nth(1).unwrap_or("");
        let cat = if multi { "生成视频" } else if dir.is_empty() { "全部工作流" } else { dir };
        let r = c.get(&format!("/userdata/{}", enc(&format!("workflows/{p}")))).await?;
        let Ok(j) = r.json() else { continue };
        if let Some(f) = analyse(stem, cat, &j, &oi) {
            if !flows.iter().any(|x| x.id() == f.id()) {
                flows.push(f);
            }
        }
    }
    Ok((flows, seal))
}
fn missing_model_msg(m: &str, local: bool) -> String {
    if local {
        format!("本机实例里缺模型 {m}，请在麒扉镜像中补齐模型")
    } else {
        format!("实例里缺模型 {m}，先同步云扉公模库")
    }
}
#[cfg(test)]
fn reject(v: &Value) -> String {
    reject_for(v, false)
}
fn reject_for(v: &Value, local: bool) -> String {
    for n in v["node_errors"].as_object().into_iter().flat_map(|m| m.values()) {
        if let Some(e) = n["errors"].get(0) {
            let d = e["details"].as_str().unwrap_or("");
            if e["type"] == json!("value_not_in_list") || d.contains("not in") {
                if let Some(m) = model_name(d) {
                    return missing_model_msg(m, local);
                }
            }
            return why(n["class_type"].as_str().unwrap_or(""), e);
        }
    }
    format!("工作流被拒绝：{}", v["error"]["message"].as_str().unwrap_or("未知原因"))
}
/// ComfyUI 的单条校验错误翻成人话。超出范围这类的原因在 message 里，details 往往只有输入名
fn why(class: &str, e: &Value) -> String {
    let (ty, msg, det) = (e["type"].as_str().unwrap_or(""), e["message"].as_str().unwrap_or("").trim(), e["details"].as_str().unwrap_or("").trim());
    let input = det.split(',').next().unwrap_or("").trim();
    let nums: Vec<&str> = msg.split(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-')).filter(|x| !x.is_empty() && x.parse::<f64>().is_ok()).collect();
    match (ty, nums.as_slice()) {
        ("value_bigger_than_max", [v, m, ..]) => format!("工作流被拒绝：{class} 的 {input} 是 {v}，这台实例最大只能 {m}，把尺寸或数值调小一点"),
        ("value_smaller_than_min", [v, m, ..]) => format!("工作流被拒绝：{class} 的 {input} 是 {v}，这台实例最小要 {m}，把尺寸或数值调大一点"),
        ("required_input_missing", _) => format!("工作流被拒绝：{class} 缺少输入 {input}，这条工作流在这台实例上可能和画布认的版本不一样，重新读取工作流再试"),
        _ => {
            let extra = [det, msg].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join("：");
            format!("工作流被拒绝：{class} {extra}")
        }
    }
}
/// 从报错里找模型文件名
fn model_name(t: &str) -> Option<&str> {
    t.split(|c: char| "'\"\n[](),".contains(c)).map(str::trim).find_map(|w| {
        let w = w.rsplit(['/', '\\']).next()?;
        [".safetensors", ".pth", ".pt", ".ckpt", ".gguf", ".onnx"].iter().any(|e| w.ends_with(e)).then_some(w)
    })
}
#[cfg(test)]
fn execution_error(m: &Value) -> String {
    execution_error_for(m, false)
}
fn execution_error_for(m: &Value, local: bool) -> String {
    for x in m.as_array().into_iter().flatten() {
        match x[0].as_str() {
            Some("execution_interrupted") => return "任务被中断".into(),
            Some("execution_error") => {
                let t = x[1]["exception_message"].as_str().unwrap_or("").trim();
                let low = t.to_lowercase();
                if low.contains("out of memory") || low.contains("allocation on device") {
                    return "显存不够。降低分辨率或时长，或换显存更大的实例".into();
                }
                if low.contains("no such file") || low.contains("not found") || low.contains("not in list") || low.contains("does not exist") || low.contains("is in list") {
                    if let Some(m) = model_name(t) {
                        return missing_model_msg(m, local);
                    }
                }
                return format!("{} 出错：{}", x[1]["node_type"].as_str().unwrap_or("节点"), t.lines().next().unwrap_or("").chars().take(160).collect::<String>());
            }
            _ => {}
        }
    }
    "执行失败".into()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    pub type Log = Arc<Mutex<Vec<String>>>;
    pub type Routes = Arc<Mutex<Vec<(String, Vec<u8>)>>>;
    /// 假 ComfyUI：按请求开头匹配，返回 (地址, 日志, 可改的路由)
    pub async fn comfy(r: Vec<(&str, Vec<u8>)>) -> (String, Log, Routes) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = l.local_addr().unwrap().to_string();
        let routes: Routes = Arc::new(Mutex::new(r.into_iter().map(|(k, v)| (k.to_string(), v)).collect()));
        let log: Log = Default::default();
        let (rt, lg) = (routes.clone(), log.clone());
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                let (rt, lg) = (rt.clone(), lg.clone());
                tokio::spawn(async move {
                    let mut got = vec![];
                    let mut b = vec![0u8; 65536];
                    loop {
                        let n = s.read(&mut b).await.unwrap_or(0);
                        got.extend_from_slice(&b[..n]);
                        let t = String::from_utf8_lossy(&got).to_string();
                        if let Some(h) = got.windows(4).position(|w| w == b"\r\n\r\n") {
                            let len = t.to_lowercase().split("content-length: ").nth(1).and_then(|x| x.split("\r\n").next().unwrap().parse::<usize>().ok()).unwrap_or(0);
                            if got.len() >= h + 4 + len {
                                break;
                            }
                        }
                        if n == 0 {
                            return;
                        }
                    }
                    let t = String::from_utf8_lossy(&got).to_string();
                    let hit = rt.lock().unwrap().iter().find(|r| t.starts_with(&r.0)).map(|r| r.1.clone());
                    // 正规插件：按题目当场作答
                    let hit = hit.map(|d| if d == b"plugin" { auth::tests::answer(&[], &t.split("\"nonce\":\"").nth(1).unwrap()[..64]) } else { d });
                    lg.lock().unwrap().push(t);
                    let (c, d) = hit.map_or((404, b"{}".to_vec()), |d| (200, d));
                    let _ = s.write_all(format!("HTTP/1.1 {c} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", d.len()).as_bytes()).await;
                    let _ = s.write_all(&d).await;
                });
            }
        });
        (a, log, routes)
    }
    fn engine(d: PathBuf) -> Engine {
        Engine { key: auth::tests::test_key(), ..Engine::new(d) }
    }
    /// 被拒绝的原因说清楚：超出范围的看 message，不只是输入名
    #[test]
    fn rejections_are_readable() {
        let r = |e: Value| reject(&json!({"node_errors": {"85": {"class_type": "EmptyFlux2LatentImage", "errors": [e]}}}));
        assert_eq!(r(json!({"type": "value_bigger_than_max", "message": "Value 1920 bigger than max of 1536", "details": "width"})), "工作流被拒绝：EmptyFlux2LatentImage 的 width 是 1920，这台实例最大只能 1536，把尺寸或数值调小一点");
        assert!(r(json!({"type": "required_input_missing", "message": "Required input is missing", "details": "width"})).contains("缺少输入 width"));
        assert_eq!(r(json!({"type": "odd", "message": "坏了", "details": "width"})), "工作流被拒绝：EmptyFlux2LatentImage width：坏了");
    }
    /// 输出文件夹里删掉的不再列；在资产里删的移进回收站
    #[test]
    fn outputs_follow_folder_and_delete() {
        let dir = std::env::temp_dir().join(format!("cc-out-{}", uuid::Uuid::new_v4()));
        let store = Store::new(dir.clone());
        let e = engine(dir.clone());
        let out = dir.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let mut results = vec![];
        for i in 0..3u8 {
            let a = store.put_asset("image/png", &[i, 1, 2]).unwrap()["name"].as_str().unwrap().to_string();
            let f = out.join(format!("结果{i}.png"));
            std::fs::write(&f, b"x").unwrap();
            results.push(json!({"type": "image", "name": a, "file": f.to_string_lossy()}));
        }
        e.tasks.lock().unwrap().insert("t".into(), Rec { prompt_id: "p".into(), session: "s".into(), workflow: "w".into(), output: "image".into(), results: Some(results), cancelled: false, failed: None, title: None, at: 1, warn: None });
        let ids = |e: &Engine| e.outputs(&store).as_array().unwrap().iter().map(|x| x["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(ids(&e), ["t-0", "t-1", "t-2"]);
        std::fs::remove_file(out.join("结果1.png")).unwrap(); // 用户在文件夹里删了
        assert_eq!(ids(&e), ["t-0", "t-2"]);
        assert_eq!(e.delete_outputs(&["t-2", "不存在-9"]).unwrap()["deleted"], 1);
        assert_eq!(ids(&e), ["t-0"]);
        assert!(!out.join("结果2.png").exists()); // 进了回收站
        assert_eq!(ids(&engine(dir.clone())), ["t-0"]); // 重开还记得
        let _ = std::fs::remove_dir_all(dir);
    }
    const SEAL: &str = "POST /canvas-auth";
    fn seal() -> (&'static str, Vec<u8>) {
        (SEAL, b"plugin".to_vec())
    }
    #[tokio::test]
    async fn only_our_images() {
        let base = vec![
            ("GET /system_stats", js(json!({"system": {}, "devices": [{}]}))),
            ("GET /object_info", js(json!({}))),
            ("GET /userdata?", js(json!([{"path": "甲.json"}]))),
            ("GET /userdata/", js(json!({"nodes": [], "links": []}))),
        ];
        let old = auth::tests::answer(&[], &auth::nonce());
        for (extra, ok) in [(None, false), (Some(b"{}".to_vec()), false), (Some(old), false), (Some(b"plugin".to_vec()), true)] {
            let mut r = base.clone();
            r.extend(extra.map(|x| (SEAL, x)));
            let (a, log, _) = comfy(r).await;
            let e = engine(std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4())));
            let x = e.attach("k".into(), "n".into(), None, Comfy::tcp(a)).await;
            let n = log.lock().unwrap().iter().filter(|l| l.starts_with("GET /userdata/")).count();
            assert_eq!((x.is_ok(), e.current().is_some(), n), (ok, ok, usize::from(ok))); // 没通过就不去读工作流
            match x {
                Ok(v) => assert_eq!(v["info"]["image"], "慎银镜像"),
                Err(x) => assert_eq!(x.code, "IMAGE"),
            }
        }
    }
    fn js(v: Value) -> Vec<u8> {
        v.to_string().into_bytes()
    }
    #[tokio::test]
    async fn run_collect_resume_and_cancel() {
        let dir = std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4()));
        let store = Store::new(dir.clone());
        let oi = json!({"LoadImage": {"input": {"required": {"image": [["a.png"], {"image_upload": true}]}}}, "Up": {"input": {"required": {"image": ["IMAGE"], "seed": ["INT", {}]}}}, "SaveImage": {"input": {"required": {"images": ["IMAGE"]}}}});
        let wf = json!({"nodes": [{"id": 1, "type": "LoadImage", "widgets_values": ["x.png", "image"]}, {"id": 2, "type": "Up", "widgets_values": [5, "fixed"], "inputs": [{"name": "image", "link": 1}]}, {"id": 3, "type": "SaveImage", "inputs": [{"name": "images", "link": 2}]}], "links": [[1,1,0,2,0,"IMAGE"],[2,2,0,3,0,"IMAGE"]]});
        let path = format!("{FOLDER}变清晰/放大丨甲.json");
        let (a, log, routes) = comfy(vec![
            ("GET /system_stats", js(json!({"system": {"comfyui_version": "0.42"}, "devices": [{"name": "cuda:0 NVIDIA GeForce RTX 5090 : x", "vram_total": 34359738368u64}]}))),
            ("GET /object_info", js(oi)),
            ("GET /userdata?", js(json!([{"path": path}, {"path": "别处/乙.json"}, {"path": "丙丨定制.json"}]))),
            seal(),
            ("GET /userdata/", js(wf)),
            ("POST /upload/image", js(json!({"name": "up.png"}))),
            ("POST /prompt", js(json!({"prompt_id": "P"}))),
            ("GET /queue", js(json!({"queue_running": [[0, "other"]], "queue_pending": [[2, "P"], [1, "q"]]}))),
            ("GET /history", js(json!({}))),
            ("POST /", js(json!({}))),
        ]).await;
        store.set_output(&dir.join("out")).unwrap();
        let e = engine(dir.clone());
        assert_eq!(e.submit(&store, &json!({"clientTaskId": "t", "workflowId": "x"})).await.unwrap_err().code, "NOT_CONNECTED");
        let st = e.attach("aigate:1".into(), "测试实例".into(), None, Comfy::tcp(a.clone())).await.unwrap();
        assert_eq!((st["info"]["gpu"].as_str(), st["workflows"].as_u64()), (Some("RTX 5090"), Some(2))); // 根目录的“丙”也读，“别处/乙”不读
        let w = e.workflows().unwrap()["workflows"][0].clone();
        let asset = store.put_asset("image/png", b"abc").unwrap()["name"].clone();
        let body = json!({"clientTaskId": "t", "workflowId": w["id"], "inputs": {"in_1": asset}});
        assert_eq!(e.submit(&store, &body).await.unwrap()["status"], "queued");
        let again = e.submit(&store, &body).await.unwrap();
        assert_eq!((again["status"].as_str(), again["ahead"].as_u64()), (Some("queued"), Some(2)));
        assert_eq!(log.lock().unwrap().iter().filter(|l| l.starts_with("POST /prompt")).count(), 1);
        assert!(log.lock().unwrap().iter().any(|l| l.starts_with("POST /prompt") && l.contains("up.png")));
        // 重启软件后凭编号继续取
        let e2 = engine(dir.clone());
        assert_eq!(e2.task(&store, "t").await.unwrap_err().code, "LOST");
        e2.attach("aigate:2".into(), "别台".into(), None, Comfy::tcp(a.clone())).await.unwrap();
        assert_eq!(e2.task(&store, "t").await.unwrap_err().code, "OTHER_INSTANCE");
        e2.attach("aigate:1".into(), "测试实例".into(), None, Comfy::tcp(a)).await.unwrap();
        routes.lock().unwrap().retain(|r| r.0 != "GET /history");
        routes.lock().unwrap().push(("GET /history".into(), js(json!({"P": {"status": {"status_str": "success"}, "outputs": {"3": {"images": [{"filename": "o.png", "subfolder": "", "type": "output"}]}, "9": {"images": [{"filename": "预览.png", "type": "output"}]}}}}))));
        assert_eq!(e2.task(&store, "t").await.unwrap_err().code, "LOST"); // /view 还没好：不算完成
        routes.lock().unwrap().push(("GET /view?filename=o".into(), b"\x89PNG\r\n\x1a\n".to_vec()));
        let d = e2.task(&store, "t").await.unwrap();
        assert_eq!((d["status"].as_str(), d["results"].as_array().unwrap().len()), (Some("done"), 1));
        let file = d["results"][0]["file"].as_str().unwrap();
        assert!(std::path::Path::new(file).exists() && file.contains("放大-甲"), "{file}");
        let o = e2.outputs(&store);
        assert_eq!((o[0]["title"].as_str(), o[0]["type"].as_str(), o.as_array().unwrap().len()), (Some("放大丨甲"), Some("image"), 1));
        assert!(e2.reveal("没有-0").is_err());
        e2.task(&store, "t").await.unwrap(); // 再查不会重复存
        assert_eq!(std::fs::read_dir(std::path::Path::new(file).parent().unwrap()).unwrap().count(), 1);
        // 取消：只按自己的任务号
        routes.lock().unwrap().retain(|r| !r.0.starts_with("GET /history") && !r.0.starts_with("GET /queue"));
        routes.lock().unwrap().push(("GET /history".into(), js(json!({}))));
        routes.lock().unwrap().push(("GET /queue".into(), js(json!({"queue_running": [[0, "P"]], "queue_pending": []}))));
        e2.submit(&store, &json!({"clientTaskId": "t2", "workflowId": w["id"], "inputs": {"in_1": asset}})).await.unwrap();
        let l = e2.queue().await.unwrap();
        assert_eq!((l[0]["id"].as_str(), l[0]["status"].as_str(), l[0]["title"].as_str()), (Some("t2"), Some("running"), Some("放大丨甲")));
        assert_eq!(e2.cancel(&store, "t2").await.unwrap()["status"], "cancelled");
        assert!(log.lock().unwrap().iter().any(|l| l.starts_with("POST /interrupt") && l.contains("\"prompt_id\":\"P\"")));
        assert!(!std::fs::read_to_string(dir.join("tasks.json")).unwrap().contains("class_type"));
        assert!(e2.refresh().await.is_ok());
        // 进阶介绍：缺的素材给空，其余照常
        let pro = json!({"nodes": [{"id": 1, "type": "LoadImage", "title": "联系方式", "widgets_values": ["微信 1.png", "image"]}, {"id": 2, "type": "LoadImage", "title": "效果展示", "widgets_values": ["缺.png", "image"]}]});
        {
            let mut r = routes.lock().unwrap();
            r.retain(|x| x.0 != "GET /userdata/");
            r.push(("GET /userdata/".into(), js(pro)));
            r.push((format!("GET /view?filename={}", enc("微信 1.png")), b"\x89PNG\r\n\x1a\n".to_vec()));
        }
        e2.refresh().await.unwrap();
        let w = e2.workflows().unwrap()["workflows"][0].clone();
        assert_eq!(w["status"], "pro");
        let id = w["id"].as_str().unwrap();
        assert!(e2.pro(&store, id, 0, false).await.unwrap()["name"].is_null());
        assert!(e2.pro(&store, id, 1, false).await.unwrap()["name"].is_string());
        let n = || log.lock().unwrap().iter().filter(|l| l.contains("type=input") && l.starts_with(&format!("GET /view?filename={}", enc("微信 1.png")))).count();
        let before = n();
        assert_eq!(e2.pro(&store, id, 1, false).await.unwrap()["cached"], true);
        assert_eq!(n(), before); // 第二次不再下载
        e2.pro(&store, id, 1, true).await.unwrap();
        assert_eq!(n(), before + 1);
        assert!(e2.pro(&store, id, 9, false).await.is_err());
        assert!(e2.submit(&store, &json!({"clientTaskId": "t9", "workflowId": w["id"]})).await.is_err());
    }
    #[tokio::test]
    async fn mask_and_output_choice() {
        let dir = std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4()));
        let store = Store::new(dir.clone());
        let oi = json!({"LoadImage": {"input": {"required": {"image": [["a.png"], {"image_upload": true}]}}}, "Cut": {"input": {"required": {"image": ["IMAGE"], "mask": ["MASK"]}}}, "SaveImage": {"input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING", {}]}}}});
        let wf = json!({"nodes": [{"id": 1, "type": "LoadImage", "widgets_values": ["x.png", "image"]}, {"id": 2, "type": "Cut", "inputs": [{"name": "image", "link": 1}, {"name": "mask", "link": 2}]},
            {"id": 3, "type": "SaveImage", "widgets_values": ["甲/成品丨x"], "inputs": [{"name": "images", "link": 3}]}, {"id": 4, "type": "SaveImage", "widgets_values": ["甲/原图丨x"], "inputs": [{"name": "images", "link": 4}]}],
            "links": [[1,1,0,2,0,"IMAGE"],[2,1,1,2,1,"MASK"],[3,2,0,3,0,"IMAGE"],[4,1,0,4,0,"IMAGE"]]});
        let (a, log, _) = comfy(vec![
            ("GET /system_stats", js(json!({"system": {}, "devices": [{}]}))),
            ("GET /object_info", js(oi)),
            ("GET /userdata?", js(json!([{"path": "甲.json"}]))),
            seal(),
            ("GET /userdata/", js(wf)),
            ("POST /upload/image", js(json!({"name": "up.png"}))),
            ("POST /prompt", js(json!({"prompt_id": "P"}))),
        ]).await;
        let e = engine(dir);
        e.attach("k".into(), "n".into(), None, Comfy::tcp(a)).await.unwrap();
        let w = e.workflows().unwrap()["workflows"][0].clone();
        assert_eq!((w["status"].as_str(), w["inputs"][0]["mask"].as_str()), (Some("ready"), Some("required")));
        assert_eq!(w["options"][0]["values"], json!(["原图", "成品", "全部"]));
        let png = |v: u8| {
            let mut c = std::io::Cursor::new(vec![]);
            image::GrayImage::from_pixel(4, 4, image::Luma([v])).write_to(&mut c, image::ImageFormat::Png).unwrap();
            store.put_asset("image/png", &c.into_inner()).unwrap()["name"].clone()
        };
        let body = |id: &str, masks: Value| json!({"clientTaskId": id, "workflowId": w["id"], "inputs": {"in_1": png(90)}, "masks": masks, "options": {"output": "成品"}});
        assert_eq!(e.submit(&store, &body("a", json!({}))).await.unwrap_err().code, "BAD_REQUEST"); // 必须涂
        assert_eq!(e.submit(&store, &body("b", json!({"in_1": png(0)}))).await.unwrap_err().code, "MASK"); // 空的不算
        e.submit(&store, &body("c", json!({"in_1": png(255)}))).await.unwrap();
        let l = log.lock().unwrap();
        let sent = l.iter().find(|x| x.starts_with("POST /prompt")).unwrap();
        assert!(sent.contains("\"3\":{") && !sent.contains("\"4\":{"), "{sent}"); // 没选的输出不跑
        assert_eq!(l.iter().filter(|x| x.starts_with("POST /upload")).count(), 1);
    }
    #[tokio::test]
    async fn local_mode_skips_image_auth() {
        let oi = json!({"LoadImage": {"input": {"required": {"image": [["a.png"], {"image_upload": true}]}}}, "SaveImage": {"input": {"required": {"images": ["IMAGE"]}}}});
        let wf = json!({"nodes": [{"id": 1, "type": "LoadImage", "widgets_values": ["x.png", "image"]}, {"id": 2, "type": "SaveImage", "inputs": [{"name": "images", "link": 1}]}], "links": [[1,1,0,2,0,"IMAGE"]]});
        // 本机实例完全跳过镜像鉴权，任意镜像都能直接连
        let (addr, log, _) = comfy(vec![
            ("GET /system_stats", js(json!({"system": {"comfyui_version": "0.42"}, "devices": [{"name": "cuda:0 NVIDIA GeForce RTX 4060", "vram_total": 8589934592u64}]}))),
            ("GET /object_info", js(oi.clone())),
            ("GET /userdata?", js(json!([{"path": "图片编辑丨Krea2.json"}]))),
            ("GET /userdata/", js(wf.clone())),
            (SEAL, b"{}".to_vec()),
        ]).await;
        let port: u16 = addr.rsplit(':').next().unwrap().parse().unwrap();
        let e = engine(std::env::temp_dir().join(format!("cc-local-{}", uuid::Uuid::new_v4())));
        let st = e.connect_local(format!("local:{port}"), "图片编辑丨Krea2".into(), port).await.unwrap();
        assert_eq!(st["connected"], true);
        assert_eq!(st["local"], true);
        assert_eq!(st["info"]["image"], LOCAL_LABEL);
        assert_eq!(st["workflows"], 1);
        assert!(!log.lock().unwrap().iter().any(|l| l.starts_with(SEAL)));
        assert!(missing_model_msg("m.safetensors", true).contains("麒扉"));
        // 若本机 ComfyUI 还没有 workflows/ 目录（404），仍应成功连上并返回 0 条工作流
        let (empty_addr, _, _) = comfy(vec![
            ("GET /system_stats", js(json!({"system": {"comfyui_version": "0.42"}, "devices": [{}]}))),
            ("GET /object_info", js(json!({}))),
        ]).await;
        let empty_port: u16 = empty_addr.rsplit(':').next().unwrap().parse().unwrap();
        let st2 = e.connect_local(format!("local:{empty_port}"), "empty".into(), empty_port).await.unwrap();
        assert_eq!((st2["connected"].as_bool(), st2["workflows"].as_u64()), (Some(true), Some(0)));
    }
    #[test]
    fn friendly_errors() {
        assert!(execution_error(&json!([["execution_error", {"exception_message": "CUDA Out of memory", "node_type": "K"}]])).contains("显存不够"));
        assert_eq!(reject(&json!({"node_errors": {"1": {"class_type": "U", "errors": [{"type": "value_not_in_list", "details": "unet_name: 'a/b c.safetensors' not in ['x.safetensors']"}]}}})), "实例里缺模型 b c.safetensors，先同步云扉公模库");
        assert!(execution_error(&json!([["execution_error", {"exception_message": "[Errno 2] No such file or directory: '/root/models/vae/ae.safetensors'", "node_type": "V"}]])).contains("缺模型 ae.safetensors"));
        assert!(!execution_error(&json!([["execution_error", {"exception_message": "Error while deserializing header of a.safetensors", "node_type": "V"}]])).contains("公模库"));
        assert!(reject(&json!({"node_errors": {"1": {"class_type": "UNETLoader", "errors": [{"details": "unet_name: 'x' not in list"}]}}})).contains("UNETLoader"));
    }
}
#[cfg(test)]
mod live_tests {
    use super::*;
    fn live() -> HashMap<String, Live> {
        let titles = [("1", "加载图片"), ("2", "K采样器"), ("3", "VAE解码"), ("4", "保存")].map(|(a, b)| (a.to_string(), b.to_string())).into();
        HashMap::from([("P".to_string(), Live { titles, total: 4, ..Default::default() })])
    }
    #[test]
    fn counts_nodes_and_steps() {
        let mut l = live();
        on_message(&mut l, &json!({"type": "execution_cached", "data": {"prompt_id": "P", "nodes": ["1"]}}));
        on_message(&mut l, &json!({"type": "executing", "data": {"prompt_id": "P", "node": "2"}}));
        on_message(&mut l, &json!({"type": "progress", "data": {"prompt_id": "P", "node": "2", "value": 10, "max": 20}}));
        on_message(&mut l, &json!({"type": "progress", "data": {"prompt_id": "别的", "node": "2", "value": 19, "max": 20}}));
        let (p, s) = stage(&l["P"]);
        assert_eq!((p, s), (json!(37.0), json!({"done": 1, "total": 4, "node": "K采样器", "value": 10.0, "max": 20.0})));
        on_message(&mut l, &json!({"type": "executing", "data": {"prompt_id": "P", "node": "3"}}));
        assert_eq!(stage(&l["P"]).1["node"], json!("VAE解码"));
        assert_eq!(stage(&l["P"]).1["done"], json!(2));
        // 新版一次给全部状态
        on_message(&mut l, &json!({"type": "progress_state", "data": {"prompt_id": "P", "nodes": {"3": {"state": "finished"}, "4": {"state": "running", "value": 0, "max": 1}}}}));
        assert_eq!(stage(&l["P"]).1, json!({"done": 3, "total": 4, "node": "保存", "value": 0.0, "max": 1.0}));
    }
    #[tokio::test]
    async fn websocket_progress() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = l.local_addr().unwrap().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            use futures_util::SinkExt;
            let (s, _) = l.accept().await.unwrap();
            let mut path = String::new();
            let mut ws = tokio_tungstenite::accept_hdr_async(s, |r: &tokio_tungstenite::tungstenite::handshake::server::Request, res| {
                path = r.uri().to_string();
                Ok(res)
            })
            .await
            .unwrap();
            let _ = tx.send(path);
            for m in [json!({"type": "status", "data": {}}), json!({"type": "executing", "data": {"prompt_id": "P", "node": "2"}}), json!({"type": "progress", "data": {"prompt_id": "P", "node": "2", "value": 5, "max": 20}})] {
                ws.send(tokio_tungstenite::tungstenite::Message::Text(m.to_string().into())).await.unwrap();
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let e = Engine::new(std::env::temp_dir());
        let s = Arc::new(Session { key: "k".into(), name: "n".into(), comfy: Comfy::tcp(a), image: None, local: false, flows: vec![], info: Value::Null, client: "course-canvas-x".into() });
        *e.cur.lock().unwrap() = Some(Arc::downgrade(&s));
        *e.session.lock().unwrap() = Some(s);
        e.live.lock().unwrap().extend(live());
        e.watch("course-canvas-x".into());
        assert_eq!(rx.await.unwrap(), "/ws?clientId=course-canvas-x");
        for _ in 0..50 {
            if e.live.lock().unwrap()["P"].max > 0.0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(stage(&e.live.lock().unwrap()["P"]).1["value"], json!(5.0));
        e.disconnect();
    }
}
