//! 平台适配层。只实现：查实例、查余额、关机、释放；云扉另加设置闲时关机。
//! 不实现：部署、开机、续租、存/删镜像、充值。
use crate::{err, ApiError, Res};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::time::Duration;

pub const AIGATE: &str = "https://waas.aigate.cc";
pub const XIANGONG: &str = "https://api.xiangongyun.com";

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Platform {
    Aigate,
    Xiangong,
}
impl Platform {
    pub const ALL: [Platform; 2] = [Platform::Aigate, Platform::Xiangong];
    pub fn id(self) -> &'static str {
        match self {
            Platform::Aigate => "aigate",
            Platform::Xiangong => "xiangong",
        }
    }
    pub fn parse(s: &str) -> Res<Self> {
        Self::ALL.into_iter().find(|p| p.id() == s).ok_or_else(|| err("NOT_FOUND", "不支持的平台"))
    }
}

pub struct Client {
    platform: Platform,
    base: String,
    token: String,
    http: reqwest::Client,
}

fn enc(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}
fn text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}
fn num(v: &Value) -> Value {
    match v {
        Value::Number(_) => v.clone(),
        Value::String(s) => s.trim().parse::<f64>().ok().and_then(serde_json::Number::from_f64).map_or(Value::Null, Value::Number),
        _ => Value::Null,
    }
}
fn port(v: &Value) -> Value {
    text(v).and_then(|s| s.parse::<u16>().ok()).map_or(Value::Null, |p| json!(p))
}
fn tail(s: &str, n: usize) -> String {
    let c: Vec<char> = s.chars().collect();
    c[c.len().saturating_sub(n)..].iter().collect()
}

impl Client {
    pub fn new(platform: Platform, token: String) -> Res<Self> {
        let base = match platform {
            Platform::Aigate => AIGATE,
            Platform::Xiangong => XIANGONG,
        };
        Self::with_base(platform, token, base.into())
    }
    pub fn with_base(platform: Platform, token: String, base: String) -> Res<Self> {
        let https = base.starts_with("https://");
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .https_only(https)
            .build()
            .map_err(|_| err("INTERNAL", "网络组件启动失败"))?;
        Ok(Self { platform, base, token, http })
    }
    async fn call(&self, post: bool, path: &str, body: Option<&Value>, auth: &str) -> Res<(u16, Value)> {
        let url = format!("{}{}", self.base, path);
        let mut r = if post { self.http.post(url) } else { self.http.get(url) };
        let mut h = reqwest::header::HeaderValue::from_str(auth).map_err(|_| err("BAD_REQUEST", "令牌格式不对"))?;
        h.set_sensitive(true);
        r = r.header("Authorization", h).header("Accept", "application/json");
        if let Some(b) = body {
            r = r.json(b);
        }
        // 错误信息不带网址和令牌
        let res = r.send().await.map_err(|e| err("NETWORK", if e.is_timeout() { "平台没有响应，请稍后重试" } else { "连不上平台，请检查网络" }))?;
        let status = res.status().as_u16();
        let t = res.text().await.map_err(|_| err("NETWORK", "平台响应中断，请稍后重试"))?;
        let v = serde_json::from_str(&t).map_err(|_| err("BAD_RESPONSE", &format!("平台返回了无法识别的内容（HTTP {status}）")))?;
        Ok((status, v))
    }
    async fn req(&self, post: bool, path: &str, body: Option<Value>) -> Res<Value> {
        match self.platform {
            Platform::Aigate => {
                let (s, v) = self.call(post, &format!("/api/openapi{path}"), body.as_ref(), &format!("Bearer {}", self.token)).await?;
                if s == 401 || s == 424 {
                    return Err(err("AUTH", "令牌无效或已过期，请到云扉控制台重新生成"));
                }
                if s >= 400 || v["code"] != json!(0) {
                    return Err(err("PLATFORM", v["msg"].as_str().unwrap_or("云扉返回错误")));
                }
                Ok(v["data"].clone())
            }
            Platform::Xiangong => {
                // 文档未写明请求头格式：先试 Bearer，令牌不被识别再试裸值
                let mut last: Option<ApiError> = None;
                for h in [format!("Bearer {}", self.token), self.token.clone()] {
                    let (s, v) = self.call(post, path, body.as_ref(), &h).await?;
                    if v["success"] == json!(true) || v["code"] == json!(200) {
                        return Ok(v.get("data").cloned().unwrap_or(v));
                    }
                    let msg = v["msg"].as_str().unwrap_or("");
                    if s == 401 || v["code"] == json!(1000) || msg.contains("令牌") {
                        last = Some(err("AUTH", "令牌无效或已过期，请到仙宫云控制台重新生成"));
                    } else {
                        return Err(err("PLATFORM", if msg.is_empty() { "仙宫云返回错误" } else { msg }));
                    }
                }
                Err(last.unwrap())
            }
        }
    }
    fn map(&self, r: &Value) -> Value {
        match self.platform {
            Platform::Aigate => {
                let id = text(&r["instanceId"]).unwrap_or_default();
                let state = match text(&r["operationStatus"]).as_deref() {
                    Some("1" | "8" | "9") => "creating",
                    Some("2") => "running",
                    Some("3" | "10" | "15" | "23" | "24") => "saving",
                    Some("4" | "21") => "destroyed",
                    Some("11") => "stopping",
                    Some("13" | "19" | "20") => "starting",
                    Some("22" | "26") => "stopped",
                    _ => "unknown",
                };
                json!({"id": id, "name": text(&r["instanceName"]).unwrap_or_else(|| format!("实例 {}", tail(&id, 6))), "state": state, "gpu": null, "region": text(&r["areaName"]), "imageId": text(&r["imageId"]), "pricePerHour": null})
            }
            Platform::Xiangong => {
                let id = text(&r["id"]).unwrap_or_default();
                let state = match r["status"].as_str() {
                    Some("deploying") => "creating",
                    Some("running") => "running",
                    Some("booting") => "starting",
                    Some("shutting_down" | "freezing") => "stopping",
                    Some("shutdown" | "freeze") => "stopped",
                    Some("destroying" | "destroyed") => "destroyed",
                    Some("saving_image" | "replacing_image") => "saving",
                    _ => "unknown",
                };
                json!({"id": id, "name": text(&r["name"]).unwrap_or_else(|| format!("实例 {}", id.chars().take(6).collect::<String>())), "state": state, "gpu": text(&r["gpu_model"]), "region": text(&r["data_center_name"]), "imageId": text(&r["image_id"]), "pricePerHour": num(&r["price_per_hour"])})
            }
        }
    }
    pub async fn balance(&self) -> Res<Value> {
        Ok(match self.platform {
            Platform::Aigate => {
                // 接口以分为单位：平台显示 269.95 时返回 26995
                let n = num(&self.req(true, "/user/balance", None).await?["balance"]).as_f64();
                json!({"amount": n.map(|n| n.round() / 100.0), "unit": "算力点"})
            },
            Platform::Xiangong => {
                let d = self.req(false, "/open/balance", None).await?;
                json!({"amount": num(if d.is_object() { &d["balance"] } else { &d }), "unit": "元"})
            }
        })
    }
    pub async fn instances(&self) -> Res<Vec<Value>> {
        let (d, key) = match self.platform {
            Platform::Aigate => (self.req(true, "/instance/page", Some(json!({"current": 1, "pageSize": 20}))).await?, "records"),
            Platform::Xiangong => (self.req(false, "/open/instances", None).await?, "list"),
        };
        Ok(d[key].as_array().map(|l| l.iter().map(|r| self.map(r)).collect()).unwrap_or_default())
    }
    /// 连接信息只给前端主机、端口、账号，密码不出后端
    pub async fn instance(&self, id: &str) -> Res<Value> {
        let (d, ssh) = match self.platform {
            Platform::Aigate => {
                let d = self.req(false, &format!("/instance/get?instanceId={}", enc(id)), None).await?;
                let s = d["instanceUtilList"].as_array().and_then(|l| l.iter().find(|u| u["name"] == json!("ssh") || text(&u["port"]).as_deref() == Some("22"))).cloned();
                // 端口用 instancePort（对外），不是 port（容器内）
                let ssh = s.map(|s| json!({"host": s["host"], "port": port(&s["instancePort"]), "user": text(&s["userAccount"]).unwrap_or_else(|| "root".into()), "hasPassword": text(&s["password"]).is_some()}));
                (d, ssh)
            }
            Platform::Xiangong => {
                let d = self.req(false, &format!("/open/instance/{}", enc(id)), None).await?;
                let ssh = text(&d["ssh_domain"]).map(|h| json!({"host": h, "port": port(&d["ssh_port"]), "user": text(&d["ssh_user"]).unwrap_or_else(|| "root".into()), "hasPassword": text(&d["password"]).is_some()}));
                (d, ssh)
            }
        };
        let mut v = self.map(&d);
        v["ssh"] = ssh.unwrap_or(Value::Null);
        Ok(v)
    }
    /// 连接要用的完整信息，只在后端用
    pub async fn ssh_target(&self, id: &str) -> Res<(String, Option<String>, crate::tunnel::SshTarget)> {
        let miss = || err("NO_SSH", "平台没有返回 SSH 信息。确认实例正在运行，且镜像没有禁用 22 端口");
        let (d, h, p, u, w) = match self.platform {
            Platform::Aigate => {
                let d = self.req(false, &format!("/instance/get?instanceId={}", enc(id)), None).await?;
                let s = d["instanceUtilList"].as_array().and_then(|l| l.iter().find(|u| u["name"] == json!("ssh") || text(&u["port"]).as_deref() == Some("22"))).cloned().ok_or_else(miss)?;
                (d, text(&s["host"]), port(&s["instancePort"]), text(&s["userAccount"]), text(&s["password"]))
            }
            Platform::Xiangong => {
                let d = self.req(false, &format!("/open/instance/{}", enc(id)), None).await?;
                let x = (text(&d["ssh_domain"]), port(&d["ssh_port"]), text(&d["ssh_user"]), text(&d["password"]));
                (d, x.0, x.1, x.2, x.3)
            }
        };
        let m = self.map(&d);
        let name = m["name"].as_str().unwrap_or("").to_string();
        Ok((name, text(&m["imageId"]), crate::tunnel::SshTarget { host: h.ok_or_else(miss)?, port: p.as_u64().ok_or_else(miss)? as u16, user: u.unwrap_or_else(|| "root".into()), password: w.ok_or_else(miss)? }))
    }
    pub async fn shutdown(&self, id: &str) -> Res<()> {
        match self.platform {
            Platform::Aigate => self.req(false, &format!("/instance/close?instanceId={}", enc(id)), None).await?,
            Platform::Xiangong => self.req(true, "/open/instance/shutdown_release_gpu", Some(json!({"id": id}))).await?,
        };
        Ok(())
    }
    /// 释放：实例和系统盘一起删掉，不能恢复
    pub async fn release(&self, id: &str) -> Res<()> {
        match self.platform {
            Platform::Aigate => self.req(false, &format!("/instance/release?instanceId={}", enc(id)), None).await?,
            Platform::Xiangong => {
                // 运行中的要先关机，平台有一步到位的接口
                let path = if self.instance(id).await?["state"] == json!("stopped") { "/open/instance/destroy" } else { "/open/instance/shutdown_destroy" };
                self.req(true, path, Some(json!({"id": id}))).await?
            }
        };
        Ok(())
    }
    pub fn can_idle_stop(&self) -> bool {
        self.platform == Platform::Aigate
    }
    pub async fn idle_stop(&self, id: &str) -> Res<()> {
        if !self.can_idle_stop() {
            return Err(err("NOT_FOUND", "这个平台不支持闲置自动关机"));
        }
        self.req(true, "/instance/setTimerStop", Some(json!({"instanceId": id, "stopType": "2", "utilizationRate": 10, "leisureTime": 30}))).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// 极简假平台：按“请求包含的片段”返回固定响应，并记录请求
    async fn mock(routes: Vec<(&'static str, u16, &'static str)>) -> (String, Arc<Mutex<Vec<String>>>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let log = Arc::new(Mutex::new(vec![]));
        let lg = log.clone();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                let mut b = vec![0u8; 8192];
                let mut got = String::new();
                loop {
                    let n = s.read(&mut b).await.unwrap_or(0);
                    got.push_str(&String::from_utf8_lossy(&b[..n]));
                    let Some(h) = got.find("\r\n\r\n") else { if n == 0 { break } else { continue } };
                    let len = got.to_lowercase().split("content-length: ").nth(1).and_then(|x| x.split("\r\n").next().unwrap().parse::<usize>().ok()).unwrap_or(0);
                    if n == 0 || got.len() >= h + 4 + len {
                        break;
                    }
                }
                let (code, body) = routes.iter().find(|r| got.contains(r.0)).map(|r| (r.1, r.2)).unwrap_or((404, "{}"));
                lg.lock().unwrap().push(got);
                let _ = s.write_all(format!("HTTP/1.1 {code} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            }
        });
        (base, log)
    }
    fn c(p: Platform, base: String) -> Client {
        Client::with_base(p, "tok123".into(), base).unwrap()
    }

    #[tokio::test]
    async fn aigate_ssh_port_long_id_no_password() {
        let (b, log) = mock(vec![("/instance/get", 200, r#"{"code":0,"data":{"instanceId":1096749550260588544,"operationStatus":"2","instanceUtilList":[{"name":"ssh","port":22,"instancePort":"42429","host":"h.example","userAccount":"root","password":"SECRET"}]}}"#)]).await;
        let v = c(Platform::Aigate, b).instance("1").await.unwrap();
        assert_eq!(v["id"], "1096749550260588544");
        assert_eq!(v["ssh"]["port"], 42429);
        assert_eq!(v["state"], "running");
        assert!(!v.to_string().contains("SECRET"));
        assert!(log.lock().unwrap()[0].to_lowercase().contains("authorization: bearer tok123"));
    }
    #[tokio::test]
    async fn aigate_424_is_auth() {
        let (b, _) = mock(vec![("/user/balance", 424, r#"{"code":1,"msg":"用户凭证已过期"}"#)]).await;
        assert_eq!(c(Platform::Aigate, b).balance().await.unwrap_err().code, "AUTH");
    }
    #[tokio::test]
    async fn aigate_balance_is_in_cents() {
        let (b, _) = mock(vec![("/user/balance", 200, r#"{"code":0,"data":{"balance":"26995"}}"#)]).await;
        assert_eq!(c(Platform::Aigate, b).balance().await.unwrap()["amount"], 269.95);
    }
    #[tokio::test]
    async fn aigate_idle_stop_body() {
        let (b, log) = mock(vec![("/setTimerStop", 200, r#"{"code":0,"data":true}"#)]).await;
        c(Platform::Aigate, b).idle_stop("9").await.unwrap();
        let l = log.lock().unwrap()[0].clone();
        let v: Value = serde_json::from_str(l.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(v, json!({"instanceId":"9","stopType":"2","utilizationRate":10,"leisureTime":30}));
    }
    #[tokio::test]
    async fn xiangong_falls_back_to_raw_token() {
        let (b, log) = mock(vec![("Bearer tok123", 200, r#"{"success":false,"code":1000,"msg":"未找到访问令牌"}"#), ("tok123", 200, r#"{"success":true,"data":{"balance":12.5}}"#)]).await;
        assert_eq!(c(Platform::Xiangong, b).balance().await.unwrap()["amount"], 12.5);
        assert_eq!(log.lock().unwrap().len(), 2);
    }
    #[tokio::test]
    async fn xiangong_shutdown_releases_gpu() {
        let (b, log) = mock(vec![("POST /open/instance/shutdown_release_gpu", 200, r#"{"success":true,"data":null}"#)]).await;
        c(Platform::Xiangong, b).shutdown("z").await.unwrap();
        assert!(log.lock().unwrap()[0].contains(r#"{"id":"z"}"#));
    }
    #[tokio::test]
    async fn release_paths() {
        let (b, log) = mock(vec![("GET /api/openapi/instance/release?instanceId=9 ", 200, r#"{"code":0,"data":null,"ok":true}"#)]).await;
        c(Platform::Aigate, b).release("9").await.unwrap();
        assert_eq!(log.lock().unwrap().len(), 1);
        for (st, body, path) in [("run", r#"{"success":true,"data":{"id":"z","status":"running"}}"#, "POST /open/instance/shutdown_destroy "), ("off", r#"{"success":true,"data":{"id":"z","status":"shutdown"}}"#, "POST /open/instance/destroy ")] {
            let (b, log) = mock(vec![("GET /open/instance/z", 200, body), (path, 200, r#"{"success":true,"data":null}"#)]).await;
            c(Platform::Xiangong, b).release("z").await.unwrap();
            assert!(log.lock().unwrap()[1].contains(r#"{"id":"z"}"#), "{st}");
        }
    }
    #[tokio::test]
    async fn redirect_is_not_followed() {
        let (b, log) = mock(vec![("/user/balance", 302, "{}")]).await;
        assert!(c(Platform::Aigate, b).balance().await.is_err());
        assert_eq!(log.lock().unwrap().len(), 1);
    }
}
