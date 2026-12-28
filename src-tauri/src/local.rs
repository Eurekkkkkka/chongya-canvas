//! 本机麒扉（KeaFlow）实例发现与回环地址校验。
//! 安全约束：所有探测与直连仅限 `127.0.0.1:<port>`，不暴露局域网，不隐式拉起 WSL。
use crate::{err, tunnel::Comfy, Res};
use bytes::Bytes;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};

/// 常见本机 ComfyUI / 麒扉映射端口（按优先级排序，仅探测 127.0.0.1）
pub const PROBE_PORTS: &[u16] = &[8188, 8189, 8190, 8191, 8192, 8193, 8194, 8195, 18188];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalInstance {
    pub id: String,
    pub name: String,
    pub port: u16,
    pub url: String,
    pub gpu: Option<String>,
    pub vram_gb: Option<f64>,
    pub comfy: Option<String>,
    /// "state" | "probe" | "manual"
    pub source: &'static str,
}

#[derive(Debug, Clone)]
struct StateEntry {
    id: String,
    name: Option<String>,
    port: u16,
}

/// 严格解析本机地址，只允许 `127.0.0.1` 或 `localhost` 的 HTTP 地址或纯端口号。
/// 返回端口号，调用方一律直连 `127.0.0.1:<port>`。
pub fn parse_local_port(input: &str) -> Res<u16> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err(err("BAD_REQUEST", "请输入本机地址，例如 http://127.0.0.1:8188"));
    }
    if raw.chars().all(|c| c.is_ascii_digit()) {
        let p: u16 = raw.parse().map_err(|_| err("BAD_REQUEST", "端口号必须在 1 到 65535 之间"))?;
        return if p > 0 { Ok(p) } else { Err(err("BAD_REQUEST", "端口号必须在 1 到 65535 之间")) };
    }
    if raw.contains('@') || raw.contains('?') || raw.contains('#') || raw.chars().any(char::is_whitespace) {
        return Err(err("BAD_REQUEST", "地址格式不对，只支持 http://127.0.0.1:<端口>"));
    }
    let rest = if let Some(s) = raw.strip_prefix("http://") {
        s
    } else if raw.contains("://") {
        return Err(err("BAD_REQUEST", "仅支持 http://127.0.0.1:<端口> 本机直连"));
    } else {
        raw
    };
    let host_port = rest.trim_end_matches('/');
    if host_port.contains('/') {
        return Err(err("BAD_REQUEST", "地址里不要带路径，例如 http://127.0.0.1:8188"));
    }
    let (host, port_str) = host_port.split_once(':').ok_or_else(|| err("BAD_REQUEST", "缺少端口号，例如 http://127.0.0.1:8188"))?;
    if !matches!(host.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost") {
        return Err(err("BAD_REQUEST", "为了安全，仅支持连接本机 127.0.0.1 地址，不支持局域网或外网地址"));
    }
    if !port_str.chars().all(|c| c.is_ascii_digit()) || port_str.is_empty() {
        return Err(err("BAD_REQUEST", "端口号必须在 1 到 65535 之间"));
    }
    let p: u16 = port_str.parse().map_err(|_| err("BAD_REQUEST", "端口号必须在 1 到 65535 之间"))?;
    if p == 0 {
        return Err(err("BAD_REQUEST", "端口号必须在 1 到 65535 之间"));
    }
    Ok(p)
}

/// 可选读取外部配置的本机实例清单（不要求麒扉改动或写入该文件）；不读取或向外暴露任何 token / 凭据字段。
fn parse_state_json(raw: &str) -> Vec<StateEntry> {
    let Ok(v) = serde_json::from_str::<Value>(raw) else { return vec![] };
    let list: Vec<&Value> = if let Some(arr) = v.as_array() {
        arr.iter().collect()
    } else if let Some(arr) = v["instances"].as_array() {
        arr.iter().collect()
    } else if v.is_object() {
        vec![&v]
    } else {
        vec![]
    };
    let mut out = vec![];
    for item in list {
        let port = item["port"]
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())
            .filter(|&p| p > 0)
            .or_else(|| item["url"].as_str().and_then(|u| parse_local_port(u).ok()));
        let Some(port) = port else { continue };
        // 若显式给了 host，只接受回环地址
        if let Some(host) = item["host"].as_str().filter(|h| !h.is_empty()) {
            if !matches!(host.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost") {
                continue;
            }
        }
        let id = item["id"].as_str().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| port.to_string());
        let name = item["name"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        out.push(StateEntry { id, name, port });
    }
    out
}

fn state_candidates() -> Vec<PathBuf> {
    let mut paths = vec![];
    if let Some(p) = std::env::var_os("KEAFLOW_STATE_FILE").filter(|s| !s.is_empty()) {
        paths.push(PathBuf::from(p));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|s| !s.is_empty()) {
        paths.push(PathBuf::from(local).join("KeaFlow").join("instances.json"));
    }
    paths
}

fn read_state_file(path: &Path) -> Vec<StateEntry> {
    std::fs::read_to_string(path).ok().map(|s| parse_state_json(&s)).unwrap_or_default()
}

pub fn gpu_summary(stats: &Value) -> (Option<String>, Option<f64>, Option<String>) {
    let g = &stats["devices"][0];
    let gpu = g["name"].as_str().map(|n| n.trim_start_matches("cuda:0 ").split(" : ").next().unwrap_or(n).replace("NVIDIA GeForce ", ""));
    let vram_gb = g["vram_total"].as_f64().map(|v| (v / 1073741824.0).round());
    let comfy = stats["system"]["comfyui_version"].as_str().map(str::to_string);
    (gpu, vram_gb, comfy)
}

/// 探测单个 127.0.0.1 端口是否为运行中的 ComfyUI 实例。
pub async fn probe_port(port: u16, id: Option<String>, name: Option<String>, source: &'static str) -> Res<LocalInstance> {
    let addr = format!("127.0.0.1:{port}");
    // 先做短超时 TCP 握手，避免未监听端口拖慢探测
    match tokio::time::timeout(Duration::from_millis(350), tokio::net::TcpStream::connect(&addr)).await {
        Ok(Ok(_)) => {}
        _ => return Err(err("COMFY_DOWN", &format!("127.0.0.1:{port} 没有响应，请先在麒扉启动实例"))),
    }
    let c = Comfy::local(port);
    let r = c.request("GET", "/system_stats", None, Bytes::new(), 2).await?;
    if r.status != 200 {
        return Err(err("COMFY_DOWN", &format!("127.0.0.1:{port} 返回 HTTP {status}，不是可用的 ComfyUI", status = r.status)));
    }
    let stats = r.json().ok().filter(|v| v["system"].is_object()).ok_or_else(|| err("COMFY_DOWN", &format!("127.0.0.1:{port} 不是 ComfyUI 服务")))?;
    let (gpu, vram_gb, comfy) = gpu_summary(&stats);
    Ok(LocalInstance {
        id: id.unwrap_or_else(|| port.to_string()),
        name: name.unwrap_or_else(|| format!("麒扉（本机）:{port}")),
        port,
        url: format!("http://127.0.0.1:{port}"),
        gpu,
        vram_gb,
        comfy,
        source,
    })
}

/// 解析 `wsl.exe -l --running --quiet` 的输出（Windows 下常为 UTF-16LE）
fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[1] == 0 {
        let u16s: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// 解析 `docker ps --format "{{.Names}}\t{{.Ports}}"` 中映射容器 `8188/tcp` 到 `127.0.0.1` 的端口
fn parse_keaflow_docker_ports(stdout: &str) -> Vec<(String, u16)> {
    let mut out = vec![];
    for line in stdout.lines() {
        let mut parts = line.splitn(2, '\t');
        let name = parts.next().unwrap_or("").trim();
        let ports = parts.next().unwrap_or("");
        if name.is_empty() || ports.is_empty() {
            continue;
        }
        for seg in ports.split(',') {
            let s = seg.trim();
            if let Some(rest) = s.strip_prefix("127.0.0.1:") {
                if let Some((host_port, target)) = rest.split_once("->") {
                    if target == "8188/tcp" {
                        if let Some(p) = host_port.parse::<u16>().ok().filter(|&p| p > 0) {
                            out.push((name.to_string(), p));
                        }
                    }
                }
            }
        }
    }
    out
}

/// 仅在麒扉 WSL 发行版**已经在运行**时，只读查询受管容器的 `8188` 本机映射端口。
/// 不会启动已停止的 WSL，不会修改麒扉，也不会在 Windows 弹出命令行黑框。
#[cfg(windows)]
fn discover_running_keaflow_ports() -> Vec<(String, u16)> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Ok(out) = std::process::Command::new("wsl.exe")
        .args(["-l", "--running", "--quiet"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    else {
        return vec![];
    };
    if !out.status.success() {
        return vec![];
    }
    let distros: Vec<String> = decode_wsl_output(&out.stdout)
        .lines()
        .map(|l| l.trim_matches(|c: char| c.is_whitespace() || c == '\0' || c == '\u{feff}'))
        .filter(|l| l.to_ascii_lowercase().starts_with("keaflow"))
        .map(str::to_string)
        .collect();
    let mut found = vec![];
    for d in distros {
        let Ok(ps) = std::process::Command::new("wsl.exe")
            .args([
                "-d",
                &d,
                "-u",
                "root",
                "--",
                "docker",
                "ps",
                "--filter",
                "label=io.keaflow.managed=true",
                "--format",
                "{{.Names}}\t{{.Ports}}",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            continue;
        };
        if ps.status.success() {
            found.extend(parse_keaflow_docker_ports(&String::from_utf8_lossy(&ps.stdout)));
        }
    }
    found
}

#[cfg(not(windows))]
fn discover_running_keaflow_ports() -> Vec<(String, u16)> {
    vec![]
}

/// 自动发现运行中的本机麒扉 / ComfyUI 实例（纯画布侧只读探测，不改动麒扉、不隐式拉起 WSL）：
/// 1. 读取可选的状态文件（若用户或环境配置）
/// 2. 若麒扉 WSL 已在运行，只读查询 `io.keaflow.managed=true` 容器的 `127.0.0.1:<端口>->8188/tcp`
/// 3. 并行探测常见本机回环端口
pub async fn discover() -> Vec<LocalInstance> {
    let docker = tokio::task::spawn_blocking(discover_running_keaflow_ports).await.unwrap_or_default();
    discover_with_docker(&state_candidates(), &docker, PROBE_PORTS).await
}

pub async fn discover_with(state_files: &[PathBuf], ports: &[u16]) -> Vec<LocalInstance> {
    discover_with_docker(state_files, &[], ports).await
}

pub async fn discover_with_docker(state_files: &[PathBuf], docker: &[(String, u16)], ports: &[u16]) -> Vec<LocalInstance> {
    let mut seen = HashSet::new();
    let mut targets: Vec<(u16, Option<String>, Option<String>, &'static str)> = vec![];
    for f in state_files {
        for e in read_state_file(f) {
            if seen.insert(e.port) {
                targets.push((e.port, Some(e.id), e.name, "state"));
            }
        }
    }
    for (name, port) in docker {
        if *port > 0 && seen.insert(*port) {
            targets.push((*port, Some(name.clone()), Some(format!("麒扉（本机）· {name}")), "probe"));
        }
    }
    for &p in ports {
        if seen.insert(p) {
            targets.push((p, None, None, "probe"));
        }
    }
    let futs = targets.into_iter().map(|(port, id, name, src)| probe_port(port, id, name, src));
    futures_util::future::join_all(futs).await.into_iter().flatten().collect()
}

pub fn info_from_stats(stats: &Value, image: &str) -> Value {
    let (gpu, vram_gb, comfy) = gpu_summary(stats);
    json!({"gpu": gpu, "vramGB": vram_gb, "comfy": comfy, "image": image})
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn parse_local_port_accepts_loopback_only() {
        assert_eq!(parse_local_port("8188").unwrap(), 8188);
        assert_eq!(parse_local_port("  http://127.0.0.1:18188/ ").unwrap(), 18188);
        assert_eq!(parse_local_port("http://localhost:8189").unwrap(), 8189);
        assert_eq!(parse_local_port("127.0.0.1:8190").unwrap(), 8190);
        for bad in [
            "",
            "0",
            "65536",
            "https://127.0.0.1:8188",
            "http://192.168.1.5:8188",
            "http://0.0.0.0:8188",
            "http://example.com:8188",
            "http://[::1]:8188",
            "http://127.0.0.1:8188/api",
            "http://user@127.0.0.1:8188",
            "http://127.0.0.1:8188?a=1",
            "http://127.0.0.1",
            "ftp://127.0.0.1:8188",
        ] {
            assert!(parse_local_port(bad).is_err(), "should reject: {bad}");
        }
    }

    #[test]
    fn parse_state_filters_non_loopback_and_secrets() {
        let raw = r#"{
            "instances": [
                {"id": "k1", "name": "图片编辑丨Krea2", "port": 18188, "host": "127.0.0.1", "token": "secret"},
                {"id": "bad", "name": "LAN", "port": 8188, "host": "192.168.1.2"},
                {"id": "k2", "url": "http://localhost:8189/"}
            ]
        }"#;
        let entries = parse_state_json(raw);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].id, "k1");
        assert_eq!(entries[0].name.as_deref(), Some("图片编辑丨Krea2"));
        assert_eq!(entries[0].port, 18188);
        assert_eq!(entries[1].port, 8189);
        assert!(parse_state_json("not json").is_empty());
    }

    #[test]
    fn parses_keaflow_docker_ports_and_utf16_wsl() {
        let out = "gpu-f4s4mh\t127.0.0.1:32768->22/tcp, 127.0.0.1:32772->8188/tcp, 127.0.0.1:32773->8888/tcp\nother\t0.0.0.0:18088->8080/tcp\n";
        assert_eq!(parse_keaflow_docker_ports(out), vec![("gpu-f4s4mh".into(), 32772)]);
        let utf16: Vec<u8> = "KeaFlow-Ubuntu-24.04\r\n".encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(decode_wsl_output(&utf16).trim(), "KeaFlow-Ubuntu-24.04");
    }
    #[tokio::test]
    async fn discover_combines_state_file_and_port_probe() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else { break };
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf).await;
                let body = r#"{"system":{"comfyui_version":"0.42.0"},"devices":[{"name":"cuda:0 NVIDIA GeForce RTX 4060 : x","vram_total":8589934592}]}"#;
                let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            }
        });
        let f = std::env::temp_dir().join(format!("cc-keaflow-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&f, format!(r#"{{"instances":[{{"id":"krea2","name":"图片编辑丨Krea2","port":{port}}}]}}"#)).unwrap();
        let found = discover_with(&[f.clone()], &[port]).await;
        let _ = std::fs::remove_file(&f);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "krea2");
        assert_eq!(found[0].name, "图片编辑丨Krea2");
        assert_eq!(found[0].source, "state");
        assert_eq!(found[0].gpu.as_deref(), Some("RTX 4060"));
        assert_eq!(found[0].vram_gb, Some(8.0));
        assert_eq!(found[0].comfy.as_deref(), Some("0.42.0"));
        // 非 ComfyUI 端口不会被误识别
        let found_empty = discover_with(&[], &[9]).await;
        assert!(found_empty.is_empty());
    }
}
