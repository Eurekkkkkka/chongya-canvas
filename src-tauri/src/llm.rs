//! 语言模型：OpenAI 兼容接口（DeepSeek、豆包方舟、通义、Kimi、OpenRouter 和各种中转都能用）。
//! 地址和模型名存本机文件，密钥存凭据管理器；请求都从这里发，网页拿不到密钥。
use crate::{err, Res, Secrets};
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

pub struct Llm {
    file: PathBuf,
    stops: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

const KEY: &str = "llm:";

fn read(f: &Path) -> Value {
    std::fs::read(f).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| json!({"models": [], "default": null}))
}
fn valid_id(id: &str) -> bool {
    (4..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
/// 用户常把完整地址贴进来：去掉结尾的 /chat/completions 和斜杠
pub fn base_of(u: &str) -> Res<String> {
    let u = u.trim().trim_end_matches('/');
    let u = u.strip_suffix("/chat/completions").unwrap_or(u).trim_end_matches('/');
    if !(u.starts_with("http://") || u.starts_with("https://")) || u.len() < 10 || u.contains(char::is_whitespace) {
        return Err(err("BAD_REQUEST", "Base URL 要以 http:// 或 https:// 开头，例如 https://api.deepseek.com/v1"));
    }
    Ok(u.to_string())
}
fn clean_key(k: &str) -> String {
    let k = k.trim();
    k.strip_prefix("Bearer ").unwrap_or(k).trim().to_string()
}
/// 服务商的报错翻成人话，原文附在后面方便排查
fn explain(status: u16, body: &str) -> String {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().or(v["message"].as_str()).or(v["error"].as_str()).map(String::from))
        .unwrap_or_else(|| body.chars().take(160).collect());
    let why = match status {
        401 | 403 => "API 密钥不对，或者没有这个模型的权限",
        404 => "地址或模型名不对（404）。Base URL 一般以 /v1 结尾",
        402 => "账户余额不足",
        429 => "请求太频繁或额度用完了，稍后再试",
        400 => "请求被拒绝（400）",
        500..=599 => "模型服务那边出错了，稍后再试",
        _ => "请求失败",
    };
    if msg.trim().is_empty() { format!("{why}（{status}）") } else { format!("{why}：{}", msg.trim()) }
}

impl Llm {
    pub fn new(dir: &Path) -> Self {
        Self { file: dir.join("llm.json"), stops: Mutex::new(HashMap::new()) }
    }
    fn save(&self, v: &Value) -> Res<()> {
        crate::store::write(&self.file, &serde_json::to_vec_pretty(v).unwrap_or_default())
    }
    pub fn list(&self, sec: &dyn Secrets) -> Res<Value> {
        let mut v = read(&self.file);
        for m in v["models"].as_array_mut().into_iter().flatten() {
            let id = m["id"].as_str().unwrap_or("").to_string();
            m["hasKey"] = json!(sec.get(&format!("{KEY}{id}"))?.is_some());
        }
        Ok(v)
    }
    fn model(&self, id: &str) -> Res<Value> {
        read(&self.file)["models"].as_array().into_iter().flatten().find(|m| m["id"] == id).cloned().ok_or_else(|| err("NO_MODEL", "还没有设置语言模型。到右上角“连接云平台”→“语言模型”里添加"))
    }
    /// 不传就用默认的，默认的没了就用第一个
    fn pick(&self, id: Option<&str>) -> Res<Value> {
        if let Some(id) = id.filter(|x| !x.is_empty()) {
            return self.model(id);
        }
        let v = read(&self.file);
        let d = v["default"].as_str().unwrap_or("");
        v["models"].as_array().into_iter().flatten().find(|m| m["id"] == d).or_else(|| v["models"].get(0)).cloned().ok_or_else(|| err("NO_MODEL", "还没有设置语言模型。到右上角“连接云平台”→“语言模型”里添加"))
    }
    pub fn put(&self, sec: &dyn Secrets, id: &str, b: &Value) -> Res<Value> {
        if !valid_id(id) {
            return Err(err("BAD_REQUEST", "编号不对"));
        }
        let base = base_of(b["baseUrl"].as_str().unwrap_or(""))?;
        let model = b["model"].as_str().unwrap_or("").trim();
        if model.is_empty() || model.len() > 200 {
            return Err(err("BAD_REQUEST", "请填写模型名，例如 deepseek-chat"));
        }
        let name = b["name"].as_str().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(model);
        let context = b["context"].as_u64().unwrap_or(64).clamp(4, 2000);
        let key = clean_key(b["key"].as_str().unwrap_or(""));
        if !key.is_empty() {
            if key.len() > 4096 || !key.bytes().all(|c| (0x21..=0x7e).contains(&c)) {
                return Err(err("BAD_REQUEST", "API 密钥格式不对，请检查是否复制完整"));
            }
            sec.set(&format!("{KEY}{id}"), &key)?;
        } else if sec.get(&format!("{KEY}{id}"))?.is_none() {
            return Err(err("BAD_REQUEST", "请填写 API 密钥"));
        }
        let mut v = read(&self.file);
        let item = json!({"id": id, "name": name.chars().take(40).collect::<String>(), "baseUrl": base, "model": model, "context": context});
        let list = v["models"].as_array_mut().ok_or_else(|| err("DISK", "模型设置文件损坏"))?;
        match list.iter_mut().find(|m| m["id"] == id) {
            Some(m) => *m = item,
            None => list.push(item),
        }
        if v["default"].as_str().is_none_or(|d| !v["models"].as_array().unwrap().iter().any(|m| m["id"] == d)) {
            v["default"] = json!(id);
        }
        self.save(&v)?;
        self.list(sec)
    }
    pub fn delete(&self, sec: &dyn Secrets, id: &str) -> Res<Value> {
        let mut v = read(&self.file);
        if let Some(l) = v["models"].as_array_mut() {
            l.retain(|m| m["id"] != id);
        }
        if v["default"] == id {
            v["default"] = v["models"].get(0).map(|m| m["id"].clone()).unwrap_or(Value::Null);
        }
        self.save(&v)?;
        sec.del(&format!("{KEY}{id}"))?;
        self.list(sec)
    }
    pub fn set_default(&self, sec: &dyn Secrets, id: &str) -> Res<Value> {
        self.model(id)?;
        let mut v = read(&self.file);
        v["default"] = json!(id);
        self.save(&v)?;
        self.list(sec)
    }
    /// 地址、模型名、密钥：表单里填的优先，没填的用已保存的
    fn target(&self, sec: &dyn Secrets, b: &Value) -> Res<(String, String, String)> {
        let saved = b["id"].as_str().filter(|x| !x.is_empty()).and_then(|id| self.model(id).ok());
        let pick = |k: &str| b[k].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from).or_else(|| saved.as_ref().and_then(|m| m[k].as_str().map(String::from)));
        let base = base_of(&pick("baseUrl").unwrap_or_default())?;
        let model = pick("model").ok_or_else(|| err("BAD_REQUEST", "请填写模型名"))?;
        let mut key = clean_key(b["key"].as_str().unwrap_or(""));
        if key.is_empty() {
            if let Some(id) = b["id"].as_str().filter(|x| !x.is_empty()) {
                key = sec.get(&format!("{KEY}{id}"))?.unwrap_or_default();
            }
        }
        if key.is_empty() {
            return Err(err("BAD_REQUEST", "请填写 API 密钥"));
        }
        Ok((base, model, key))
    }
    fn client() -> Res<reqwest::Client> {
        reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).build().map_err(|_| err("NETWORK", "网络初始化失败"))
    }
    /// 发一句很短的话，看能不能用、多快
    pub async fn test(&self, sec: &dyn Secrets, b: &Value) -> Res<Value> {
        let (base, model, key) = self.target(sec, b)?;
        let t = Instant::now();
        let r = Self::client()?
            .post(format!("{base}/chat/completions"))
            .bearer_auth(&key)
            .timeout(Duration::from_secs(60))
            .json(&json!({"model": model, "messages": [{"role": "user", "content": "只回复两个字：可用"}], "max_tokens": 16, "stream": false}))
            .send()
            .await
            .map_err(|e| err("NETWORK", if e.is_timeout() { "等了 60 秒没有回应，检查地址或网络" } else { "连不上这个地址，检查 Base URL 和网络" }))?;
        let status = r.status().as_u16();
        let body = r.text().await.unwrap_or_default();
        if status >= 300 {
            return Err(err("LLM", &explain(status, &body)));
        }
        let v: Value = serde_json::from_str(&body).map_err(|_| err("LLM", "地址能连上，但返回的不是 OpenAI 兼容格式。检查 Base URL 是否以 /v1 结尾"))?;
        let m = &v["choices"][0]["message"];
        let reply = m["content"].as_str().filter(|s| !s.trim().is_empty()).or(m["reasoning_content"].as_str()).unwrap_or("").trim().chars().take(60).collect::<String>();
        if v["choices"].as_array().is_none_or(|c| c.is_empty()) {
            return Err(err("LLM", "地址能连上，但没有返回内容。检查模型名"));
        }
        Ok(json!({"ok": true, "ms": t.elapsed().as_millis() as u64, "reply": reply, "model": v["model"].as_str().unwrap_or(&model)}))
    }

    pub fn stop(&self, rid: &str) {
        if let Some(t) = self.stops.lock().unwrap().remove(rid) {
            let _ = t.send(());
        }
    }
    /// 流式对话。body 是 OpenAI 的请求体（messages、tools 等），这里补上模型名和流式。
    /// 每来一段字就调用 on；结束时返回完整的回复和工具调用。
    pub async fn chat(&self, sec: &dyn Secrets, id: Option<&str>, rid: &str, body: Value, on: impl Fn(Value)) -> Res<Value> {
        let m = self.pick(id)?;
        let id = m["id"].as_str().unwrap_or("").to_string();
        let key = sec.get(&format!("{KEY}{id}"))?.ok_or_else(|| err("NO_MODEL", "这个模型还没有填 API 密钥"))?;
        let (tx, rx) = oneshot::channel();
        self.stops.lock().unwrap().insert(rid.to_string(), tx);
        let r = tokio::select! {
            r = stream(&m, &key, body, &on) => r,
            _ = rx => Ok(json!({"stopped": true})),
        };
        self.stops.lock().unwrap().remove(rid);
        r
    }
}

/// 累计流式片段里的工具调用：同一个 index 的参数是一段段拼起来的
#[derive(Default)]
struct Acc {
    text: String,
    think: String,
    calls: Vec<(String, String, String)>,
    finish: Option<String>,
    usage: Value,
}
impl Acc {
    fn take(&mut self, v: &Value, on: &impl Fn(Value)) {
        if !v["usage"].is_null() {
            self.usage = v["usage"].clone();
        }
        let Some(c) = v["choices"].get(0) else { return };
        if let Some(f) = c["finish_reason"].as_str() {
            self.finish = Some(f.into());
        }
        // 不流式的服务直接给 message
        let d = if c["delta"].is_object() { &c["delta"] } else { &c["message"] };
        for (k, field) in [("think", "reasoning_content"), ("think", "reasoning"), ("text", "content")] {
            if let Some(s) = d[field].as_str().filter(|s| !s.is_empty()) {
                if k == "text" { self.text.push_str(s) } else { self.think.push_str(s) }
                on(json!({"t": k, "v": s}));
            }
        }
        for (n, t) in d["tool_calls"].as_array().into_iter().flatten().enumerate() {
            let i = t["index"].as_u64().map(|x| x as usize).unwrap_or(n);
            while self.calls.len() <= i {
                self.calls.push(Default::default());
            }
            let e = &mut self.calls[i];
            if let Some(x) = t["id"].as_str().filter(|s| !s.is_empty()) {
                e.0 = x.into();
            }
            if let Some(x) = t["function"]["name"].as_str() {
                e.1.push_str(x);
            }
            if let Some(x) = t["function"]["arguments"].as_str() {
                e.2.push_str(x);
            } else if t["function"]["arguments"].is_object() {
                e.2 = t["function"]["arguments"].to_string();
            }
            on(json!({"t": "tool", "i": i, "name": e.1}));
        }
    }
    fn done(self) -> Value {
        let calls: Vec<Value> = self
            .calls
            .into_iter()
            .filter(|c| !c.1.is_empty())
            .enumerate()
            .map(|(i, (id, name, args))| json!({"id": if id.is_empty() { format!("call_{i}") } else { id }, "name": name, "arguments": if args.trim().is_empty() { "{}".into() } else { args }}))
            .collect();
        json!({"content": self.text, "reasoning": self.think, "toolCalls": calls, "finish": self.finish, "usage": self.usage})
    }
}

async fn stream(m: &Value, key: &str, body: Value, on: &impl Fn(Value)) -> Res<Value> {
    let base = base_of(m["baseUrl"].as_str().unwrap_or(""))?;
    let mut b: Map<String, Value> = body.as_object().cloned().unwrap_or_default();
    b.insert("model".into(), m["model"].clone());
    b.insert("stream".into(), json!(true));
    let r = Llm::client()?
        .post(format!("{base}/chat/completions"))
        .bearer_auth(key)
        .json(&Value::Object(b))
        .send()
        .await
        .map_err(|e| err("NETWORK", if e.is_timeout() { "模型服务没有回应" } else { "连不上模型服务，检查网络和 Base URL" }))?;
    let status = r.status().as_u16();
    if status >= 300 {
        let t = r.text().await.unwrap_or_default();
        return Err(err(if status == 400 && t.to_lowercase().contains("tool") { "NO_TOOLS" } else { "LLM" }, &explain(status, &t)));
    }
    let sse = r.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|t| t.contains("event-stream"));
    let mut acc = Acc::default();
    let mut r = r;
    if !sse {
        // 有的服务忽略 stream，直接给整段 JSON
        let t = r.text().await.unwrap_or_default();
        let v: Value = serde_json::from_str(&t).map_err(|_| err("LLM", "返回的不是 OpenAI 兼容格式"))?;
        acc.take(&v, on);
        return Ok(acc.done());
    }
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let c = tokio::time::timeout(Duration::from_secs(180), r.chunk()).await.map_err(|_| err("NETWORK", "模型 3 分钟没有新内容，已停止"))?.map_err(|_| err("NETWORK", "和模型服务的连接断了"))?;
        let Some(c) = c else { break };
        buf.extend_from_slice(&c);
        while let Some(p) = buf.iter().position(|&x| x == b'\n') {
            let line: Vec<u8> = buf.drain(..=p).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(d) = line.trim().strip_prefix("data:") else { continue };
            let d = d.trim();
            if d == "[DONE]" {
                return Ok(acc.done());
            }
            if let Ok(v) = serde_json::from_str::<Value>(d) {
                if let Some(e) = v["error"]["message"].as_str() {
                    return Err(err("LLM", &format!("模型服务报错：{e}")));
                }
                acc.take(&v, on);
            }
        }
    }
    Ok(acc.done())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn base_urls() {
        assert_eq!(base_of("https://api.deepseek.com/v1/").unwrap(), "https://api.deepseek.com/v1");
        assert_eq!(base_of(" https://x.com/v1/chat/completions ").unwrap(), "https://x.com/v1");
        assert!(base_of("api.x.com").is_err());
    }
    #[test]
    fn tool_calls_are_joined() {
        let mut a = Acc::default();
        let seen = std::cell::RefCell::new(String::new());
        let on = |v: Value| seen.borrow_mut().push_str(v["v"].as_str().unwrap_or(""));
        for v in [
            json!({"choices": [{"delta": {"content": "好"}}]}),
            json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "add_node", "arguments": "{\"workflow"}}]}}]}),
            json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "_id\":\"a\"}"}}]}}]}),
            json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}),
        ] {
            a.take(&v, &on);
        }
        let d = a.done();
        assert_eq!(*seen.borrow(), "好");
        assert_eq!(d["toolCalls"][0]["arguments"], "{\"workflow_id\":\"a\"}");
        assert_eq!(d["toolCalls"][0]["name"], "add_node");
        assert_eq!(d["finish"], "tool_calls");
    }
    struct One(Mutex<HashMap<String, String>>);
    impl Secrets for One {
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
    /// 假的模型服务：分几段吐 SSE，检查拼接、密钥和停止
    #[tokio::test]
    async fn streams_from_fake_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut b = vec![0u8; 65536];
                    let n = s.read(&mut b).await.unwrap();
                    let req = String::from_utf8_lossy(&b[..n]).to_string();
                    if !req.contains("Bearer sk-test") {
                        let _ = s.write_all(b"HTTP/1.1 401 Unauthorized
content-type: application/json
content-length: 35

{\"error\":{\"message\":\"bad key 123\"}}").await;
                        return;
                    }
                    let _ = s.write_all(b"HTTP/1.1 200 OK
content-type: text/event-stream

").await;
                    for part in ["data: {\"choices\":[{\"delta\":{\"content\":\"你", "好\"}}]}

data: {\"choices\":[{\"delta\":{\"content\":\"呀\"}}]}

", "data: [DONE]

"] {
                        let _ = s.write_all(part.as_bytes()).await;
                        tokio::time::sleep(Duration::from_millis(30)).await;
                    }
                });
            }
        });
        let dir = std::env::temp_dir().join(format!("cc-llm-{}", uuid::Uuid::new_v4()));
        let (l, sec) = (Llm::new(&dir), One(Mutex::new(HashMap::new())));
        l.put(&sec, "m1xx", &json!({"baseUrl": format!("http://127.0.0.1:{port}/v1"), "model": "fake", "key": "sk-test"})).unwrap();
        assert_eq!(l.list(&sec).unwrap()["default"], "m1xx");
        let got = Mutex::new(String::new());
        let r = l.chat(&sec, None, "r1", json!({"messages": []}), |v| got.lock().unwrap().push_str(v["v"].as_str().unwrap_or(""))).await.unwrap();
        assert_eq!(r["content"], "你好呀");
        assert_eq!(*got.lock().unwrap(), "你好呀");
        let e = l.test(&sec, &json!({"id": "m1xx", "key": "sk-wrong"})).await.unwrap_err();
        assert!(e.message.contains("bad key 123"), "{}", e.message);
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn errors_are_readable() {
        assert!(explain(401, r#"{"error":{"message":"Invalid key"}}"#).contains("Invalid key"));
        assert!(explain(404, "").contains("404"));
    }
}
