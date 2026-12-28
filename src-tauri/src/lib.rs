mod auth;
mod chats;
pub mod llm;
pub mod local;
mod director;
mod refs;
pub mod engine;
pub mod media;
pub mod output;
pub mod platforms;
pub mod store;
pub mod tunnel;
pub mod update;
pub mod workflow;

use percent_encoding::percent_decode_str;
use platforms::{Client, Platform};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use store::Store;
use tauri::{http::Response, ipc::{Channel, InvokeBody, Request}, Manager, State};

#[derive(Debug, Clone, Serialize)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
}
pub type Res<T> = Result<T, ApiError>;
pub fn err(code: &'static str, message: &str) -> ApiError {
    ApiError { code, message: message.into() }
}

/// 令牌存 Windows 凭据管理器
pub trait Secrets: Send + Sync {
    fn get(&self, k: &str) -> Res<Option<String>>;
    fn set(&self, k: &str, v: &str) -> Res<()>;
    fn del(&self, k: &str) -> Res<()>;
}
pub struct Keyring(pub &'static str);
impl Keyring {
    fn entry(&self, k: &str) -> Res<keyring::Entry> {
        keyring::Entry::new(self.0, k).map_err(|_| err("SECRET", "打不开 Windows 凭据管理器"))
    }
}
impl Secrets for Keyring {
    fn get(&self, k: &str) -> Res<Option<String>> {
        match self.entry(k)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(err("SECRET", "读不到保存的令牌，请清除后重新填写")),
        }
    }
    fn set(&self, k: &str, v: &str) -> Res<()> {
        self.entry(k)?.set_password(v).map_err(|e| err("SECRET", if matches!(e, keyring::Error::TooLong(..)) { "令牌太长，凭据管理器存不下" } else { "令牌没有保存成功" }))
    }
    fn del(&self, k: &str) -> Res<()> {
        match self.entry(k)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(err("SECRET", "令牌没有清除成功")),
        }
    }
}

pub struct App {
    store: Store,
    secrets: Box<dyn Secrets>,
    catalog: Vec<Value>,
    engine: engine::Engine,
    llm: llm::Llm,
    chats: chats::Chats,
    documents: PathBuf,
    make: fn(Platform, String) -> Res<Client>,
}

impl App {
    pub fn new(dir: PathBuf, secrets: Box<dyn Secrets>) -> Self {
        let catalog = serde_json::from_str(include_str!("../../bridge/data/catalog.json")).expect("catalog");
        Self { store: Store::new(dir.clone()), llm: llm::Llm::new(&dir), chats: chats::Chats::new(&dir), engine: engine::Engine::new(dir), documents: PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_default()).join("Documents"), secrets, catalog, make: Client::new }
    }
    fn settings(&self) -> Value {
        json!({"dir": self.store.output().map(|p| p.to_string_lossy().into_owned()), "suggested": self.documents.join("冲呀AI画布").join("output").to_string_lossy()})
    }
    async fn accounts(&self, m: &str, p: &[&str], body: &Value) -> Res<Value> {
        let Some(id) = p.first() else {
            return Platform::ALL.into_iter().map(|x| Ok(json!({"id": x.id(), "hasToken": self.secrets.get(x.id())?.is_some()}))).collect::<Res<Vec<_>>>().map(Value::Array);
        };
        let pf = Platform::parse(id)?;
        match (m, &p[1..]) {
            ("PUT", ["token"]) => {
                let t = body["token"].as_str().unwrap_or("").trim();
                let t = t.strip_prefix("Bearer ").unwrap_or(t).trim();
                if !(6..=4096).contains(&t.len()) || !t.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
                    return Err(err("BAD_REQUEST", "令牌格式不对，请检查是否复制完整"));
                }
                let balance = (self.make)(pf, t.into())?.balance().await?; // 先验证，通过才保存
                self.secrets.set(pf.id(), t)?;
                Ok(json!({"ok": true, "balance": balance}))
            }
            ("DELETE", ["token"]) => self.secrets.del(pf.id()).map(|_| json!({"ok": true})),
            (m, rest) => {
                let t = self.secrets.get(pf.id())?.ok_or_else(|| err("NO_TOKEN", "还没有填写令牌"))?;
                let c = (self.make)(pf, t)?;
                match (m, rest) {
                    ("GET", ["overview"]) => Ok(json!({"balance": c.balance().await?, "instances": c.instances().await?, "canIdleStop": c.can_idle_stop()})),
                    ("GET", ["instances", i]) => c.instance(i).await,
                    ("POST", ["instances", i, "shutdown"]) => {
                        if body["confirm"] != json!(true) {
                            return Err(err("BAD_REQUEST", "需要确认关机"));
                        }
                        c.shutdown(i).await.map(|_| json!({"ok": true}))
                    }
                    ("POST", ["instances", i, "release"]) => {
                        if body["confirm"] != json!(true) {
                            return Err(err("BAD_REQUEST", "需要确认释放"));
                        }
                        c.release(i).await?;
                        // 释放的正是连着的这台：断开，并忘掉它的指纹
                        let key = format!("{}:{i}", pf.id());
                        if self.engine.current().is_some_and(|s| s.key == key) {
                            self.engine.disconnect();
                        }
                        let _ = self.engine.forget_host(&key);
                        Ok(json!({"ok": true}))
                    }
                    ("POST", ["instances", i, "connect"]) => {
                        let (name, image, t) = c.ssh_target(i).await?;
                        self.engine.connect(format!("{}:{i}", pf.id()), name, image, t).await
                    }
                    ("DELETE", ["instances", i, "host"]) => self.engine.forget_host(&format!("{}:{i}", pf.id())).map(|_| json!({"ok": true})),
                    ("POST", ["instances", i, "idle-stop"]) => c.idle_stop(i).await.map(|_| json!({"ok": true})),
                    _ => Err(err("NOT_FOUND", "没有这个接口")),
                }
            }
        }
    }
    pub async fn api(&self, method: &str, path: &str, body: Value) -> Res<Value> {
        let parts: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(|s| percent_decode_str(s).decode_utf8_lossy().into_owned()).collect();
        let p: Vec<&str> = parts.iter().map(String::as_str).collect();
        let ok = || json!({"ok": true});
        match (method, p.as_slice()) {
            (m, ["accounts", rest @ ..]) => self.accounts(m, rest, &body).await,
            ("GET", ["local", "instances"]) => Ok(serde_json::to_value(local::discover().await).unwrap_or_else(|_| json!([]))),
            ("POST", ["local", "connect"]) => {
                let port = match (body["port"].as_u64(), body["url"].as_str()) {
                    (Some(p), _) if (1..=65535).contains(&p) => p as u16,
                    (_, Some(u)) => local::parse_local_port(u)?,
                    _ => return Err(err("BAD_REQUEST", "请输入本机地址，例如 http://127.0.0.1:8188")),
                };
                let name = body["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("麒扉（本机）:{port}"));
                self.engine.connect_local(format!("local:{port}"), name, port).await
            }
            ("GET", ["connection"]) => Ok(self.engine.status()),
            ("DELETE", ["connection"]) => {
                self.engine.disconnect();
                Ok(ok())
            }
            ("POST", ["workflows", "refresh"]) => self.engine.refresh().await,
            ("GET", ["workflows"]) => Ok(self.engine.workflows().unwrap_or_else(|| json!({"source": "offline", "workflows": self.catalog}))),
            ("GET", ["projects"]) => self.store.list(),
            ("POST", ["projects"]) => self.store.create(&body),
            ("GET", ["projects", id]) => self.store.load(id),
            ("PUT", ["projects", id]) => self.store.save(id, &body).map(|_| ok()),
            ("DELETE", ["projects", id]) => self.store.delete(id).map(|_| ok()),
            ("GET", ["pro", id, i]) => self.engine.pro(&self.store, id, i.parse().unwrap_or(usize::MAX), false).await,
            ("POST", ["pro", id, i]) => self.engine.pro(&self.store, id, i.parse().unwrap_or(usize::MAX), true).await,
            ("GET", ["settings"]) => Ok(self.settings()),
            ("POST", ["settings", "default"]) => {
                self.store.set_output(&self.documents.join("冲呀AI画布"))?;
                Ok(self.settings())
            }
            ("POST", ["settings", "open"]) => {
                let d = self.store.output().ok_or_else(|| err("OUTPUT", "还没设置输出文件夹"))?;
                output::explore(&d, false).map(|_| ok())
            }
            ("POST", ["open-console"]) => std::process::Command::new("explorer").arg("https://waas.aigate.cc").spawn().map(|_| ok()).map_err(|_| err("DISK", "没能打开浏览器")),
            ("POST", ["service"]) => {
                let ids: Vec<&str> = body["ids"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                Ok(json!({"id": self.store.service(&ids)?}))
            }
            ("GET", ["outputs"]) => Ok(self.engine.outputs(&self.store)),
            ("POST", ["outputs", "delete"]) => {
                let ids: Vec<&str> = body["ids"].as_array().into_iter().flatten().filter_map(Value::as_str).take(2000).collect();
                self.engine.delete_outputs(&ids)
            }
            ("POST", ["outputs", id, "reveal"]) => self.engine.reveal(id).map(|_| ok()),
            ("GET", ["values", id, key]) => self.engine.values(id, key),
            ("GET", ["llm"]) => self.llm.list(&*self.secrets),
            ("PUT", ["llm", "models", id]) => self.llm.put(&*self.secrets, id, &body),
            ("DELETE", ["llm", "models", id]) => self.llm.delete(&*self.secrets, id),
            ("POST", ["llm", "default"]) => self.llm.set_default(&*self.secrets, body["id"].as_str().unwrap_or("")),
            ("POST", ["llm", "test"]) => self.llm.test(&*self.secrets, &body).await,
            ("GET", ["chats"]) => Ok(self.chats.list()),
            ("GET", ["chats", id]) => self.chats.load(id),
            ("PUT", ["chats", id]) => self.chats.save(id, &body).map(|_| ok()),
            ("DELETE", ["chats", id]) => self.chats.delete(id).map(|_| ok()),
            ("GET", ["skills"]) => Ok(self.chats.skills()),
            ("POST", ["skills"]) => self.chats.put_skill(&body),
            ("POST", ["skills", "install"]) => self.chats.install(&body),
            ("GET", ["skills", id, "files", rest @ ..]) => self.chats.skill_file(id, &rest.join("/")),
            ("POST", ["skills", "open"]) => output::explore(&self.chats.skills_dir()?, false).map(|_| ok()),
            ("GET", ["skills", id]) => self.chats.skill(id),
            ("DELETE", ["skills", id]) => self.chats.delete_skill(id).map(|_| ok()),
            ("GET", ["queue"]) => self.engine.queue().await,
            ("POST", ["tasks"]) => self.engine.submit(&self.store, &body).await,
            ("GET", ["tasks", id]) => self.engine.task(&self.store, id).await,
            ("DELETE", ["tasks", id]) => self.engine.cancel(&self.store, id).await,
            _ => Err(err("NOT_FOUND", "没有这个接口")),
        }
    }
}

/// 流式对话：每段字通过 on 推给网页，结束时返回完整结果
#[tauri::command]
async fn llm_chat(app: State<'_, App>, rid: String, model: Option<String>, body: Value, on: Channel<Value>) -> Res<Value> {
    app.llm.chat(&*app.secrets, model.as_deref(), &rid, body, |v| {
        let _ = on.send(v);
    }).await
}
#[tauri::command]
fn llm_stop(app: State<'_, App>, rid: String) {
    app.llm.stop(&rid);
}
#[tauri::command]
async fn api(app: State<'_, App>, method: String, path: String, body: Value) -> Res<Value> {
    app.api(&method, &path, body).await
}
fn raw<'a>(r: &'a Request<'_>) -> Res<&'a [u8]> {
    match r.body() {
        InvokeBody::Raw(b) => Ok(b),
        _ => Err(err("BAD_REQUEST", "内容格式错误")),
    }
}
#[tauri::command(async)]
fn put_asset(app: State<'_, App>, request: Request<'_>) -> Res<Value> {
    let ty = request.headers().get("x-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    app.store.put_asset(ty, raw(&request)?)
}
#[tauri::command(async)]
fn save_as(request: Request<'_>) -> Res<bool> {
    let n = request.headers().get("x-name").and_then(|v| v.to_str().ok()).unwrap_or("project.zip");
    let name = percent_decode_str(n).decode_utf8_lossy().replace(['/', '\\'], "_");
    let Some(f) = rfd::FileDialog::new().set_file_name(name).add_filter("ZIP", &["zip"]).save_file() else { return Ok(false) };
    std::fs::write(f, raw(&request)?).map(|_| true).map_err(|_| err("DISK", "没有保存成功，请换个位置"))
}
/// 系统对话框选输出文件夹；取消返回空
#[tauri::command(async)]
fn pick_output(app: State<'_, App>) -> Res<Option<Value>> {
    let mut d = rfd::FileDialog::new().set_title("选择输出文件夹");
    if let Some(o) = app.store.output().filter(|o| o.exists()) {
        d = d.set_directory(o);
    }
    let Some(p) = d.pick_folder() else { return Ok(None) };
    app.store.set_output(&p)?;
    Ok(Some(app.settings()))
}
/// 素材另存为，直接复制文件，不经过网页
#[tauri::command(async)]
fn save_asset(app: State<'_, App>, asset: String, name: String) -> Res<bool> {
    let ext = asset.rsplit('.').next().unwrap_or("").to_string();
    let name: String = name.chars().map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect();
    let Some(f) = rfd::FileDialog::new().set_file_name(format!("{name}.{ext}")).add_filter(ext.to_uppercase(), &[ext.as_str()]).save_file() else { return Ok(false) };
    app.store.copy_to(&asset, &f).map(|_| true)
}
/// 解析 "bytes=a-b"；只支持从头给出起点的形式
fn range(h: Option<&str>) -> Option<(u64, Option<u64>)> {
    let (a, b) = h?.strip_prefix("bytes=")?.split_once('-')?;
    Some((a.parse().ok()?, b.parse().ok()))
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol("canvas", |ctx, req, done| {
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || {
                let rg = range(req.headers().get("range").and_then(|v| v.to_str().ok()));
                let b = Response::builder().header("Access-Control-Allow-Origin", "http://tauri.localhost").header("X-Content-Type-Options", "nosniff").header("Accept-Ranges", "bytes");
                if let Some(d) = req.uri().path().strip_prefix("/thumb/").and_then(|n| app.state::<App>().store.thumb(n)) {
                    return done.respond(b.header("Content-Type", "image/png").header("Cache-Control", "max-age=31536000").status(200).body(d).expect("response"));
                }
                let r = match app.state::<App>().store.read_asset(req.uri().path().trim_start_matches("/thumb").trim_start_matches('/'), rg) {
                    None => b.status(404).body(vec![]),
                    Some((_, d, _, len)) if d.is_empty() && rg.is_some() => b.status(416).header("Content-Range", format!("bytes */{len}")).body(vec![]),
                    Some((ty, d, a, len)) => {
                        let b = b.header("Content-Type", ty);
                        if rg.is_some() {
                            b.status(206).header("Content-Range", format!("bytes {a}-{}/{len}", a + d.len() as u64 - 1)).body(d)
                        } else {
                            b.status(200).body(d)
                        }
                    }
                };
                done.respond(r.expect("response"));
            });
        })
        .setup(|app| {
            let dir = std::env::var_os("CANVAS_DATA").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join("ComfyCanvasPrototype"));
            app.manage(update::Pending::default());
            let mut a = App::new(dir, Box::new(Keyring("CourseCanvas")));
            if let Ok(d) = app.path().document_dir() {
                a.documents = d; // 文档文件夹可能被挪到别处，以系统为准
            }
            app.manage(a);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![api, llm_chat, llm_stop, put_asset, save_as, save_asset, pick_output, update::update_check, update::update_install])
        .run(tauri::generate_context!())
        .expect("启动失败");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashMap, sync::Mutex};
    #[derive(Default)]
    struct Mem(Mutex<HashMap<String, String>>);
    impl Secrets for Mem {
        fn get(&self, k: &str) -> Res<Option<String>> {
            Ok(self.0.lock().unwrap().get(k).cloned())
        }
        fn set(&self, k: &str, v: &str) -> Res<()> {
            self.0.lock().unwrap().insert(k.into(), v.into());
            Ok(())
        }
        fn del(&self, k: &str) -> Res<()> {
            self.0.lock().unwrap().remove(k);
            Ok(())
        }
    }
    fn app() -> App {
        let mut a = App::new(std::env::temp_dir().join(format!("cc-{}", uuid::Uuid::new_v4())), Box::<Mem>::default());
        a.make = |p, t| Client::with_base(p, t, "http://127.0.0.1:9".into()); // 必然连不上
        a
    }
    #[tokio::test]
    async fn token_not_saved_when_check_fails() {
        let a = app();
        assert_eq!(a.api("PUT", "/accounts/aigate/token", json!({"token": "topsecret123"})).await.unwrap_err().code, "NETWORK");
        assert_eq!(a.api("GET", "/accounts", Value::Null).await.unwrap()[0]["hasToken"], false);
        assert_eq!(a.api("PUT", "/accounts/aigate/token", json!({"token": "有中文"})).await.unwrap_err().code, "BAD_REQUEST");
    }
    #[tokio::test]
    async fn shutdown_needs_confirm_and_token() {
        let a = app();
        assert_eq!(a.api("POST", "/accounts/aigate/instances/1/shutdown", json!({"confirm": true})).await.unwrap_err().code, "NO_TOKEN");
        a.secrets.set("aigate", "t").unwrap();
        assert_eq!(a.api("POST", "/accounts/aigate/instances/1/shutdown", json!({})).await.unwrap_err().code, "BAD_REQUEST");
        assert_eq!(a.api("POST", "/accounts/aigate/instances/1/release", json!({})).await.unwrap_err().code, "BAD_REQUEST");
    }
    #[tokio::test]
    async fn local_connect_rejects_non_loopback() {
        let a = app();
        assert_eq!(a.api("POST", "/local/connect", json!({"url": "http://192.168.1.2:8188"})).await.unwrap_err().code, "BAD_REQUEST");
        assert_eq!(a.api("POST", "/local/connect", json!({"url": "https://127.0.0.1:8188"})).await.unwrap_err().code, "BAD_REQUEST");
    }
    #[tokio::test]
    async fn tasks_need_connection() {
        let a = app();
        assert_eq!(a.api("POST", "/tasks", json!({"clientTaskId": "t1", "workflowId": "h3-multi-ref"})).await.unwrap_err().code, "NOT_CONNECTED");
        assert_eq!(a.api("GET", "/tasks/x", Value::Null).await.unwrap_err().code, "UNKNOWN_TASK");
        assert_eq!(a.api("GET", "/connection", Value::Null).await.unwrap()["connected"], false);
    }
    #[test]
    fn ranges() {
        assert_eq!(range(Some("bytes=5-")), Some((5, None)));
        assert_eq!(range(Some("bytes=-5")), None);
    }
    /// 真的写一次凭据管理器，写完就删
    #[test]
    fn keyring_round_trip() {
        let k = Keyring("CourseCanvasTest");
        k.set("x", "plain-token").unwrap();
        assert_eq!(k.get("x").unwrap().as_deref(), Some("plain-token"));
        k.del("x").unwrap();
        assert_eq!(k.get("x").unwrap(), None);
    }
}
