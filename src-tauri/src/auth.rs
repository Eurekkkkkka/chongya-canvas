//! 镜像鉴权：镜像的 custom_nodes 里有讲师做的插件，插件带一份讲师签名的证书。
//! 连接时画布出一道随机题，插件当场签名作答；证书和答案都对才解析工作流。
//! 用户有实例 root 权限，防的是换成别的镜像，不防把插件整个拷走的人；要防就在证书里限定镜像编号
use crate::{err, ApiError, Res};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::Deserialize;

pub const PATH: &str = "/canvas-auth";
/// 签名时加的前缀，免得别处的签名被拿来用
const CERT: &str = "chongya-canvas-image-v1\n";
const HELLO: &str = "chongya-canvas-hello-v1\n";
const PUBLIC: &str = include_str!("../image-auth.pub");
/// 本版认的公钥；打包前必须由讲师生成（build.rs 会查）
pub fn public_key() -> Vec<u8> {
    unhex(PUBLIC.trim()).unwrap_or_default()
}
/// 每次连接都不同的题目
pub fn nonce() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

#[derive(Deserialize)]
struct Answer {
    payload: String,
    sig: String,
    proof: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct License {
    pub name: String,
    /// 插件的公钥
    key: String,
    /// 限定平台镜像编号；空的不限
    #[serde(default)]
    image_ids: Vec<String>,
}
fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.is_ascii() || s.len() % 2 != 0 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}
fn signed(key: &[u8], msg: String, sig: &str) -> bool {
    unhex(sig).is_some_and(|s| UnparsedPublicKey::new(&ED25519, key).verify(msg.as_bytes(), &s).is_ok())
}

pub fn missing() -> ApiError {
    err("IMAGE", "这台实例不是慎银镜像，画布不能使用。请用课程发放的慎银镜像或进阶镜像重新创建实例")
}
impl License {
    /// 验证书、验答案、对镜像编号
    pub fn open(key: &[u8], nonce: &str, reply: &[u8], image: Option<&str>) -> Res<Self> {
        let bad = || err("IMAGE", "这台实例的镜像鉴权没有通过，画布不能使用。请用课程发放的镜像重新创建实例，或联系专属客服");
        let a: Answer = serde_json::from_slice(reply).map_err(|_| bad())?;
        if !signed(key, format!("{CERT}{}", a.payload), &a.sig) {
            return Err(bad());
        }
        let l: Self = serde_json::from_str(&a.payload).map_err(|_| bad())?;
        if !signed(&unhex(&l.key).ok_or_else(bad)?, format!("{HELLO}{nonce}"), &a.proof) {
            return Err(bad());
        }
        if !l.image_ids.is_empty() && !image.is_some_and(|i| l.image_ids.iter().any(|x| x == i)) {
            return Err(err("IMAGE", &format!("鉴权插件属于「{}」，和这台实例的镜像对不上，画布不能使用", l.name)));
        }
        Ok(l)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    fn pair(n: u8) -> Ed25519KeyPair {
        Ed25519KeyPair::from_seed_unchecked(&[n; 32]).unwrap()
    }
    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }
    pub fn test_key() -> Vec<u8> {
        pair(7).public_key().as_ref().to_vec()
    }
    /// 正规插件的应答
    pub fn answer(ids: &[&str], nonce: &str) -> Vec<u8> {
        let payload = serde_json::json!({"name": "慎银镜像", "imageIds": ids, "key": hex(pair(8).public_key().as_ref())}).to_string();
        let sig = hex(pair(7).sign(format!("{CERT}{payload}").as_bytes()).as_ref());
        let proof = hex(pair(8).sign(format!("{HELLO}{nonce}").as_bytes()).as_ref());
        serde_json::json!({"payload": payload, "sig": sig, "proof": proof}).to_string().into_bytes()
    }
    #[test]
    fn accepts_fresh_answer_only() {
        let (n, m) = (nonce(), nonce());
        assert!(n.len() == 64 && n != m);
        let a = answer(&[], &n);
        assert_eq!(License::open(&test_key(), &n, &a, None).unwrap().name, "慎银镜像");
        assert!(License::open(&test_key(), &m, &a, None).is_err()); // 录下来的旧答案不行
    }
    #[test]
    fn rejects_forged() {
        let n = nonce();
        let a = answer(&[], &n);
        assert!(License::open(&[1; 32], &n, &a, None).is_err()); // 别人签的证书
        assert!(License::open(&[], &n, &a, None).is_err()); // 没配公钥也不放行
        let t = String::from_utf8(a).unwrap().replace("慎银", "山寨");
        assert!(License::open(&test_key(), &n, t.as_bytes(), None).is_err());
        for x in ["", "{}", "{\"payload\":\"{}\",\"sig\":\"zz\",\"proof\":\"é\"}"] {
            assert!(License::open(&test_key(), &n, x.as_bytes(), None).is_err());
        }
    }
    #[test]
    fn image_ids() {
        let n = nonce();
        let go = |i| License::open(&test_key(), &n, &answer(&["101"], &n), i).is_ok();
        assert!(go(Some("101")) && !go(Some("102")) && !go(None));
    }
    /// 真插件的应答：AUTH_PUB 公钥文件、AUTH_REPLY 应答文件、AUTH_NONCE 题目
    #[test]
    fn plugin_output() {
        let (Ok(p), Ok(r), Ok(n)) = (std::env::var("AUTH_PUB"), std::env::var("AUTH_REPLY"), std::env::var("AUTH_NONCE")) else { return };
        let key = unhex(std::fs::read_to_string(p).unwrap().trim()).unwrap();
        println!("插件应答通过：{}", License::open(&key, &n, &std::fs::read(r).unwrap(), None).unwrap().name);
    }
}
