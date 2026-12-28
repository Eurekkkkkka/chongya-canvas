//! SSH 直连实例内的 ComfyUI。每个请求走一条 direct-tcpip 通道，不在本机开端口。
use crate::{err, Res};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::Request;
use hyper_util::rt::TokioIo;
use russh::{client, keys::{HashAlg, PublicKeyOrCertificate}};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

pub struct SshTarget {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
}
struct Verify {
    expected: Option<String>,
    seen: Arc<Mutex<Option<String>>>,
}
impl client::Handler for Verify {
    type Error = russh::Error;
    async fn check_server_key(&mut self, k: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let fp = k.public_key().fingerprint(HashAlg::Sha256).to_string();
        let ok = self.expected.as_ref().is_none_or(|e| *e == fp);
        *self.seen.lock().unwrap() = Some(fp);
        Ok(ok)
    }
}
enum Transport {
    Ssh(client::Handle<Verify>),
    /// 仅限本机 127.0.0.1 直连（不走 SSH，也不走系统代理）
    Tcp(String),
}
pub trait Io: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> Io for T {}
pub struct Comfy {
    t: Transport,
    pub port: u32,
}
pub struct Reply {
    pub status: u16,
    pub body: Bytes,
}
impl Reply {
    pub fn json(&self) -> Res<serde_json::Value> {
        serde_json::from_slice(&self.body).map_err(|_| err("COMFY", "ComfyUI 返回了无法识别的内容"))
    }
}

impl Comfy {
    /// 返回连接和主机指纹；expected 给了就必须一致
    pub async fn ssh(t: &SshTarget, expected: Option<String>) -> Res<(Self, String)> {
        let seen = Arc::new(Mutex::new(None));
        let cfg = client::Config { keepalive_interval: Some(Duration::from_secs(15)), keepalive_max: 4, nodelay: true, window_size: 16 << 20, channel_buffer_size: 512, ..Default::default() };
        let h = Verify { expected: expected.clone(), seen: seen.clone() };
        let r = tokio::time::timeout(Duration::from_secs(20), client::connect(Arc::new(cfg), (t.host.as_str(), t.port), h)).await;
        let fp = seen.lock().unwrap().clone();
        let mut c = match r {
            Err(_) => return Err(err("SSH", "连接实例超时，确认实例正在运行")),
            Ok(Err(_)) if expected.is_some() && fp.is_some() && fp != expected => return Err(err("HOST_KEY", "这台实例的身份和上次不一样，已停止连接。如果你换过镜像或重装过，请先在列表里清除记录")),
            Ok(Err(_)) => return Err(err("SSH", "连不上实例，确认实例正在运行、网络正常")),
            Ok(Ok(c)) => c,
        };
        let a = tokio::time::timeout(Duration::from_secs(20), c.authenticate_password(&t.user, &t.password)).await.map_err(|_| err("SSH", "登录实例超时"))?.map_err(|_| err("SSH", "登录实例失败"))?;
        if !a.success() {
            return Err(err("SSH_AUTH", "实例不接受平台给的密码。如果你在实例里改过密码，请在平台重置"));
        }
        Ok((Self { t: Transport::Ssh(c), port: 8188 }, fp.unwrap_or_default()))
    }
    /// 直连本机回环地址 127.0.0.1:<port>，不开放局域网或外网地址
    pub fn local(port: u16) -> Self {
        Self { t: Transport::Tcp(format!("127.0.0.1:{port}")), port: port as u32 }
    }
    #[cfg(test)]
    pub fn tcp(addr: String) -> Self {
        Self { t: Transport::Tcp(addr), port: 8188 }
    }
    pub fn is_local(&self) -> bool {
        matches!(self.t, Transport::Tcp(_))
    }
    pub fn closed(&self) -> bool {
        match &self.t {
            Transport::Ssh(h) => h.is_closed(),
            Transport::Tcp(_) => false,
        }
    }
    pub async fn request(&self, method: &str, path: &str, ctype: Option<&str>, body: Bytes, secs: u64) -> Res<Reply> {
        let lost = |_| err("LOST", "和实例的连接断了");
        let req = {
            let mut b = Request::builder().method(method).uri(path).header("Host", format!("127.0.0.1:{}", self.port)).header("Connection", "close");
            if let Some(c) = ctype {
                b = b.header("Content-Type", c);
            }
            b.body(Full::new(body)).map_err(|_| err("INTERNAL", "请求构造失败"))?
        };
        let work = async {
            match &self.t {
                Transport::Ssh(h) => {
                    let ch = h.channel_open_direct_tcpip("127.0.0.1", self.port, "127.0.0.1", 0).await.map_err(|_| if h.is_closed() { err("LOST", "和实例的连接断了") } else { err("COMFY_DOWN", "ComfyUI 没有响应，可能还在启动") })?;
                    send(TokioIo::new(ch.into_stream()), req).await
                }
                Transport::Tcp(a) => send(TokioIo::new(tokio::net::TcpStream::connect(a.as_str()).await.map_err(lost)?), req).await,
            }
        };
        let _ = lost as fn(std::io::Error) -> crate::ApiError;
        tokio::time::timeout(Duration::from_secs(secs), work).await.map_err(|_| err("LOST", "实例没有响应"))?
    }
    /// 一条到 ComfyUI 的原始连接（给 WebSocket 用）
    pub async fn stream(&self) -> Res<Box<dyn Io>> {
        match &self.t {
            Transport::Ssh(h) => {
                let ch = tokio::time::timeout(Duration::from_secs(20), h.channel_open_direct_tcpip("127.0.0.1", self.port, "127.0.0.1", 0)).await.map_err(|_| err("LOST", "实例没有响应"))?.map_err(|_| err("LOST", "和实例的连接断了"))?;
                Ok(Box::new(ch.into_stream()))
            }
            Transport::Tcp(a) => Ok(Box::new(tokio::net::TcpStream::connect(a.as_str()).await.map_err(|_| err("LOST", "连不上"))?)),
        }
    }
    pub async fn get(&self, path: &str) -> Res<Reply> {
        self.request("GET", path, None, Bytes::new(), 60).await
    }
    pub async fn post(&self, path: &str, v: &serde_json::Value) -> Res<Reply> {
        self.request("POST", path, Some("application/json"), v.to_string().into(), 60).await
    }
}
async fn send<I>(io: TokioIo<I>, req: Request<Full<Bytes>>) -> Res<Reply>
where
    I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let lost = |_| err("LOST", "和实例的连接断了");
    let (mut s, conn) = hyper::client::conn::http1::handshake(io).await.map_err(lost)?;
    let task = tokio::spawn(async move {
        let _ = conn.await;
    });
    let r = async {
        let res = s.send_request(req).await.map_err(lost)?;
        let status = res.status().as_u16();
        let body = Limited::new(res.into_body(), 600 * 1024 * 1024).collect().await.map_err(|_| err("LOST", "下载中断"))?.to_bytes();
        Ok(Reply { status, body })
    }
    .await;
    task.abort();
    r
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use russh::{server, server::{Auth, Msg, Server as _, Session}, Channel};

    /// 测试用 SSH 服务器：只认一个密码，把 direct-tcpip 转到给定地址
    #[derive(Clone)]
    struct Srv(String);
    impl server::Server for Srv {
        type Handler = Self;
        fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
            self.clone()
        }
    }
    impl server::Handler for Srv {
        type Error = russh::Error;
        async fn auth_password(&mut self, u: &str, p: &str) -> Result<Auth, Self::Error> {
            Ok(if u == "root" && p == "right" { Auth::Accept } else { Auth::reject() })
        }
        async fn channel_open_direct_tcpip(&mut self, ch: Channel<Msg>, _: &str, _: u32, _: &str, _: u32, reply: server::ChannelOpenHandle, _: &mut Session) -> Result<(), Self::Error> {
            reply.accept().await;
            let to = self.0.clone();
            tokio::spawn(async move {
                let mut a = ch.into_stream();
                if let Ok(mut b) = tokio::net::TcpStream::connect(to).await {
                    let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
                }
            });
            Ok(())
        }
    }
    pub async fn ssh_server(to: String) -> u16 {
        let key = russh::keys::PrivateKey::random(&mut russh::keys::key::safe_rng(), russh::keys::Algorithm::Ed25519).unwrap();
        let cfg = Arc::new(server::Config { keys: vec![key], auth_rejection_time: Duration::from_millis(10), ..Default::default() });
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = Srv(to).run_on_socket(cfg, &l).await;
        });
        p
    }
    fn target(port: u16, pw: &str) -> SshTarget {
        SshTarget { host: "127.0.0.1".into(), port, user: "root".into(), password: pw.into() }
    }
    #[tokio::test]
    async fn over_ssh_password_and_host_key() {
        let web = crate::engine::tests::comfy(vec![("GET /system_stats", r#"{"ok":1}"#.as_bytes().to_vec())]).await.0;
        let p = ssh_server(web).await;
        let (c, fp) = Comfy::ssh(&target(p, "right"), None).await.unwrap();
        assert_eq!(c.get("/system_stats").await.unwrap().json().unwrap()["ok"], 1);
        assert_eq!(c.get("/system_stats").await.unwrap().status, 200); // 同一连接可反复用
        assert!(fp.starts_with("SHA256:"));
        assert!(Comfy::ssh(&target(p, "right"), Some(fp)).await.is_ok());
        assert_eq!(Comfy::ssh(&target(p, "right"), Some("SHA256:other".into())).await.err().unwrap().code, "HOST_KEY");
        assert_eq!(Comfy::ssh(&target(p, "wrong"), None).await.err().unwrap().code, "SSH_AUTH");
    }
    /// 手动跑：cargo test --release bench_throughput -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn bench_throughput() {
        let web = crate::engine::tests::comfy(vec![("GET /big", vec![7u8; 40 << 20])]).await.0;
        let p = ssh_server(web).await;
        let (c, _) = Comfy::ssh(&target(p, "right"), None).await.unwrap();
        let t = std::time::Instant::now();
        let n = c.get("/big").await.unwrap().body.len();
        println!("{:.0} MB/s", n as f64 / 1048576.0 / t.elapsed().as_secs_f64());
    }
}
