//! 导演台：把画布上的分镜写进时间轴节点。一条工作流一个导演节点，镜头按顺序接成一条片。
//! 模式、素材上限照节点源码和镜像里的说明；H3 的参考类模式要换模型
use crate::{err, Res};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub const AUDIO: &str = "in_audio";
pub const SOURCE: &str = "in_source";
pub const MOTION: &str = "in_motion";
pub const SHEET: &str = "in_sheet";
const MAX_SHOTS: usize = 12;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    H3,
    Bernini,
    Ltx,
}
/// 一种生成模式。start/end：0 没有，1 可不接，2 必接
#[derive(Clone, Copy)]
pub struct Mode {
    pub key: &'static str,
    label: &'static str,
    hint: &'static str,
    start: u8,
    end: u8,
    images: usize,
    videos: usize,
    audios: usize,
    /// 每个镜头至少一个参考素材
    need: bool,
    /// 整片用的素材口
    port: Option<(&'static str, &'static str, &'static str)>,
}
const BASE: Mode = Mode { key: "", label: "", hint: "", start: 0, end: 0, images: 0, videos: 0, audios: 0, need: false, port: None };
const SRC: Option<(&str, &str, &str)> = Some((SOURCE, "video", "源视频"));
const H3: &[Mode] = &[
    Mode { key: "t2v", label: "文生视频", hint: "只写文字，不用素材", ..BASE },
    Mode { key: "i2v", label: "首帧图生视频", hint: "每个镜头接一张首帧图", start: 2, ..BASE },
    Mode { key: "fl2v", label: "首尾帧生视频", hint: "接首帧、尾帧，生成中间过程；可以只接其中一张", start: 1, end: 1, need: true, ..BASE },
    Mode { key: "r2v", label: "多参考生视频", hint: "每个镜头最多 9 张图、3 段视频、3 段音频，内容里写“图1”“视频1”“音频1”指代", images: 9, videos: 3, audios: 3, need: true, ..BASE },
    Mode { key: "v2v", label: "视频转视频", hint: "按顺序切分源视频，逐段按文字重新生成", port: SRC, ..BASE },
    Mode { key: "rv2v", label: "参考素材改视频", hint: "切分源视频，再用最多 9 张图、3 段音频改它，比如换人、换声音", images: 9, audios: 3, port: SRC, ..BASE },
];
const BERNINI: &[Mode] = &[
    Mode { key: "t2v", label: "文生视频", hint: "只写文字，不用素材", ..BASE },
    Mode { key: "i2v", label: "首帧图生视频", hint: "每个镜头接一张首帧图（实验性）", start: 2, ..BASE },
    Mode { key: "fl2v", label: "首尾帧生视频", hint: "每个镜头接首帧和尾帧，生成中间过程", start: 2, end: 2, ..BASE },
    Mode { key: "r2v", label: "多参考生视频", hint: "每个镜头最多 5 张参考图，内容里写“图1”“图2”指代", images: 5, need: true, ..BASE },
    Mode { key: "v2v", label: "视频转视频", hint: "按顺序切分源视频，逐段按文字重新生成", port: SRC, ..BASE },
    Mode { key: "rv2v", label: "参考素材改视频", hint: "切分源视频，再用最多 5 张参考图改它，比如换人、换物", images: 5, need: true, port: SRC, ..BASE },
    Mode { key: "vi2v", label: "内容延展", hint: "按参考图把画面内容延展到整段视频", images: 5, need: true, port: SRC, ..BASE },
    Mode { key: "ads2v", label: "广告植入", hint: "每个镜头接一段要植入的视频", videos: 1, need: true, port: SRC, ..BASE },
    Mode { key: "vrc2v", label: "动作位置微调", hint: "按文字调整主体的动作和位置", port: SRC, ..BASE },
    Mode { key: "mv2v", label: "精细化改视频", hint: "按文字调整风格、光影、色彩、姿态", port: SRC, ..BASE },
];
const LTX: &[Mode] = &[
    Mode { key: "t2v", label: "文生视频", hint: "只写文字，不用画面素材", ..BASE },
    Mode { key: "i2v", label: "首帧图生视频", hint: "每个镜头可接一张首帧图，不接的按文字生成", start: 1, ..BASE },
    Mode { key: "fl2v", label: "首尾帧生视频", hint: "每个镜头可接首帧、尾帧", start: 1, end: 1, ..BASE },
    Mode { key: "sheet", label: "参考图生视频", hint: "接一张角色或道具的设定图，整片参考它", start: 1, port: Some((SHEET, "image", "参考设定图")), ..BASE },
    Mode { key: "motion", label: "参考视频生视频", hint: "接一段参考视频，整片参考它", start: 1, port: Some((MOTION, "video", "参考视频")), ..BASE },
];
impl Kind {
    pub fn of(class: &str) -> Option<Self> {
        match class {
            "MiniMaxH3Director" => Some(Self::H3),
            "ComfyBerniniDirector" => Some(Self::Bernini),
            "LTXDirector" => Some(Self::Ltx),
            _ => None,
        }
    }
    pub fn modes(self) -> &'static [Mode] {
        match self {
            Self::H3 => H3,
            Self::Bernini => BERNINI,
            Self::Ltx => LTX,
        }
    }
    pub fn mode(self, key: &str) -> Option<&'static Mode> {
        self.modes().iter().find(|m| m.key == key)
    }
    /// 单镜最长秒数、整片最长秒数、尺寸步长、默认尺寸
    fn limits(self) -> (f64, f64, i64, (i64, i64)) {
        match self {
            Self::H3 => (10.0, 60.0, 32, (736, 1280)),
            Self::Bernini => (8.0, 60.0, 16, (720, 960)),
            Self::Ltx => (10.0, 20.0, 64, (704, 1280)),
        }
    }
    fn frames(self, sec: f64, fps: f64) -> i64 {
        let n = (sec * fps).round() as i64;
        match self {
            Self::H3 => n.max(5) + (5 - n.max(5)).rem_euclid(17), // 17k+5
            _ => n.max(8),
        }
    }
}
/// 一个镜头。文件名已是实例里的
#[derive(Default)]
pub struct Shot {
    pub start: Option<String>,
    pub end: Option<String>,
    pub images: Vec<String>,
    pub videos: Vec<String>,
    pub audios: Vec<String>,
    pub text: String,
    pub seconds: f64,
}
/// 换模型：UNET 节点、加速 LoRA 节点，两类模式各用哪个文件
struct Swap {
    unet: String,
    lora: Option<String>,
    fl: (Option<String>, Option<String>),
    rf: (Option<String>, Option<String>),
}
pub struct Director {
    pub id: String,
    pub kind: Kind,
    tasks: HashMap<String, String>, // 模式 → 节点里的完整名称
    default: String,
    swap: Option<Swap>,
}
fn list_of<'a>(oi: &'a Value, class: &str, key: &str) -> Vec<&'a str> {
    let v = &oi[class]["input"]["required"][key];
    let l = v[0].as_array().or_else(|| v[1]["options"].as_array());
    l.into_iter().flatten().filter_map(Value::as_str).collect()
}
fn link(v: &Value) -> Option<&str> {
    v.as_array().filter(|a| a.len() == 2)?[0].as_str()
}
/// 节点更新过、旧工作流的参数对不上号时，按声明修回默认值
fn repair(inputs: &mut Map<String, Value>, d: &Value) {
    for g in ["required", "optional"] {
        for (k, spec) in d["input"][g].as_object().into_iter().flatten() {
            let Some(v) = inputs.get(k).filter(|v| !v.is_array()) else { continue };
            let list = spec[0].as_array().or_else(|| spec[1]["options"].as_array());
            let ok = match spec[0].as_str() {
                _ if list.is_some() => list.is_some_and(|l| l.contains(v)),
                Some("BOOLEAN") => v.is_boolean(),
                Some("INT" | "FLOAT") => v.is_number(),
                Some("STRING" | "BDGROUP") => v.is_string(),
                _ => true,
            };
            if !ok && !spec[1]["default"].is_null() {
                inputs.insert(k.clone(), spec[1]["default"].clone());
            }
        }
    }
}
fn swap_of(api: &Map<String, Value>, id: &str, oi: &Value) -> Option<Swap> {
    let (mut at, mut lora) = (link(&api[id]["inputs"]["model"])?.to_string(), None);
    for _ in 0..8 {
        let n = api.get(&at)?;
        match n["class_type"].as_str()? {
            "UNETLoader" => {
                let has = |class: &str, key: &str, now: &str, word: &str, l: &[&str]| {
                    let all = list_of(oi, class, key);
                    // 工作流自己选的就是这一类，优先用它
                    if now.contains(word) && all.contains(&now) {
                        return Some(now.to_string());
                    }
                    l.iter().find(|x| all.contains(x)).map(|x| x.to_string())
                };
                let u = n["inputs"]["unet_name"].as_str().unwrap_or("");
                let w = lora.as_ref().and_then(|l: &String| api[l]["inputs"]["lora_name"].as_str()).unwrap_or("");
                let unet = |word, l: &[&str]| has("UNETLoader", "unet_name", u, word, l);
                let turbo = |word, l: &[&str]| has("LoraLoaderModelOnly", "lora_name", w, word, l);
                return Some(Swap {
                    fl: (
                        unet("fl2va", &["minimax_h3_fl2va_int8_convrot.safetensors", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"]),
                        turbo("fl2v", &["minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors", "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors"]),
                    ),
                    rf: (
                        unet("ref2va", &["minimax_h3_ref2va_int8_convrot.safetensors", "minimax_h3_ref2va_pruned_int8_convrot.safetensors"]),
                        turbo("ref2v", &["minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors", "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"]),
                    ),
                    unet: at,
                    lora,
                });
            }
            "LoraLoaderModelOnly" if lora.is_none() && n["inputs"]["lora_name"].as_str().is_some_and(|x| x.contains("turbo")) => lora = Some(at.clone()),
            _ => {}
        }
        at = link(&n["inputs"]["model"])?.to_string();
    }
    None
}
/// 认出导演节点，顺手修好参数。返回 (导演, 它自己的错误前缀)
pub fn find(api: &mut Map<String, Value>, oi: &Value) -> Option<(Director, String)> {
    let mut l = api.iter().filter_map(|(k, n)| Some((k.clone(), Kind::of(n["class_type"].as_str()?)?)));
    let (id, kind) = l.next()?;
    if l.next().is_some() {
        return None;
    }
    let class = api[&id]["class_type"].as_str()?.to_string();
    repair(api[&id]["inputs"].as_object_mut()?, &oi[&class]);
    let tasks = list_of(oi, &class, "task_type").iter().map(|t| (t.split(" — ").next().unwrap_or(t).trim().to_string(), t.to_string())).collect();
    let now = api[&id]["inputs"]["task_type"].as_str().and_then(|t| t.split(" — ").next()).unwrap_or("").trim();
    let default = kind.mode(now).map_or("i2v", |m| m.key).to_string();
    let swap = if kind == Kind::H3 { swap_of(api, &id, oi) } else { None };
    let own = format!("选项不符 {class}#{id}.");
    Some((Director { id, kind, tasks, default, swap }, own))
}
impl Director {
    fn is_ref(m: &Mode) -> bool {
        matches!(m.key, "r2v" | "v2v" | "rv2v")
    }
    /// 这个模式在这台实例上缺什么
    fn lack(&self, m: &Mode) -> Option<&'static str> {
        if self.kind != Kind::Ltx && !self.tasks.contains_key(m.key) {
            return Some("节点版本太旧");
        }
        if self.kind == Kind::H3 {
            let Some(s) = &self.swap else { return Self::is_ref(m).then_some("认不出模型节点") };
            let x = if Self::is_ref(m) { &s.rf } else { &s.fl };
            if x.0.is_none() {
                return Some(if Self::is_ref(m) { "缺模型 minimax_h3_ref2va_int8_convrot" } else { "缺模型 minimax_h3_fl2va_int8_convrot" });
            }
        }
        None
    }
    pub fn mode_of(&self, v: &Value) -> Option<&'static Mode> {
        self.kind.mode(v.as_str().unwrap_or(&self.default))
    }
    /// 给界面的说明
    pub fn describe(&self, inputs: &Map<String, Value>, p: &mut Value) {
        let (max, total, step, (w0, h0)) = self.kind.limits();
        let pick = |k: &str, d: i64| inputs.get(k).and_then(Value::as_i64).filter(|x| *x >= 256).unwrap_or(d);
        let size = if self.kind == Kind::Ltx { (w0, h0) } else { (pick("width", w0), pick("height", h0)) };
        let need = |n: u8| match n { 2 => json!("required"), 1 => json!("optional"), _ => Value::Null };
        let modes: Vec<Value> = self.kind.modes().iter().map(|m| {
            let mut ports = vec![];
            if let Some((k, t, l)) = m.port {
                ports.push(json!({"key": k, "type": t, "label": l}));
            }
            if self.kind == Kind::Ltx {
                ports.push(json!({"key": AUDIO, "type": "audio", "label": "配音或音乐（可不接）", "optional": true}));
            }
            json!({"key": m.key, "label": m.label, "hint": m.hint, "start": need(m.start), "end": need(m.end), "images": m.images, "videos": m.videos, "audios": m.audios, "need": m.need, "source": m.port.is_some_and(|x| x.0 == SOURCE), "ports": ports, "missing": self.lack(m)})
        }).collect();
        p["dynamic"] = json!({"type": "image", "max": MAX_SHOTS, "start": 1, "label": "镜头"});
        p["director"] = json!({"mode": self.default, "modes": modes, "maxSeconds": max, "maxTotal": total});
        p["hasPrompt"] = json!(true);
        p["promptDefault"] = json!("");
        p["inputs"] = json!([]);
        let mut o = vec![json!({"key": "size", "label": "尺寸", "kind": "size", "step": step, "min": 256, "max": 1920, "values": [format!("{}x{}", size.0, size.1)]})];
        if self.kind != Kind::Ltx {
            o.push(json!({"key": "link", "label": "段间引导", "values": ["自动", "开", "关"]}));
        }
        if self.kind == Kind::H3 {
            o.push(json!({"key": "sound", "label": "声音", "values": ["生成声音", "源视频原声", "静音"]}));
        }
        p["options"] = json!(o);
    }
    fn size(&self, v: &Value, inputs: &Map<String, Value>) -> (i64, i64) {
        let (_, _, step, d) = self.kind.limits();
        let given = v.as_str().and_then(|s| s.split_once('x')).and_then(|(a, b)| Some((a.trim().parse::<i64>().ok()?, b.trim().parse::<i64>().ok()?)));
        let own = || Some((inputs.get("width")?.as_i64()?, inputs.get("height")?.as_i64()?));
        let (w, h) = given.or_else(own).unwrap_or(d);
        let r = |x: i64| ((x as f64 / step as f64).round() as i64 * step).clamp(256, 1920 / step * step);
        (r(w), r(h))
    }
    /// 学员写的“图1”“视频1”“音频1”换成模型认的标记；超出已接数量的不动
    fn tags(&self, m: &Mode, x: &Shot, text: &str) -> String {
        let source = m.port.is_some_and(|p| p.0 == SOURCE);
        let h3 = self.kind == Kind::H3;
        let mut out = String::new();
        let mut rest = text;
        'next: while let Some(c) = rest.chars().next() {
            if h3 && source && rest.starts_with("源视频") {
                out += "<Video 1>";
                rest = &rest["源视频".len()..];
                continue;
            }
            for (word, name, n) in [("参考图", "Picture", x.images.len()), ("图片", "Picture", x.images.len()), ("图", "Picture", x.images.len()), ("视频", "Video", if source { 0 } else { x.videos.len() }), ("音频", "Audio", x.audios.len())] {
                let Some(t) = rest.strip_prefix(word) else { continue };
                let t = t.trim_start_matches(' ');
                let digits: String = t.chars().take_while(char::is_ascii_digit).collect();
                let Some(i) = digits.parse::<usize>().ok().filter(|i| (1..=n).contains(i)) else { continue };
                if h3 {
                    out += &format!("<{name} {i}>");
                } else if name == "Picture" {
                    out += &format!("image{}", i - 1);
                } else {
                    continue;
                }
                rest = &t[digits.len()..];
                continue 'next;
            }
            out.push(c);
            rest = &rest[c.len_utf8()..];
        }
        out
    }
    fn check(&self, m: &Mode, shots: &[Shot], files: &HashMap<String, String>) -> Res<()> {
        let bad = |m: String| Err(err("BAD_REQUEST", &m));
        let (max, total, _, _) = self.kind.limits();
        if let Some(l) = self.lack(m) {
            return bad(format!("「{}」在这台实例上用不了：{l}", m.label));
        }
        if shots.is_empty() || shots.len() > MAX_SHOTS {
            return bad("要有 1–12 个镜头".into());
        }
        if let Some((k, _, l)) = m.port {
            if !files.contains_key(k) {
                return bad(format!("「{l}」还没有连素材"));
            }
        }
        for (n, x) in shots.iter().enumerate() {
            let n = n + 1;
            if x.text.trim().is_empty() {
                return bad(format!("镜头 {n} 还没写内容"));
            }
            if m.start == 2 && x.start.is_none() {
                return bad(format!("镜头 {n} 还没连首帧图"));
            }
            if m.end == 2 && x.end.is_none() {
                return bad(format!("镜头 {n} 还没连尾帧图"));
            }
            if x.images.len() > m.images || x.videos.len() > m.videos || x.audios.len() > m.audios || (m.start == 0 && x.start.is_some()) || (m.end == 0 && x.end.is_some()) {
                return bad(format!("镜头 {n} 的素材超出这个模式的上限"));
            }
            if m.need && x.start.is_none() && x.end.is_none() && x.images.is_empty() && x.videos.is_empty() && x.audios.is_empty() {
                return bad(format!("镜头 {n} 至少接一个素材"));
            }
            if !x.seconds.is_finite() || x.seconds < 1.0 || x.seconds > max {
                return bad(format!("镜头 {n} 的时长要在 1–{max} 秒"));
            }
        }
        if shots.iter().map(|x| x.seconds).sum::<f64>() > total {
            return bad(format!("整片最长 {total} 秒，缩短或减少镜头"));
        }
        Ok(())
    }
    /// 按模式换模型和加速 LoRA；没有对应的加速 LoRA 就不用，步数加到不加速的常用值
    fn model(&self, m: &Mode, api: &mut Map<String, Value>) {
        let Some(s) = &self.swap else { return };
        let (unet, lora) = if Self::is_ref(m) { &s.rf } else { &s.fl };
        if let Some(u) = unet {
            api[&s.unet]["inputs"]["unet_name"] = json!(u);
        }
        let Some(node) = &s.lora else { return };
        if let Some(l) = lora {
            api[node]["inputs"]["lora_name"] = json!(l);
            return;
        }
        let from = api[node]["inputs"]["model"].clone();
        for n in api.values_mut() {
            for v in n["inputs"].as_object_mut().into_iter().flatten().map(|x| x.1) {
                if link(v) == Some(node.as_str()) {
                    *v = from.clone();
                }
            }
        }
        api[&self.id]["inputs"]["steps"] = json!(25);
    }
    pub fn apply(&self, api: &mut Map<String, Value>, shots: &[Shot], style: &str, o: &Value, files: &HashMap<String, String>, trims: &Value) -> Res<()> {
        let m = self.mode_of(&o["mode"]).ok_or_else(|| err("BAD_REQUEST", "没有这个模式"))?;
        self.check(m, shots, files)?;
        self.model(m, api);
        let i = api[&self.id]["inputs"].as_object_mut().unwrap();
        let fps = i.get("frame_rate").and_then(Value::as_f64).filter(|x| *x >= 1.0).unwrap_or(24.0);
        let size = self.size(&o["size"], i);
        let mut t: Value = i.get("timeline_data").and_then(Value::as_str).and_then(|s| serde_json::from_str(s).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
        let mut at = 0;
        let spans: Vec<(i64, i64)> = shots.iter().map(|x| { let n = self.kind.frames(x.seconds, fps); at += n; (at - n, n) }).collect();
        if self.kind == Kind::Ltx {
            self.ltx(i, &mut t, m, shots, &spans, style.trim(), size, fps, files, trims)?;
        } else {
            self.segments(i, &mut t, m, shots, &spans, style.trim(), size, fps, o, files);
        }
        i.insert("timeline_data".into(), json!(t.to_string()));
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    fn segments(&self, i: &mut Map<String, Value>, t: &mut Value, m: &Mode, shots: &[Shot], spans: &[(i64, i64)], style: &str, (w, h): (i64, i64), fps: f64, o: &Value, files: &HashMap<String, String>) {
        let all: i64 = spans.iter().map(|x| x.1).sum();
        let source = files.get(SOURCE).filter(|_| m.port.is_some_and(|p| p.0 == SOURCE));
        let first_last = m.key == "fl2v";
        let neg = i.get("negative_prompt").and_then(Value::as_str).unwrap_or("").to_string();
        // 切同一段源视频时默认带引导，接缝更顺；各镜独立的默认直接切
        let guide = shots.len() > 1 && match o["link"].as_str() { Some("开") => true, Some("关") => false, _ => source.is_some() };
        let img = |f: &Option<String>| f.as_ref().map_or(Value::Null, |f| json!({"imageFile": f, "fileName": ""}));
        let prompt = |x: &Shot| {
            let full = if style.is_empty() { x.text.trim().to_string() } else { format!("{style}\n{}", x.text.trim()) };
            self.tags(m, x, &full)
        };
        let segs: Vec<Value> = shots.iter().zip(spans).enumerate().map(|(n, (x, (start, len)))| {
            let refs: Vec<Value> = x.images.iter().enumerate().map(|(k, f)| json!({"index": k, "imageFile": f, "imageB64": ""})).collect();
            let audios: Vec<Value> = x.audios.iter().enumerate().map(|(k, f)| json!({"index": k, "audioFile": f, "fileName": f, "type": "input", "subfolder": ""})).collect();
            let vid = |k: usize, f: &String| json!({"index": k, "videoFile": f, "fileName": f, "type": "input", "subfolder": ""});
            let videos: Vec<Value> = x.videos.iter().enumerate().map(|(k, f)| vid(k, f)).collect();
            let ads = if m.key == "ads2v" { x.videos.first().map_or(json!({}), |f| vid(0, f)) } else { json!({}) };
            json!({"id": format!("canvas{n}"), "start": start, "length": len, "frameCount": len, "durationSec": x.seconds, "prompt": prompt(x), "negativePrompt": neg, "taskType": "",
                "refs": refs, "refAudios": audios, "refVideos": if m.key == "r2v" { videos } else { vec![] }, "referenceVideo": ads, "genImage": if m.key == "i2v" { img(&x.start) } else { json!({"imageFile": "", "fileName": ""}) },
                "startImage": null, "endImage": null, "continuityFromPrev": guide && n > 0, "refImageSize": "match", "loras": []})
        }).collect();
        let task = self.tasks.get(m.key).cloned().unwrap_or_default();
        let way = if source.is_some() { "video" } else if first_last { "fl2v" } else { "prompt_batch" };
        for (k, v) in [("editMode", json!("segment")), ("timelineMode", json!(way)), ("totalFrames", json!(all)), ("frameRate", json!(fps)), ("width", json!(w)), ("height", json!(h)), ("refMaxSize", json!(w.max(h))), ("videoClips", json!([])), ("runSelectEnabled", json!(false)), ("runSelection", json!([])), ("segments", json!(segs)), ("shots", json!([])), ("keyframes", json!([]))] {
            t[k] = v;
        }
        let f = source.map_or("", |x| x.as_str());
        t["video"] = json!({"fileName": f, "videoFile": f, "subfolder": "", "type": "input", "frames": [], "frameMap": [], "deletedSourceRanges": [], "sourceFrameCount": if f.is_empty() { 0 } else { all }});
        if first_last && self.kind == Kind::H3 {
            t["segments"] = json!([]);
            t["shots"] = shots.iter().enumerate().map(|(n, x)| json!({"id": format!("canvas{n}"), "startImage": img(&x.start), "endImage": img(&x.end), "durationSec": x.seconds, "prompt": prompt(x), "negativePrompt": neg, "continuityFromPrev": guide && n > 0, "loras": []})).collect();
        } else if first_last {
            // 一镜两张：首帧占前半，尾帧占后半，合起来是这一镜的长度
            t["segments"] = json!([]);
            t["keyframes"] = shots.iter().zip(spans).enumerate().flat_map(|(n, (x, (start, len)))| {
                let half = len / 2;
                let key = |tag: &str, f: &Option<String>, at: i64, len: i64, first: bool| json!({"id": format!("canvas{n}{tag}"), "imageFile": f, "start": at, "length": len, "frameCount": len, "prompt": if first { prompt(x) } else { String::new() }, "negativePrompt": neg, "isStartFrame": first, "isEndFrame": !first});
                [key("s", &x.start, *start, half, true), key("e", &x.end, start + half, len - half, false)]
            }).collect();
        }
        t["gen"] = json!({"defaultFrameCount": spans[0].1});
        // 示例里的参考图、公共参数、别的模式的草稿都不带
        t["global"] = json!({"taskType": task, "prompt": style, "refs": [], "refAudios": [], "refVideos": [], "referenceVideo": {}, "continuousReference": false, "genImage": {"imageFile": ""}, "commonEnabled": false});
        t.as_object_mut().unwrap().remove("batchWorkspaces");
        if !t["output"].is_object() {
            t["output"] = json!({});
        }
        // 改视频的按源视频比例，只管长边
        let sound = match o["sound"].as_str() { Some("静音") => "mute", Some("源视频原声") if source.is_some() => "source", _ => "generate" };
        for (k, v) in [("mode", json!(if source.is_some() { "long_edge" } else { "fixed" })), ("width", json!(w)), ("height", json!(h)), ("longEdge", json!(w.max(h))), ("maxExportFrames", json!(0)), ("exportMode", json!("all")), ("audioMode", json!(sound)), ("continuityEnabled", json!(guide)), ("continuityOverlapFrames", json!(if self.kind == Kind::H3 { 22 } else { 9 })), ("sourceWidth", json!(w)), ("sourceHeight", json!(h))] {
            t["output"][k] = v;
        }
        for (k, v) in [("task_type", json!(task)), ("global_prompt", json!(style)), ("width", json!(w)), ("height", json!(h)), ("ref_max_size", json!(w.max(h))), ("total_frames", json!(all)), ("clear_vram_between_segments", json!(true))] {
            i.insert(k.into(), v);
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn ltx(&self, i: &mut Map<String, Value>, t: &mut Value, m: &Mode, shots: &[Shot], spans: &[(i64, i64)], style: &str, (w, h): (i64, i64), fps: f64, files: &HashMap<String, String>, trims: &Value) -> Res<()> {
        let all: i64 = spans.iter().map(|x| x.1).sum();
        let sec = all as f64 / fps;
        let mut segs = vec![];
        for (n, (x, (start, len))) in shots.iter().zip(spans).enumerate() {
            let seg = |tag: &str, f: &str, end: bool| json!({"id": format!("canvas{n}{tag}"), "start": start, "length": len, "prompt": x.text.trim(), "type": "image", "imageFile": f, "isEndFrame": end});
            match (&x.start, &x.end) {
                (None, None) => segs.push(json!({"id": format!("canvas{n}"), "start": start, "length": len, "prompt": x.text.trim(), "type": "text"})),
                (a, b) => {
                    segs.extend(a.as_ref().map(|f| seg("s", f, false)));
                    segs.extend(b.as_ref().map(|f| seg("e", f, true)));
                }
            }
        }
        let pics = segs.iter().filter(|s| s["type"] == json!("image")).count();
        let motion = m.port.filter(|p| p.0 != SOURCE).and_then(|p| files.get(p.0));
        for (k, v) in [("mainTrackEnabled", json!(true)), ("audioTrackEnabled", json!(true)), ("motionTrackEnabled", json!(true)), ("global_prompt", json!(style)), ("retakeMode", json!(false)), ("retakeVideo", Value::Null), ("normalStartFrame", json!(0)), ("normalDurationFrames", json!(all)), ("overrideAudio", json!(false)), ("segments", json!(segs))] {
            t[k] = v;
        }
        t["motionSegments"] = motion.map_or(json!([]), |f| json!([{"id": "canvas_motion", "start": 0, "length": all, "trimStart": 0, "videoFile": f, "fileName": f, "videoStrength": 1.0, "videoAttentionStrength": 0.65}]));
        let audio = files.get(AUDIO);
        t["audioSegments"] = match audio {
            None => json!([]),
            Some(f) => {
                let get = |k: &str| trims[AUDIO][k].as_f64().filter(|x| x.is_finite() && *x >= 0.0);
                let a = get("start").unwrap_or(0.0);
                if get("end").is_some_and(|b| b <= a) {
                    return Err(err("BAD_REQUEST", "音频的结束秒要大于起始秒"));
                }
                let len = get("end").map_or(all, |b| (((b - a) * fps).round() as i64).clamp(1, all));
                json!([{"id": "canvas_audio", "type": "audio", "start": 0, "length": len, "trimStart": (a * fps).round() as i64, "audioFile": f, "fileName": f}])
            }
        };
        // 竖线是镜头分隔符，学员文字里的换掉
        let texts: Vec<String> = shots.iter().map(|x| x.text.trim().replace('|', "，")).collect();
        let lens: Vec<String> = spans.iter().map(|x| x.1.to_string()).collect();
        for (k, v) in [
            ("start_second", json!(0)), ("end_second", json!(sec)), ("duration_seconds", json!(sec)), ("start_frame", json!(0)), ("end_frame", json!(all)), ("duration_frames", json!(all)),
            ("local_prompts", json!(texts.join(" | "))), ("segment_lengths", json!(lens.join(","))), ("guide_strength", json!(vec!["1.00"; pics].join(","))),
            ("use_custom_audio", json!(audio.is_some())), ("use_custom_motion", json!(motion.is_some())), ("override_audio", json!(false)),
            ("custom_width", json!(w)), ("custom_height", json!(h)), ("resize_method", json!("crop")),
        ] {
            i.insert(k.into(), v);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn shot(start: Option<&str>, text: &str, seconds: f64) -> Shot {
        Shot { start: start.map(Into::into), text: text.into(), seconds, ..Default::default() }
    }
    const FL: &str = "minimax_h3_fl2va_int8_convrot.safetensors";
    const RF: &str = "minimax_h3_ref2va_int8_convrot.safetensors";
    const L4: &str = "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors";
    const R8: &str = "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors";
    fn make(class: &str, unets: &[&str], loras: &[&str]) -> (Director, Map<String, Value>) {
        let tasks: Vec<String> = Kind::of(class).unwrap().modes().iter().map(|m| format!("{} — x", m.key)).collect();
        let mut oi = json!({"UNETLoader": {"input": {"required": {"unet_name": [unets]}}}, "LoraLoaderModelOnly": {"input": {"required": {"lora_name": [loras]}}}});
        oi[class] = json!({"input": {"required": {"task_type": [tasks, {"default": "i2v — x"}]}}});
        let mut api = json!({
            "1": {"class_type": "UNETLoader", "inputs": {"unet_name": FL}},
            "2": {"class_type": "LoraLoaderModelOnly", "inputs": {"lora_name": L4, "model": ["1", 0]}},
            "5": {"class_type": class, "inputs": {"task_type": "i2v — x", "frame_rate": 24, "steps": 8, "width": 736, "height": 1280, "negative_prompt": "bad", "model": ["2", 0], "timeline_data": "{\"batchWorkspaces\":{\"x\":1},\"segments\":[{\"prompt\":\"旧\"}],\"audioSegments\":[{\"audioFile\":\"示例.flac\"}]}"}}
        }).as_object().unwrap().clone();
        let d = find(&mut api, &oi).unwrap().0;
        (d, api)
    }
    fn files(l: &[(&str, &str)]) -> HashMap<String, String> {
        l.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }
    fn tl(api: &Map<String, Value>) -> Value {
        serde_json::from_str(api["5"]["inputs"]["timeline_data"].as_str().unwrap()).unwrap()
    }
    fn run(d: &Director, api: &Map<String, Value>, mode: &str, shots: &[Shot], f: &[(&str, &str)]) -> Res<Map<String, Value>> {
        let mut a = api.clone();
        d.apply(&mut a, shots, "", &json!({"mode": mode, "size": "1280x720"}), &files(f), &json!({})).map(|_| a)
    }
    #[test]
    fn h3_first_frame() {
        let (d, api) = make("MiniMaxH3Director", &[FL, RF], &[L4, R8]);
        let mut a = api.clone();
        d.apply(&mut a, &[shot(Some("a.png"), "一", 5.0), shot(Some("b.png"), "二", 8.0)], "电影感", &json!({"size": "1280x720"}), &files(&[]), &json!({})).unwrap();
        let t = tl(&a);
        assert_eq!((&t["segments"][0]["frameCount"], &t["segments"][1]["frameCount"], &t["segments"][1]["start"], &t["totalFrames"]), (&json!(124), &json!(192), &json!(124), &json!(316)));
        assert_eq!((&t["segments"][1]["genImage"]["imageFile"], &t["segments"][0]["prompt"], &t["timelineMode"]), (&json!("b.png"), &json!("电影感\n一"), &json!("prompt_batch")));
        assert!(t["batchWorkspaces"].is_null() && t["output"]["continuityEnabled"] == json!(false));
        assert_eq!((&a["5"]["inputs"]["width"], &a["1"]["inputs"]["unet_name"], &a["2"]["inputs"]["lora_name"]), (&json!(1280), &json!(FL), &json!(L4)));
    }
    #[test]
    fn h3_references_switch_model() {
        let (d, api) = make("MiniMaxH3Director", &[FL, RF], &[L4, R8]);
        let x = Shot { images: vec!["a".into(), "b".into()], videos: vec!["v".into()], audios: vec!["s".into()], ..shot(None, "图1 和图片 2 按视频1 走，用音频1，图9 不动", 5.0) };
        let a = run(&d, &api, "r2v", &[x], &[]).unwrap();
        let s = &tl(&a)["segments"][0];
        assert_eq!(s["prompt"], "<Picture 1> 和<Picture 2> 按<Video 1> 走，用<Audio 1>，图9 不动");
        assert_eq!((&s["refs"][1]["imageFile"], &s["refVideos"][0]["videoFile"], &s["refAudios"][0]["audioFile"]), (&json!("b"), &json!("v"), &json!("s")));
        assert_eq!((&a["1"]["inputs"]["unet_name"], &a["2"]["inputs"]["lora_name"], &a["5"]["inputs"]["task_type"]), (&json!(RF), &json!(R8), &json!("r2v — x")));
        // 没有对应的加速 LoRA：绕过它，加步数
        let (d, api) = make("MiniMaxH3Director", &[FL, RF], &[L4]);
        let a = run(&d, &api, "v2v", &[shot(None, "x", 4.0)], &[(SOURCE, "v.mp4")]).unwrap();
        assert_eq!((&a["5"]["inputs"]["model"], &a["5"]["inputs"]["steps"]), (&json!(["1", 0]), &json!(25)));
        // 没有模型：不让跑
        let (d, api) = make("MiniMaxH3Director", &[FL], &[L4]);
        assert!(run(&d, &api, "r2v", &[Shot { images: vec!["a".into()], ..shot(None, "x", 4.0) }], &[]).unwrap_err().message.contains("ref2va"));
        assert!(run(&d, &api, "t2v", &[shot(None, "x", 4.0)], &[]).is_ok());
    }
    #[test]
    fn h3_source_and_first_last() {
        let (d, api) = make("MiniMaxH3Director", &[FL, RF], &[L4, R8]);
        let l = || [Shot { images: vec!["p".into()], ..shot(None, "把源视频里的人换成图1", 5.0) }, shot(None, "继续", 5.0)];
        let t = tl(&run(&d, &api, "rv2v", &l(), &[(SOURCE, "v.mp4")]).unwrap());
        assert_eq!((&t["timelineMode"], &t["video"]["videoFile"], &t["output"]["mode"], &t["output"]["continuityEnabled"]), (&json!("video"), &json!("v.mp4"), &json!("long_edge"), &json!(true)));
        assert_eq!((&t["segments"][0]["prompt"], &t["segments"][1]["start"]), (&json!("把<Video 1>里的人换成<Picture 1>"), &json!(124)));
        assert!(run(&d, &api, "rv2v", &l(), &[]).is_err());
        let x = Shot { end: Some("e.png".into()), ..shot(Some("s.png"), "走", 5.0) };
        let t = tl(&run(&d, &api, "fl2v", &[x, Shot { end: Some("z".into()), ..shot(None, "停", 3.0) }], &[]).unwrap());
        assert_eq!((&t["timelineMode"], &t["shots"][0]["endImage"]["imageFile"], &t["shots"][1]["startImage"]), (&json!("fl2v"), &json!("e.png"), &Value::Null));
    }
    #[test]
    fn bernini_modes() {
        let (d, api) = make("ComfyBerniniDirector", &[], &[]);
        let x = Shot { end: Some("e".into()), ..shot(Some("s"), "走", 5.0) };
        let t = tl(&run(&d, &api, "fl2v", &[x], &[]).unwrap());
        assert_eq!((&t["keyframes"][0]["frameCount"], &t["keyframes"][1]["start"], &t["keyframes"][1]["isEndFrame"]), (&json!(60), &json!(60), &json!(true)));
        assert!(run(&d, &api, "fl2v", &[shot(Some("s"), "走", 5.0)], &[]).is_err()); // 尾帧必接
        let x = Shot { images: vec!["a".into()], ..shot(None, "图1 走来", 3.0) };
        assert_eq!(tl(&run(&d, &api, "r2v", &[x], &[]).unwrap())["segments"][0]["prompt"], "image0 走来");
        let x = Shot { videos: vec!["ad".into()], ..shot(None, "植入", 3.0) };
        assert_eq!(tl(&run(&d, &api, "ads2v", &[x], &[(SOURCE, "v")]).unwrap())["segments"][0]["referenceVideo"]["videoFile"], "ad");
        let x = Shot { images: vec!["a".into(); 6], ..shot(None, "x", 3.0) };
        assert!(run(&d, &api, "r2v", &[x], &[]).is_err()); // 最多 5 张
    }
    #[test]
    fn ltx_tracks() {
        let (d, api) = make("LTXDirector", &[], &[]);
        let l = || [Shot { end: Some("z.png".into()), ..shot(Some("a.png"), "甲|乙", 2.0) }, shot(None, "丙", 3.0)];
        let a = run(&d, &api, "fl2v", &l(), &[]).unwrap();
        let (t, i) = (tl(&a), &a["5"]["inputs"]);
        assert_eq!((&t["audioSegments"], &t["motionSegments"], &t["segments"][1]["isEndFrame"], &t["segments"][2]["type"]), (&json!([]), &json!([]), &json!(true), &json!("text")));
        assert_eq!((&i["local_prompts"], &i["segment_lengths"], &i["guide_strength"], &i["use_custom_motion"]), (&json!("甲，乙 | 丙"), &json!("48,72"), &json!("1.00,1.00"), &json!(false)));
        let mut a = api.clone();
        d.apply(&mut a, &[shot(None, "甲", 2.0)], "", &json!({"mode": "motion"}), &files(&[(MOTION, "m.mp4"), (AUDIO, "v.wav")]), &json!({AUDIO: {"start": 1.5, "end": 2.5}})).unwrap();
        let t = tl(&a);
        assert_eq!((&t["motionSegments"][0]["videoFile"], &t["audioSegments"][0]["trimStart"], &t["audioSegments"][0]["length"], &a["5"]["inputs"]["use_custom_motion"]), (&json!("m.mp4"), &json!(36), &json!(24), &json!(true)));
        assert!(run(&d, &api, "sheet", &[shot(None, "x", 2.0)], &[]).is_err());
        assert!(run(&d, &api, "t2v", &[shot(None, "甲", 10.0), shot(None, "乙", 10.0), shot(None, "丙", 1.0)], &[]).is_err());
    }
    #[test]
    fn rejects_incomplete() {
        let (d, api) = make("MiniMaxH3Director", &[FL, RF], &[L4, R8]);
        for l in [vec![], vec![shot(Some("a"), " ", 5.0)], vec![shot(None, "x", 5.0)], vec![shot(Some("a"), "x", 11.0)]] {
            assert!(run(&d, &api, "i2v", &l, &[]).is_err());
        }
        assert!(run(&d, &api, "t2v", &[shot(Some("a"), "x", 5.0)], &[]).is_err()); // 模式用不到的素材
        assert!(run(&d, &api, "mixed", &[shot(None, "x", 5.0)], &[]).is_err());
    }
    #[test]
    fn repairs_shifted_widgets() {
        let d = json!({"input": {"optional": {"a": ["BOOLEAN", {"default": true}], "b": [["raw", "ffv1"], {"default": "raw"}], "c": ["STRING", {"default": ""}], "m": ["MODEL"]}}});
        let mut i = json!({"a": "性能", "b": false, "c": "ok", "m": ["1", 0]}).as_object().unwrap().clone();
        repair(&mut i, &d);
        assert_eq!(Value::Object(i), json!({"a": true, "b": "raw", "c": "ok", "m": ["1", 0]}));
    }
}
