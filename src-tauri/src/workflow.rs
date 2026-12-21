//! 镜像工作流：界面格式转 API 格式、识别输入输出、填参数。全程只在内存里，不落盘。
use crate::{director, err, refs, Res};
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet, VecDeque};

const REF_NODE: &str = "MiniMaxH3ReferenceToVideo";
pub const MULTI_REF_ID: &str = "h3-multi-ref";

fn arr(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], |a| a.as_slice())
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn key(v: &Value) -> String {
    v.as_str().map_or_else(|| v.to_string(), Into::into)
}
fn link_of(v: &Value) -> Option<(&str, u64)> {
    let a = v.as_array().filter(|a| a.len() == 2)?;
    Some((a[0].as_str()?, a[1].as_u64()?))
}
fn is_widget(v: &Value) -> bool {
    v[0].is_array() || matches!(s(&v[0]), "INT" | "FLOAT" | "STRING" | "BOOLEAN" | "COMBO") || s(&v[0]).starts_with("COMFY_DYNAMICCOMBO")
}
fn options(v: &Value) -> Option<&Vec<Value>> {
    v[0].as_array().or_else(|| if s(&v[0]) == "COMBO" { v[1]["options"].as_array() } else { None })
}
/// 按节点声明顺序列出输入：(名称, 声明, 是否必填)
fn specs(d: &Value) -> Vec<(String, &Value, bool)> {
    let mut o = vec![];
    for k in ["required", "optional"] {
        let Some(g) = d["input"][k].as_object() else { continue };
        let order: Vec<String> = match d["input_order"][k].as_array() {
            Some(a) => a.iter().map(|x| s(x).to_string()).collect(),
            None => g.keys().cloned().collect(),
        };
        for n in order {
            if let Some(v) = g.get(&n) {
                o.push((n, v, k == "required"));
            }
        }
    }
    o
}
fn is_save(c: &str) -> bool {
    matches!(c, "SaveImage" | "SaveVideo" | "VHS_VideoCombine") || c.starts_with("SaveAudio") || c.starts_with("Display Any")
}
/// 会产出成片的节点；只做预览的视频合成（不保存）不算
fn outputs_of(api: &Map<String, Value>) -> Vec<String> {
    let all = || api.iter().filter(|(_, n)| is_save(s(&n["class_type"])));
    // 显示文字的调试节点：有别的成品时不算输出
    let media = all().any(|(_, n)| !s(&n["class_type"]).starts_with("Display Any"));
    let all = || api.iter().filter(move |(_, n)| is_save(s(&n["class_type"])) && !(media && s(&n["class_type"]).starts_with("Display Any")));
    let real: Vec<String> = all().filter(|(_, n)| n["inputs"]["save_output"] != json!(false)).map(|x| x.0.clone()).collect();
    if real.is_empty() { all().map(|x| x.0.clone()).collect() } else { real }
}
/// 这些节点和它们的全部上游
fn upstream(api: &Map<String, Value>, from: &[String]) -> HashSet<String> {
    let mut keep = HashSet::new();
    let mut q = from.to_vec();
    while let Some(id) = q.pop() {
        let Some(n) = api.get(&id) else { continue };
        if keep.insert(id) {
            q.extend(n["inputs"].as_object().into_iter().flat_map(|m| m.values()).filter_map(|v| link_of(v).map(|l| l.0.to_string())));
        }
    }
    keep
}
fn media_of_save(c: &str) -> &'static str {
    if c.contains("Image") {
        "image"
    } else if c.contains("Video") {
        "video"
    } else if c.contains("Audio") {
        "audio"
    } else {
        "text"
    }
}
fn loader(c: &str) -> Option<(&'static str, &'static str)> {
    match c {
        "LoadImage" => Some(("image", "image")),
        "LoadAudio" => Some(("audio", "audio")),
        "LoadVideo" => Some(("video", "file")),
        "VHS_LoadVideo" => Some(("video", "video")),
        _ => None,
    }
}

pub struct Converted {
    pub api: Map<String, Value>,
    pub errors: Vec<String>,
}
struct Graph<'a> {
    nodes: HashMap<String, &'a Value>,
    links: HashMap<u64, &'a Value>,
    sets: HashMap<String, &'a Value>,
}
enum Src {
    Link(String, u64),
    Val(Value),
}
impl<'a> Graph<'a> {
    fn new(j: &'a Value) -> Self {
        let is_set = |n: &&Value| matches!(s(&n["type"]), "SetNode" | "easy setNode");
        Self {
            nodes: arr(&j["nodes"]).iter().map(|n| (key(&n["id"]), n)).collect(),
            links: arr(&j["links"]).iter().filter_map(|l| Some((l[0].as_u64()?, l))).collect(),
            sets: arr(&j["nodes"]).iter().filter(is_set).map(|n| (key(&n["widgets_values"][0]), n)).collect(),
        }
    }
    /// 顺着 Reroute、Set/Get、旁路找到真正的来源
    fn src(&self, link: &Value, depth: u32) -> Option<Src> {
        let l = self.links.get(&link.as_u64()?)?;
        if depth > 60 {
            return None;
        }
        let n = self.nodes.get(&key(&l[1]))?;
        match s(&n["type"]) {
            "Reroute" | "Reroute (rgthree)" | "SetNode" | "easy setNode" => return self.src(&n["inputs"][0]["link"], depth + 1),
            "GetNode" | "easy getNode" => {
                let st = self.sets.get(&key(&n["widgets_values"][0]))?;
                return if st["mode"] == json!(2) { None } else { self.src(&st["inputs"][0]["link"], depth + 1) };
            }
            "PrimitiveNode" => return Some(Src::Val(n["widgets_values"][0].clone())),
            _ => {}
        }
        match n["mode"].as_u64() {
            Some(2) => None,
            Some(4) => {
                let t = s(&l[5]);
                let same: Vec<&Value> = arr(&n["inputs"]).iter().filter(|i| s(&i["type"]) == t || s(&i["type"]) == "*" || t == "*").collect();
                let pick = same.get(l[2].as_u64()? as usize).copied().or_else(|| same.iter().copied().find(|i| !i["link"].is_null()))?;
                self.src(&pick["link"], depth + 1)
            }
            _ => Some(Src::Link(key(&n["id"]), l[2].as_u64()?)),
        }
    }
}
fn off(n: &Value) -> bool {
    matches!(n["mode"].as_u64(), Some(2 | 4))
}
fn widgets(n: &Value, d: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    let wv = &n["widgets_values"];
    if let Some(o) = wv.as_object() {
        for (k, v) in o {
            if k != "videopreview" {
                out.insert(k.clone(), v.clone());
            }
        }
        return out;
    }
    let w = arr(wv);
    let mut p = 0;
    for (k, v, _) in specs(d) {
        let group = s(&v[0]).ends_with("GROUP") && !arr(&n["inputs"]).iter().any(|i| s(&i["name"]) == k && i["widget"].is_null());
        if !group && (!is_widget(v) || v[1]["forceInput"] == json!(true)) {
            continue;
        }
        if p >= w.len() {
            break;
        }
        let x = w[p].clone();
        p += 1;
        out.insert(k.clone(), x.clone());
        if s(&v[0]).starts_with("COMFY_DYNAMICCOMBO") {
            if let Some(o) = arr(&v[1]["options"]).iter().find(|o| o["key"] == x) {
                for g in ["required", "optional"] {
                    for sk in o["inputs"][g].as_object().into_iter().flat_map(|m| m.keys()) {
                        if p < w.len() {
                            out.insert(format!("{k}.{sk}"), w[p].clone());
                            p += 1;
                        }
                    }
                }
            }
        }
        let ctl = v[1]["control_after_generate"] == json!(true) || ((k == "seed" || k == "noise_seed") && s(&v[0]) == "INT");
        if ctl && p < w.len() && matches!(s(&w[p]), "fixed" | "randomize" | "increment" | "decrement") {
            p += 1;
        }
        if ["image_upload", "audio_upload", "video_upload"].iter().any(|u| v[1][*u] == json!(true)) && p < w.len() && (w[p].is_null() || matches!(s(&w[p]), "image" | "audio" | "video" | "")) && (w[p].is_null() || w[p].is_string()) {
            p += 1;
        }
    }
    out
}

/// 把子图摊平成普通节点。没有子图返回 None
pub fn flatten(j: &Value) -> Option<Value> {
    let defs: HashMap<&str, &Value> = arr(&j["definitions"]["subgraphs"]).iter().map(|d| (s(&d["id"]), d)).collect();
    if defs.is_empty() {
        return None;
    }
    struct F<'a> {
        defs: HashMap<&'a str, &'a Value>,
        nodes: Vec<Value>,
        links: Vec<(u64, (String, u64), (String, u64), Value)>,
        next: u64,
    }
    impl<'a> F<'a> {
        fn id(&mut self) -> u64 {
            self.next += 1;
            self.next
        }
        /// 摊开一层；ins 是外面接进来的来源和改过的值，返回各输出口的真正来源
        fn run(&mut self, g: &'a Value, pre: &str, ins: &[(Option<(String, u64)>, Option<Value>)], outs: usize, depth: u32) -> Vec<Option<(String, u64)>> {
            let mut result = vec![None; outs];
            if depth > 8 {
                return result;
            }
            let get = |l: &'a Value, i: usize, k: &str| if l.is_array() { &l[i] } else { &l[k] };
            let links: HashMap<u64, &'a Value> = arr(&g["links"]).iter().filter_map(|l| Some((get(l, 0, "id").as_u64()?, l))).collect();
            let mut subs: HashMap<String, Vec<Option<(String, u64)>>> = HashMap::new();
            // 内层子图先摊开；来源若还是子图，按需递归
            fn source<'b>(f: &mut F<'b>, g: &'b Value, links: &HashMap<u64, &'b Value>, subs: &mut HashMap<String, Vec<Option<(String, u64)>>>, pre: &str, ins: &[(Option<(String, u64)>, Option<Value>)], lid: u64, depth: u32) -> Result<(String, u64), Option<Value>> {
                let Some(l) = links.get(&lid) else { return Err(None) };
                let (o, slot) = if l.is_array() { (key(&l[1]), l[2].as_u64().unwrap_or(0)) } else { (key(&l["origin_id"]), l["origin_slot"].as_u64().unwrap_or(0)) };
                if o == "-10" {
                    return match ins.get(slot as usize) {
                        Some((Some(x), _)) => Ok(x.clone()),
                        Some((None, v)) => Err(v.clone()),
                        None => Err(None),
                    };
                }
                let n = arr(&g["nodes"]).iter().find(|n| key(&n["id"]) == o);
                match n.and_then(|n| f.defs.get(s(&n["type"])).copied().map(|d| (n, d))) {
                    Some((n, d)) if !off(n) => {
                        expand(f, g, links, subs, pre, ins, n, d, depth);
                        subs[&o].get(slot as usize).cloned().flatten().ok_or(None)
                    }
                    _ => Ok((format!("{pre}{o}"), slot)),
                }
            }
            fn expand<'b>(f: &mut F<'b>, g: &'b Value, links: &HashMap<u64, &'b Value>, subs: &mut HashMap<String, Vec<Option<(String, u64)>>>, pre: &str, ins: &[(Option<(String, u64)>, Option<Value>)], n: &'b Value, d: &'b Value, depth: u32) {
                let o = key(&n["id"]);
                if subs.contains_key(&o) {
                    return;
                }
                subs.insert(o.clone(), vec![]);
                // 提升出来的参数：按顺序对应 widgets_values
                let (mut inner, mut w) = (vec![], 0);
                for di in arr(&d["inputs"]) {
                    let ni = arr(&n["inputs"]).iter().find(|i| i["name"] == di["name"]);
                    let widget = ni.is_some_and(|i| !i["widget"].is_null());
                    let v = if widget { let v = n["widgets_values"].get(w).filter(|v| !v.is_null()).cloned(); w += 1; v } else { None };
                    let src = ni.and_then(|i| i["link"].as_u64()).map(|lid| source(f, g, links, subs, pre, ins, lid, depth));
                    inner.push(match src {
                        Some(Ok(x)) => (Some(x), None),
                        Some(Err(x)) => (None, x.or(v)),
                        None => (None, v),
                    });
                }
                let r = f.run(d, &format!("{pre}{o}:"), &inner, arr(&d["outputs"]).len(), depth + 1);
                subs.insert(o, r);
            }
            for n in arr(&g["nodes"]) {
                let o = key(&n["id"]);
                if let Some(d) = self.defs.get(s(&n["type"])).copied() {
                    if !off(n) {
                        expand(self, g, &links, &mut subs, pre, ins, n, d, depth);
                    }
                    continue;
                }
                let mut m = n.clone();
                m["id"] = json!(format!("{pre}{o}"));
                for (slot, i) in arr(&n["inputs"]).iter().enumerate() {
                    let Some(lid) = i["link"].as_u64() else { continue };
                    match source(self, g, &links, &mut subs, pre, ins, lid, depth) {
                        Ok(src) => {
                            let new = self.id();
                            m["inputs"][slot]["link"] = json!(new);
                            self.links.push((new, src, (format!("{pre}{o}"), slot as u64), i["type"].clone()));
                        }
                        Err(v) => {
                            m["inputs"][slot]["link"] = Value::Null;
                            // 外面改过的参数值覆盖里面的默认值
                            if let (Some(v), Some(name)) = (v, i["widget"]["name"].as_str()) {
                                m["canvas_values"][name] = v;
                            }
                        }
                    }
                }
                self.nodes.push(m);
            }
            for l in arr(&g["links"]) {
                if key(get(l, 3, "target_id")) == "-20" {
                    let (Some(id), Some(slot)) = (get(l, 0, "id").as_u64(), get(l, 4, "target_slot").as_u64()) else { continue };
                    if let (Some(r), Ok(x)) = (result.get_mut(slot as usize), source(self, g, &links, &mut subs, pre, ins, id, depth)) {
                        *r = Some(x);
                    }
                }
            }
            result
        }
    }
    let mut f = F { defs, nodes: vec![], links: vec![], next: 0 };
    f.run(j, "", &[], 0, 0);
    let links: Vec<Value> = f.links.into_iter().map(|(i, a, b, t)| json!([i, a.0, a.1, b.0, b.1, t])).collect();
    Some(json!({"nodes": f.nodes, "links": links}))
}

pub fn convert(j: &Value, oi: &Value) -> Converted {
    let mut errors: Vec<String> = vec![];
    let flat = flatten(j);
    let j = flat.as_ref().unwrap_or(j);
    let g = Graph::new(j);
    let mut all: Map<String, Value> = Map::new();
    for n in arr(&j["nodes"]) {
        let ty = s(&n["type"]);
        let d = &oi[ty];
        if off(n) || !d.is_object() {
            continue;
        }
        let mut inputs = widgets(n, d);
        for (k, v) in n["canvas_values"].as_object().into_iter().flatten() {
            inputs.insert(k.clone(), v.clone());
        }
        for i in arr(&n["inputs"]) {
            if i["link"].is_null() {
                continue;
            }
            match g.src(&i["link"], 0) {
                Some(Src::Link(id, slot)) => {
                    inputs.insert(s(&i["name"]).into(), json!([id, slot]));
                }
                Some(Src::Val(v)) => {
                    inputs.insert(s(&i["name"]).into(), v);
                }
                None if i["widget"].is_null() => {
                    inputs.remove(s(&i["name"]));
                }
                None => {}
            }
        }
        let title = n["title"].as_str().unwrap_or(ty);
        all.insert(key(&n["id"]), json!({"class_type": ty, "inputs": inputs, "_meta": {"title": title}}));
    }
    // 只留保存节点的上游
    let mut keep: HashSet<String> = HashSet::new();
    let mut q = outputs_of(&all);
    while let Some(id) = q.pop() {
        let Some(n) = all.get(&id) else {
            let ty = g.nodes.get(&id).map_or("", |n| s(&n["type"]));
            errors.push(format!("缺节点 {ty}"));
            continue;
        };
        if !keep.insert(id) {
            continue;
        }
        q.extend(n["inputs"].as_object().unwrap().values().filter_map(|v| link_of(v).map(|l| l.0.to_string())));
    }
    all.retain(|k, _| keep.contains(k));
    for (id, n) in all.iter_mut() {
        let ty = s(&n["class_type"]).to_string();
        for (k, v, req) in specs(&oi[&ty]) {
            let x = n["inputs"][&k].clone();
            if x.is_null() {
                if req && is_widget(v) && !v[1]["default"].is_null() {
                    n["inputs"][&k] = v[1]["default"].clone();
                } else if req && !s(&v[0]).ends_with("GROUP") && !s(&v[0]).contains("AUTOGROW") {
                    errors.push(format!("缺必填 {ty}#{id}.{k}"));
                }
                continue;
            }
            if link_of(&x).is_some() {
                continue;
            }
            let num = x.as_f64().or_else(|| x.as_str().and_then(|t| t.trim().parse().ok()));
            let kind = s(&v[0]);
            let model = [".safetensors", ".pth", ".pt", ".ckpt", ".gguf", ".onnx", ".bin"].iter().any(|e| s(&x).ends_with(e));
            // 一个模型都没扫到时列表是空的，也算缺
            if let Some(o) = options(v).filter(|o| !o.is_empty() || model) {
                // 示例素材不在也没关系，会被学员素材替换
                if loader(&ty).is_none() && !o.iter().any(|z| *z == x || key(z) == key(&x) || (z.is_number() && z.as_f64() == num)) {
                    errors.push(if model { format!("缺模型 {}", s(&x)) } else { format!("选项不符 {ty}#{id}.{k}={}", key(&x)) });
                }
            } else if matches!(kind, "INT" | "FLOAT") {
                match num {
                    None => errors.push(format!("类型不符 {ty}#{id}.{k}")),
                    Some(f) if v[1]["min"].as_f64().is_some_and(|m| f < m) || v[1]["max"].as_f64().is_some_and(|m| f > m) => errors.push(format!("越界 {ty}#{id}.{k}")),
                    _ => {}
                }
            }
        }
    }
    Converted { api: all, errors }
}

pub struct Flow {
    director: Option<director::Director>,
    pub public: Value,
    api: Map<String, Value>,
    prompt: Option<(String, String)>,
    inputs: Vec<(String, String)>, // (口, 节点输入名)
    pub outputs: Vec<String>,
    labels: Vec<String>, // 和 outputs 一一对应；只有一个输出时为空
    knobs: Vec<Knob>,
    trim: bool, // 实例里有截取音频的节点
    pub pro: Vec<String>, // 进阶介绍素材的文件名，和 public.pro.items 一一对应
    optional: HashSet<String>, // 可以不接的口
    slots: Vec<String>,        // 接到参考节点的口
}
/// 画布上的一个参数，对应工作流里的某个节点输入
struct Knob {
    key: String,
    node: String,
    input: String,
    kind: Kind,
}
enum Kind {
    Pick(Vec<String>),
    Number { min: f64, max: f64, int: bool },
    Background, // 背景描述；没填用主提示词
    Boxes,
    Size { w: Value, h: Value, step: f64, lo: f64, hi: f64 }, // 宽高的来源：连线，或节点上直接写的数；lo、hi 是实例上节点允许的范围
    Place { side: f64 },
}
const ALL: &str = "全部";

/// 宽高来源的当前数值；step 是它自带的取整倍数
fn dimension(api: &Map<String, Value>, v: &Value) -> Option<(f64, Option<f64>)> {
    let Some((id, slot)) = link_of(v) else { return v.as_f64().map(|x| (x, None)) };
    let n = api.get(id)?;
    let i = n["inputs"].as_object()?;
    if s(&n["class_type"]) == "ResolutionSelector" {
        let (a, b) = s(&i["aspect_ratio"]).split(' ').next()?.split_once(':')?;
        let (a, b): (f64, f64) = (a.parse().ok()?, b.parse().ok()?);
        let m = i.get("multiple").and_then(Value::as_f64).filter(|m| *m >= 1.0).unwrap_or(8.0);
        let z = (i.get("megapixels")?.as_f64()? * 1048576.0 / (a * b)).sqrt();
        return Some((((if slot == 0 { a } else { b }) * z / m).round() * m, Some(m)));
    }
    // 单独放一个数的节点
    let l: Vec<&Value> = i.iter().filter(|(k, _)| matches!(k.as_str(), "value" | "Number" | "int" | "number")).map(|x| x.1).collect();
    let [x] = l.as_slice() else { return None };
    Some((x.as_f64().or_else(|| s(x).trim().parse().ok())?, None))
}
/// 宽高最后接到的节点在这台实例上允许的范围和倍数（比如 EmptyFlux2LatentImage 要 16 的倍数）。
/// src 是宽或高的来源：连线，或 at 节点上直接写的数
fn limits(api: &Map<String, Value>, oi: &Value, at: &str, src: &Value) -> (f64, f64, f64) {
    let (mut lo, mut hi, mut step) = (256.0_f64, 4096.0_f64, 1.0_f64);
    for (k, n) in api {
        for (name, v) in n["inputs"].as_object().into_iter().flatten() {
            let hit = if link_of(src).is_some() { v == src } else { k == at && (name == "width" || name == "height") };
            if !hit {
                continue;
            }
            let spec = &oi[s(&n["class_type"])]["input"];
            let o = &spec["required"].get(name).or_else(|| spec["optional"].get(name)).unwrap_or(&Value::Null)[1];
            if let Some(x) = o["min"].as_f64() {
                lo = lo.max(x);
            }
            if let Some(x) = o["max"].as_f64() {
                hi = hi.min(x);
            }
            if let Some(x) = o["step"].as_f64().filter(|x| *x >= 1.0) {
                step = step.max(x);
            }
        }
    }
    (lo, hi.max(lo), step)
}
/// 按倍数取整，再收进范围；收进去后仍是倍数
fn fit(x: f64, step: f64, lo: f64, hi: f64) -> i64 {
    // 范围的两头也取成倍数：上限往下、下限往上
    let (top, bottom) = ((hi / step).floor() * step, (lo / step).ceil() * step);
    ((x / step).round() * step).min(top).max(bottom) as i64
}
/// 文生图的画幅。认不出宽高来源就不给
fn size_control(api: &Map<String, Value>, oi: &Value, id: &str, knobs: &mut Vec<Knob>, opts: &mut Vec<Value>) -> bool {
    let n = &api[id];
    let (w, h) = (n["inputs"]["width"].clone(), n["inputs"]["height"].clone());
    let (Some((a, m)), Some((b, _))) = (dimension(api, &w), dimension(api, &h)) else { return false };
    let class = s(&n["class_type"]);
    let flux = api.values().any(|n| s(&n["class_type"]).contains("Flux2"));
    let (lo, hi, need) = limits(api, oi, id, &w);
    let step = m.unwrap_or(if flux || class.contains("Ideogram") { 16.0 } else { 8.0 }).max(8.0).max(need);
    let r = |x: f64| fit(x, step, lo, hi);
    // 后面还有放大的，成图比这里选的大
    let up = api.values().any(|n| ["SeedVR2VideoUpscaler", "UltimateSDUpscale"].contains(&s(&n["class_type"])));
    opts.push(json!({"key": "size", "label": "尺寸", "kind": "size", "step": step, "min": lo, "max": hi, "values": [format!("{}x{}", r(a), r(b))], "note": if up { json!("出图后还会自动放大，成图比这个尺寸大") } else { Value::Null }}));
    knobs.push(Knob { key: "size".into(), node: id.into(), input: "width".into(), kind: Kind::Size { w, h, step, lo, hi } });
    true
}
/// 需要专门控件的节点。认不全就返回 false，仍算“适配中”
fn controls(api: &mut Map<String, Value>, oi: &Value, knobs: &mut Vec<Knob>, opts: &mut Vec<Value>) -> bool {
    let ids: Vec<String> = api.keys().cloned().collect();
    for id in ids {
        let n = api[&id].clone();
        let class = s(&n["class_type"]);
        let spec = |k: &str| specs(&oi[class]).into_iter().find(|x| x.0 == k).map(|x| x.1.clone()).unwrap_or(Value::Null);
        if class.starts_with("QwenMultiangle") {
            for (k, label) in [("horizontal_angle", "水平角度"), ("vertical_angle", "俯仰"), ("zoom", "远近")] {
                let v = spec(k);
                let (Some(min), Some(max), Some(d)) = (v[1]["min"].as_f64(), v[1]["max"].as_f64(), n["inputs"][k].as_f64()) else { return false };
                let int = s(&v[0]) == "INT";
                opts.push(json!({"key": k, "label": label, "kind": "number", "min": min, "max": max, "step": v[1]["step"].as_f64().unwrap_or(1.0), "values": [d.to_string()]}));
                knobs.push(Knob { key: k.into(), node: id.clone(), input: k.into(), kind: Kind::Number { min, max, int } });
            }
        } else if class.starts_with("PoseAtlas") {
            let list = |k: &str| -> Vec<String> { options(&spec(k)).into_iter().flatten().map(|x| s(x).to_string()).collect() };
            // 只放通用的单人姿势，图库里其余的成人向分类不给
            let pose: Vec<String> = list("pose").into_iter().filter(|p| p.starts_with("[标准全身]")).collect();
            let render = list("render");
            let Some(first) = pose.iter().find(|p| **p == s(&n["inputs"]["pose"])).or(pose.first()).cloned() else { return false };
            if render.is_empty() {
                return false;
            }
            opts.push(json!({"key": "pose", "label": "姿势", "kind": "search", "values": [first]}));
            opts.push(json!({"key": "render", "label": "参考方式", "values": render}));
            knobs.push(Knob { key: "pose".into(), node: id.clone(), input: "pose".into(), kind: Kind::Pick(pose) });
            knobs.push(Knob { key: "render".into(), node: id.clone(), input: "render".into(), kind: Kind::Pick(render) });
        } else if class.starts_with("Ideogram4PromptBuilder") {
            let up = |k: &str| link_of(&n["inputs"][k]).map(|l| l.0.to_string());
            let value = |id: &str| {
                let i = api[id]["inputs"].as_object()?;
                i.iter().find(|(k, v)| link_of(v).is_none() && (TEXT_KEYS.contains(&k.as_str()) || *k == "Number")).map(|x| x.0.clone())
            };
            let Some(b) = up("background") else { return false };
            let Some(bk) = value(&b) else { return false };
            if !size_control(api, oi, &id, knobs, opts) {
                return false;
            }
            opts.push(json!({"key": "background", "label": "背景（可不填）", "kind": "text", "values": [""]}));
            opts.push(json!({"key": "layout", "label": "排版", "kind": "layout", "values": ["[]"]}));
            knobs.push(Knob { key: "background".into(), node: b, input: bk, kind: Kind::Background });
            knobs.push(Knob { key: "layout".into(), node: id.clone(), input: "elements_data".into(), kind: Kind::Boxes });
        } else if class == "ImagePadForOutpaint" {
            for (k, label) in [("left", "左"), ("top", "上"), ("right", "右"), ("bottom", "下"), ("feathering", "羽化")] {
                let v = &n["inputs"][k];
                let Some(d) = v.as_f64() else { continue };
                opts.push(json!({"key": k, "label": label, "kind": "pad", "min": 0, "max": if k == "feathering" { 512 } else { 2048 }, "step": if k == "feathering" { 1 } else { 8 }, "values": [d.to_string()]}));
                knobs.push(Knob { key: k.into(), node: id.clone(), input: k.into(), kind: Kind::Number { min: 0.0, max: if k == "feathering" { 512.0 } else { 2048.0 }, int: true } });
            }
            // 外补前图片会先缩到多大，用来算成图尺寸
            let src = link_of(&n["inputs"]["image"]).and_then(|l| api.get(l.0));
            let side = src.filter(|x| s(&x["inputs"]["scale_to_side"]) == "longest").and_then(|x| dimension(api, &x["inputs"]["scale_to_length"]));
            let load: Vec<String> = upstream(api, std::slice::from_ref(&id)).into_iter().filter(|k| s(&api[k]["class_type"]) == "LoadImage").collect();
            if let (Some(o), [l]) = (opts.iter_mut().rfind(|o| o["key"] == "left"), load.as_slice()) {
                o["bg"] = json!(format!("in_{l}"));
                o["side"] = json!(side.map(|x| x.0));
            }
        } else if class == "FastCanvas" {
            // 这个节点要等网页里的拖拽结果，换成等价的系统节点：背景 + 抠好的主体按位置合成
            let Some(tool) = link_of(&n["inputs"]["fc_data"]).and_then(|l| api.get(l.0)).filter(|t| s(&t["class_type"]) == "FastCanvasTool").cloned() else { return false };
            let bg = tool["inputs"]["bg_img"].clone();
            let (Some((bgn, _)), Some((cut, _))) = (link_of(&bg), link_of(&tool["inputs"]["img_1"])) else { return false };
            let (Some(c), Some(b0)) = (api.get(cut).cloned(), api.get(bgn).cloned()) else { return false };
            let mask = arr(&oi[s(&c["class_type"])]["output"]).iter().position(|x| *x == json!("MASK"));
            let plain = api.values().flat_map(|m| m["inputs"].as_object().unwrap().values()).all(|v| link_of(v).is_none_or(|l| l.0 != id || l.1 == 0));
            let (Some(mask), true, true) = (mask, link_of(&c["inputs"]["image"]).is_some(), plain) else { return false };
            if !["ImageScale", "MaskToImage", "ImageToMask", "ImageCompositeMasked"].into_iter().all(|c| oi[c].is_object()) {
                return false;
            }
            let load = |from: &str| -> Vec<String> { upstream(api, &[from.to_string()]).into_iter().filter(|k| s(&api[k]["class_type"]) == "LoadImage").collect() };
            let bl = load(bgn);
            let fl: Vec<String> = load(cut).into_iter().filter(|k| !bl.contains(k)).collect();
            let ([b], [f]) = (bl.as_slice(), fl.as_slice()) else { return false };
            let len = &b0["inputs"]["scale_to_length"];
            let side = len.as_f64().or_else(|| link_of(len).and_then(|l| api.get(l.0)?["inputs"]["value"].as_f64())).unwrap_or(1920.0);
            opts.push(json!({"key": "place", "label": "主体位置", "kind": "place", "values": [""], "bg": format!("in_{b}"), "fg": format!("in_{f}")}));
            let scale = |img: Value| json!({"class_type": "ImageScale", "inputs": {"upscale_method": "lanczos", "width": 512, "height": 512, "crop": "disabled", "image": img}});
            api.insert("canvas_fg".into(), scale(c["inputs"]["image"].clone()));
            api.insert("canvas_m1".into(), json!({"class_type": "MaskToImage", "inputs": {"mask": [cut, mask]}}));
            api.insert("canvas_m2".into(), scale(json!(["canvas_m1", 0])));
            api.insert("canvas_m3".into(), json!({"class_type": "ImageToMask", "inputs": {"image": ["canvas_m2", 0], "channel": "red"}}));
            api.insert(id.clone(), json!({"class_type": "ImageCompositeMasked", "inputs": {"destination": bg, "source": ["canvas_fg", 0], "x": 0, "y": 0, "resize_source": false, "mask": ["canvas_m3", 0]}}));
            knobs.push(Knob { key: "place".into(), node: id.clone(), input: "x".into(), kind: Kind::Place { side } });
        }
    }
    // 生成几秒：标着“时长”的数值，并且真的影响视频长度
    let timed: Vec<String> = api.values().filter(|n| s(&n["class_type"]).contains("ToVideo")).filter_map(|n| link_of(&n["inputs"]["length"]).or(link_of(&n["inputs"]["num_frames"])).map(|l| l.0.to_string())).collect();
    let found = upstream(api, &timed).into_iter().find_map(|id| {
        let t = s(&api.get(&id)?["_meta"]["title"]);
        let (k, v) = ["Number", "value", "int", "number"].into_iter().find_map(|k| Some((k, api[&id]["inputs"].get(k)?)))?;
        let d = v.as_f64().or_else(|| s(v).trim().parse().ok()).filter(|d| (1.0..=60.0).contains(d))?;
        (t.contains("时长") || t.contains('秒')).then(|| (id.clone(), k, d))
    });
    if let Some((id, k, d)) = found {
        let h3 = api.values().any(|n| s(&n["class_type"]) == REF_NODE);
        let max = if h3 { 15.0_f64.max(d) } else { (d * 2.0).clamp(10.0, 60.0).max(d) };
        opts.push(json!({"key": "seconds", "label": "生成秒数", "kind": "number", "min": 1, "max": max, "step": 1, "values": [d.to_string()], "note": "越长越慢、越占显存，超过 5 秒动作可能重复"}));
        knobs.push(Knob { key: "seconds".into(), node: id, input: k.into(), kind: Kind::Number { min: 1.0, max, int: true } });
    }
    // 标着宽度、高度的两个数：做成尺寸
    let titled = |w: &str| -> Option<(String, &'static str, f64)> {
        api.iter().find_map(|(id, n)| {
            let t = s(&n["_meta"]["title"]);
            if !t.contains(w) || !api.values().any(|m| m["inputs"].as_object().unwrap().values().any(|v| link_of(v).is_some_and(|l| l.0 == id))) {
                return None;
            }
            let (k, v) = ["Number", "value", "int"].into_iter().find_map(|k| Some((k, n["inputs"].get(k)?)))?;
            Some((id.clone(), k, v.as_f64().or_else(|| s(v).trim().parse().ok())?))
        })
    };
    if let (Some((wi, _, wv)), Some((hi, _, hv)), false) = (titled("宽度"), titled("高度"), knobs.iter().any(|k| k.key == "size")) {
        let (lo, top, need) = limits(api, oi, &wi, &json!([wi, 0]));
        let (step, top) = (32.0_f64.max(need), top.min(2048.0).max(lo));
        let r = |x: f64| ((x / step).floor() * step) as i64; // 工作流自己按 32 向下取整
        opts.push(json!({"key": "size", "label": "尺寸", "kind": "size", "step": step, "min": lo, "max": top, "values": [format!("{}x{}", r(wv), r(hv))], "note": "尺寸越大越慢、越占显存"}));
        knobs.push(Knob { key: "size".into(), node: wi.clone(), input: "width".into(), kind: Kind::Size { w: json!([wi, 0]), h: json!([hi, 0]), step, lo, hi: top } });
    }
    for (word, key, min, max, note) in [("最大边长", "edge", 256.0_f64, 2048.0_f64, "长边的像素，另一边按素材比例缩放；越大越慢、越占显存"), ("放大倍率", "scale", 1.0, 4.0, "二采时放大的倍数")] {
        if let Some((id, k, d)) = titled(word) {
            opts.push(json!({"key": key, "label": word, "kind": "number", "min": min, "max": max.max(d), "step": if key == "edge" { 32 } else { 1 }, "values": [d.to_string()], "note": note}));
            knobs.push(Knob { key: key.into(), node: id, input: k.into(), kind: Kind::Number { min, max: max.max(d), int: true } });
        }
    }
    // 节点自带中文名的“调节”参数（比如语速、情绪、时长）
    for (id, n) in api.iter().filter(|(_, n)| s(&n["class_type"]).ends_with("Controls")) {
        for (k, v, _) in specs(&oi[s(&n["class_type"])]) {
            let (Some(label), Some(now)) = (v[1]["display_name"].as_str(), n["inputs"].get(&k).filter(|x| !x.is_array())) else { continue };
            let key = format!("{id}.{k}");
            if let Some(l) = options(v) {
                let l: Vec<String> = l.iter().filter_map(|x| x.as_str().map(String::from)).filter(|x| x != "自定义").collect();
                let first = s(now).to_string();
                let values: Vec<String> = std::iter::once(first.clone()).chain(l.iter().filter(|x| **x != first).cloned()).collect();
                opts.push(json!({"key": key, "label": label, "values": values}));
                knobs.push(Knob { key, node: id.clone(), input: k.clone(), kind: Kind::Pick(l) });
            } else if let (Some(min), Some(max), Some(d)) = (v[1]["min"].as_f64(), v[1]["max"].as_f64(), now.as_f64()) {
                let int = s(&v[0]) == "INT";
                opts.push(json!({"key": key, "label": label, "kind": "number", "min": min, "max": max, "step": v[1]["step"].as_f64().unwrap_or(1.0), "values": [d.to_string()], "note": v[1]["tooltip"]}));
                knobs.push(Knob { key, node: id.clone(), input: k.clone(), kind: Kind::Number { min, max, int } });
            }
        }
    }
    // 没有任何素材口的就是文生图
    let blank = !api.values().any(|n| loader(s(&n["class_type"])).is_some());
    let image = outputs_of(api).first().is_some_and(|o| media_of_save(s(&api[o]["class_type"])) == "image");
    if blank && image && !knobs.iter().any(|k| k.key == "size") {
        let mut l: Vec<&String> = api.iter().filter(|(_, n)| !n["inputs"]["width"].is_null() && !n["inputs"]["height"].is_null()).map(|x| x.0).collect();
        l.sort_by_key(|k| !s(&api[*k]["class_type"]).starts_with("Empty"));
        let l: Vec<String> = l.into_iter().cloned().collect();
        let _ = l.iter().any(|k| size_control(api, oi, k, knobs, opts));
    }
    // 图生图用一张空白图定成图尺寸（例如“尺寸设置”接 GetImageSize）
    if image && !knobs.iter().any(|k| k.key == "size") {
        let user = |id: &str| api.values().filter(|n| n["inputs"].as_object().into_iter().flatten().any(|(_, v)| link_of(v).is_some_and(|l| l.0 == id))).map(|n| s(&n["class_type"]).to_string()).collect::<Vec<_>>();
        let mut l: Vec<String> = api.iter().filter(|(k, n)| s(&n["class_type"]) == "EmptyImage" && n["inputs"]["width"].is_number() && n["inputs"]["height"].is_number() && { let u = user(k); !u.is_empty() && u.iter().all(|c| c == "GetImageSize") }).map(|x| x.0.clone()).collect();
        l.sort();
        let _ = l.iter().any(|k| size_control(api, oi, k, knobs, opts));
    }
    true
}
/// 输出的名字：标题里有说明就用标题，没有就用保存路径最后一段
fn output_label(n: &Value) -> String {
    let t = s(&n["_meta"]["title"]);
    if t != s(&n["class_type"]) && !t.is_empty() {
        let x = t.replace("保存音频", "").replace("保存图片", "").replace("保存视频", "");
        let x = x.trim().trim_matches(|c| matches!(c, '(' | ')' | '（' | '）')).trim();
        if !x.is_empty() {
            return x.into();
        }
    }
    let p = s(&n["inputs"]["filename_prefix"]);
    match p.rsplit('/').next().unwrap_or(p).split('丨').next().unwrap_or("") {
        "General" => "通用".into(),
        "Portrait" => "人像".into(),
        "Matting" => "发丝".into(),
        x => x.to_string(),
    }
}
const TEXT_KEYS: [&str; 5] = ["text", "prompt", "string", "value", "Text"];

/// 从采样器的正面条件往上找可填的提示词
fn find_prompt(api: &Map<String, Value>) -> Option<(String, String)> {
    let mut q: VecDeque<String> = api.values().filter(|n| s(&n["class_type"]) == REF_NODE).filter_map(|n| link_of(&n["inputs"]["prompt"]).map(|l| l.0.to_string())).collect();
    let from_ref = !q.is_empty();
    for n in api.values().filter(|_| !from_ref) {
        let i = &n["inputs"];
        for k in ["positive", "conditioning", "conditioning_1"] {
            if k == "conditioning" && !s(&n["class_type"]).contains("Guider") {
                continue;
            }
            if let Some((id, _)) = link_of(&i[k]) {
                q.push_back(id.into());
            }
        }
    }
    if q.is_empty() {
        // 配音类没有采样器：从保存节点往上找
        q.extend(outputs_of(api));
    }
    let (mut seen, mut found) = (HashSet::new(), vec![]);
    while let Some(id) = q.pop_front() {
        let Some(n) = api.get(&id).filter(|_| seen.insert(id.clone())) else { continue };
        let title = s(&n["_meta"]["title"]).to_lowercase();
        let class = s(&n["class_type"]);
        for (k, v) in n["inputs"].as_object().unwrap() {
            let low = k.to_lowercase();
            if ["negative", "system", "instruction"].iter().any(|b| low.contains(b)) {
                continue;
            }
            if let Some((up, _)) = link_of(v) {
                q.push_back(up.into());
            } else if v.is_string() && (TEXT_KEYS.contains(&k.as_str()) || low.contains("prompt") || low == "multiline_text") && !matches!(class, "CLIPLoader" | "UNETLoader" | "VAELoader" | "StringReplace" | "easy promptLine" | "easy promptList") && !class.contains("Math") && !["负", "negative", "system", "说明", "模板"].iter().any(|b| title.contains(b)) {
                found.push((title.contains("提示词") || title.contains("台词") || class.contains("Prompt Text"), id.clone(), k.clone()));
            }
        }
    }
    let i = found.iter().position(|f| f.0).unwrap_or(0);
    (!found.is_empty()).then(|| {
        let f = found.swap_remove(i);
        (f.1, f.2)
    })
}
pub fn flow_id(name: &str) -> String {
    if name.starts_with("多参考生视频") {
        return MULTI_REF_ID.into();
    }
    Sha1::digest(name).iter().take(6).map(|b| format!("{b:02x}")).collect()
}

/// 没有执行节点、只放了效果和联系方式的工作流：进阶介绍页
fn pro_page(name: &str, category: &str, j: &Value) -> Option<Flow> {
    let num = |v: &Value| v.as_f64().unwrap_or(0.0);
    let pos = |n: &Value| n["pos"].get(0).map_or(0.0, num);
    let notes: Vec<(&Value, &str)> = arr(&j["nodes"]).iter().filter_map(|n| Some((n, n["widgets_values"]["text"].as_str().or(n["properties"]["text"].as_str())?))).collect();
    // 注释节点把内容存在 properties 或 widgets_values 里，两种都认
    let size = |n: &Value| num(&n["widgets_values"]["fontSize"]).max(num(&n["properties"]["fontSize"]));
    let heading = notes.iter().max_by(|a, b| size(a.0).total_cmp(&size(b.0)));
    let mut items: Vec<(u8, Value, String)> = vec![];
    for n in arr(&j["nodes"]).iter().filter(|n| !off(n)) {
        let Some((ty, _)) = loader(s(&n["type"])) else { continue };
        let file = n["widgets_values"].get(0).and_then(Value::as_str).or(n["widgets_values"]["video"].as_str()).unwrap_or("");
        if file.is_empty() {
            continue;
        }
        let t = format!("{}{file}", s(&n["title"]));
        let has = |l: &[&str]| l.iter().any(|x| t.contains(x));
        let (rank, kind, default) = if has(&["联系", "微信", "二维码"]) {
            (1, "contact", "联系作者")
        } else if has(&["效果", "对比"]) {
            (0, "demo", "观看效果")
        } else if has(&["界面", "截图"]) {
            (2, "preview", "专业版界面")
        } else {
            continue;
        };
        // 步骤文字在素材正上方：横坐标相近、不是大标题
        let cap = notes.iter().filter(|x| heading.is_none_or(|h| !std::ptr::eq(h.0, x.0)) && (pos(x.0) - pos(n)).abs() < 80.0).map(|x| x.1).next().unwrap_or(default);
        items.push((rank, json!({"kind": kind, "type": ty, "caption": cap.chars().take(40).collect::<String>()}), file.to_string()));
    }
    if !items.iter().any(|i| i.0 == 1) || !items.iter().any(|i| i.0 == 0) {
        return None; // 至少要有效果和联系方式
    }
    items.sort_by_key(|i| i.0);
    let head: String = heading.map_or(name, |h| h.1).chars().take(60).collect();
    let public = json!({"id": flow_id(name), "name": name, "category": category, "inputs": [], "output": "video", "hasPrompt": false, "status": "pro", "pro": {"heading": head, "items": items.iter().map(|i| &i.1).collect::<Vec<_>>()}});
    Some(Flow { director: None, public, api: Map::new(), prompt: None, inputs: vec![], outputs: vec![], labels: vec![], knobs: vec![], trim: false, pro: items.into_iter().map(|i| i.2).collect(), optional: HashSet::new(), slots: vec![] })
}

pub fn analyse(name: &str, category: &str, j: &Value, oi: &Value) -> Option<Flow> {
    let mut c = convert(j, oi);
    // 关着的素材加载节点：打开后接到参考节点的，做成可选口；没接到的按原样不要
    let (opened_json, opened) = refs::open(j);
    let mut optional: HashSet<String> = HashSet::new();
    let j = match opened_json {
        Some(oj) if refs::has_node(&c.api) => {
            let mut c2 = convert(&oj, oi);
            let (keep, stray): (Vec<String>, Vec<String>) = opened.into_iter().filter(|id| c2.api.contains_key(id)).partition(|id| refs::slot(&c2.api, id).is_some());
            if keep.is_empty() {
                j.clone()
            } else {
                for n in c2.api.values_mut() {
                    if let Some(i) = n["inputs"].as_object_mut() {
                        i.retain(|_, v| link_of(v).is_none_or(|l| !stray.iter().any(|x| x == l.0)));
                    }
                }
                c2.api.retain(|k, _| !stray.contains(k));
                optional.extend(keep);
                c = c2;
                oj
            }
        }
        _ => j.clone(),
    };
    let j = &j;
    if !c.api.values().any(|n| is_save(s(&n["class_type"]))) {
        return pro_page(name, category, j);
    }
    // 多个输出时，默认给算力最省的那个
    let mut outputs = outputs_of(&c.api);
    outputs.sort_by_cached_key(|o| upstream(&c.api, std::slice::from_ref(o)).len());
    let mut labels: Vec<String> = vec![];
    if outputs.len() > 1 {
        for o in &outputs {
            let l = output_label(&c.api[o]);
            let l = if l.is_empty() || l == ALL { "结果".to_string() } else { l };
            let same = labels.iter().filter(|x| **x == l || x.starts_with(&format!("{l} "))).count();
            labels.push(if same > 0 { format!("{l} {}", same + 1) } else { l });
        }
    }
    let same_media = outputs.windows(2).all(|w| media_of_save(s(&c.api[&w[0]]["class_type"])) == media_of_save(s(&c.api[&w[1]]["class_type"])));
    let out = media_of_save(s(&c.api.get(outputs.first()?)?["class_type"]));
    // 素材口
    let mut raw: Vec<(String, &str, &str, String)> = vec![];
    let mut masks: HashMap<String, bool> = HashMap::new(); // 口 → 是否必须涂
    let flat = flatten(j);
    for n in arr(&flat.as_ref().unwrap_or(j)["nodes"]) {
        let id = key(&n["id"]);
        let Some(a) = c.api.get(&id) else { continue };
        let Some((ty, inp)) = loader(s(&a["class_type"])) else { continue };
        if ty == "image" {
            let users: Vec<&str> = c.api.values().filter(|m| m["inputs"].as_object().unwrap().values().any(|v| link_of(v) == Some((&id, 1)))).map(|m| s(&m["class_type"])).collect();
            if !users.is_empty() {
                masks.insert(id.clone(), !users.contains(&"easy isMaskEmpty"));
            }
        }
        let t = s(&n["title"]);
        let label = if t.is_empty() || t.starts_with("Load") || t.starts_with("加载") { String::new() } else { t.into() };
        raw.push((id, ty, inp, label));
    }
    let mut count: HashMap<&str, u32> = HashMap::new();
    let total = |t: &str| raw.iter().filter(|r| r.1 == t).count();
    let slots: HashMap<String, (&'static str, usize)> = raw.iter().filter_map(|r| Some((r.0.clone(), refs::slot(&c.api, &r.0)?))).collect();
    // 按参考一个个加的工作流：用了 H3 参考节点，所有素材都只接到它的参考口上，
    // 而且至少有一类参考留了两个以上的口（比如图1到图9）。只有一张人物图加一段源视频、
    // 一首歌这种，是换人、换装、唱歌这类有固定用途的，照旧按素材口；导演台也不算。
    // 课程的“多参考生视频”照旧认名字
    let several = slots.values().any(|(pre, _)| slots.values().filter(|x| x.0 == *pre).count() > 1);
    let refs_only = several && raw.iter().all(|r| slots.contains_key(&r.0)) && !c.api.values().any(|n| s(&n["class_type"]).contains("Director"));
    let multi = refs::has_node(&c.api) && (name.starts_with("多参考生视频") || refs_only);
    // 同一类参考接了两个以上（比如图1到图9），每个都可以不接
    for (id, (pre, _)) in &slots {
        if slots.values().filter(|x| x.0 == *pre).count() > 1 {
            optional.insert(id.clone());
        }
    }
    let mut inputs = vec![];
    let mut pub_in = vec![];
    if !multi {
        for (id, ty, inp, label) in &raw {
            let k = count.entry(ty).or_default();
            *k += 1;
            let base = match *ty {
                "image" => "图片",
                "audio" => "音频",
                _ => "视频",
            };
            let label = label.trim_start_matches(|c: char| ('\u{2460}'..='\u{2473}').contains(&c) || c.is_whitespace()).to_string(); // ① 这类序号
            let mut l = if !label.is_empty() { label.clone() } else if total(ty) > 1 { format!("{base}{k}") } else { base.into() };
            if let Some((pre, i)) = slots.get(id).filter(|_| !refs::is_label(&l)) {
                l = refs::label(pre, *i);
            }
            inputs.push((format!("in_{id}"), inp.to_string()));
            let mut p = json!({"key": format!("in_{id}"), "type": ty, "label": l});
            if optional.contains(id) {
                p["optional"] = json!(true);
            }
            if let Some(m) = masks.get(id) {
                p["mask"] = json!(if *m { "required" } else { "optional" });
            }
            pub_in.push(p);
        }
    }
    // 参考素材口按 图、视频、音频 和编号排好
    pub_in.sort_by_key(|p| slots.get(&s(&p["key"])[3..]).map_or((0, 0), |(pre, i)| (1 + ["ref_images.ref_image_", "ref_videos.ref_video_", "ref_audios.ref_audio_"].iter().position(|x| x == pre).unwrap_or(0), *i)));
    let has = |f: &dyn Fn(&str) -> bool| c.api.values().any(|n| f(s(&n["class_type"])));
    let odd = has(&|t| t.contains("Director"));
    let director = director::find(&mut c.api, oi).map(|(d, own)| {
        c.errors.retain(|e| !e.starts_with(&own)); // 已修回默认值
        d
    });
    let odd = odd && director.is_none(); // 没适配的导演节点
    let (mut knobs, mut opts) = (vec![], vec![]);
    let prompt = if director.is_some() { None } else if multi { c.api.iter().find(|(_, n)| s(&n["class_type"]) == REF_NODE).map(|(k, _)| (k.clone(), "prompt".to_string())) } else { find_prompt(&c.api) };
    let fine = director.is_some() || controls(&mut c.api, oi, &mut knobs, &mut opts);
    let status = if odd { "unsupported" } else if !fine || !same_media || !c.errors.is_empty() { "adapting" } else { "ready" };
    if !labels.is_empty() {
        opts.insert(0, json!({"key": "output", "label": "输出", "values": labels.iter().cloned().chain([ALL.to_string()]).collect::<Vec<_>>()}));
    }
    // 带排版的文生图示例内容很具体，不拿它当默认
    let sample = |t: &str| t.contains("subject_definitions") || t.contains("<Subject") || t.chars().count() > 300;
    let no_default = multi || knobs.iter().any(|k| matches!(k.kind, Kind::Boxes)) || (!slots.is_empty() && (refs::template(j).is_some() || prompt.as_ref().is_some_and(|(n, k)| sample(s(&c.api[n]["inputs"][k])))));
    let default = prompt.as_ref().filter(|_| !no_default).map(|(n, k)| s(&c.api[n]["inputs"][k]).to_string()).unwrap_or_default();
    let mut p = json!({"id": flow_id(name), "name": name, "category": category, "inputs": pub_in, "output": out, "hasPrompt": prompt.is_some(), "promptDefault": default, "status": status, "reason": c.errors.first()});
    // 工作流里的提示词只是示例剧情，空着就会照它生成：必须自己写
    if no_default && !multi && !slots.is_empty() && prompt.is_some() {
        p["promptRequired"] = json!(true);
    }
    if multi {
        let has = |k: &str| oi[k].is_object();
        let mut more = vec![];
        if has("VHS_LoadVideo") && has("ImageScaleToMaxDimension") {
            more.push(json!({"type": "video", "max": 3, "label": "参考视频"}));
        }
        if has("LoadAudio") {
            more.push(json!({"type": "audio", "max": 3, "label": "参考音频"}));
        }
        p["dynamic"] = json!({"type": "image", "max": 9, "start": 2, "label": "参考图", "more": more});
        // 工作流自己有时长、尺寸控件就用它的，没有才给固定档位
        let mut fixed = vec![];
        if !knobs.iter().any(|k| k.key == "seconds") {
            fixed.push(json!({"key": "seconds", "label": "时长", "values": ["5 秒", "8 秒", "10 秒", "15 秒"]}));
        }
        if !knobs.iter().any(|k| k.key == "size") && c.api.values().any(|n| s(&n["class_type"]) == "ResolutionSelector") {
            fixed.push(json!({"key": "aspect", "label": "比例", "values": ["16:9", "9:16", "1:1"]}));
        }
        opts.extend(fixed);
    }
    for i in p["inputs"].as_array_mut().into_iter().flatten() {
        let role = opts.iter().find_map(|o| if o["kind"] != json!("place") { None } else if o["bg"] == i["key"] { Some("背景图") } else if o["fg"] == i["key"] { Some("主体图") } else { None });
        let id = &s(&i["key"])[3..];
        let used = |n: &str| c.api.values().any(|m| m["inputs"].as_object().unwrap().iter().any(|(k, v)| (k == n || k.ends_with(&format!(".{n}"))) && link_of(v).is_some_and(|l| l.0 == id)));
        let voice = [("speaker_audio", "音色参考"), ("emotion_audio", "情绪参考"), ("source_audio", "要转换的声音"), ("ref_audio", "目标音色")].into_iter().find(|x| used(x.0)).map(|x| x.1);
        if let Some(l) = role.or(voice) {
            i["label"] = json!(l);
        }
    }
    // 光看名字分不清的，按工作流写明
    let guide: &[(&str, &[&str], &str)] = &[
        ("声音克隆-音频控制情绪", &[], "音色参考：要克隆谁的声音。情绪参考：想要的说话情绪，只学语气，不学它的音色和内容。台词写在下面。"),
        ("变声器", &[], "保留原声音的内容和节奏，换成目标音色。"),
        ("图片换脸", &["原图", "换上的脸"], ""),
        ("万物迁移", &["目标场景（涂出放哪）", "要放进去的物体"], ""),
        ("图片换装", &["人物", "服装"], ""),
    ];
    if let Some((_, names, help)) = guide.iter().find(|g| name.starts_with(g.0)) {
        let l = p["inputs"].as_array_mut().unwrap();
        if l.len() == names.len() {
            for (i, n) in l.iter_mut().zip(*names) {
                i["label"] = json!(n);
            }
        }
        if !help.is_empty() {
            p["help"] = json!(help);
        }
    }
    // 怎么写已经在提示词框里提示了，这里只放工作流给的模板
    if let Some(t) = refs::template(j).filter(|_| !slots.is_empty() && p["help"].is_null()) {
        p["help"] = json!(format!("提示词模板：{t}"));
    }
    // 不截取时工作流自己会剪一段，说清楚
    for i in p["inputs"].as_array().cloned().unwrap_or_default() {
        let id = &s(&i["key"])[3..];
        let cut = c.api.values().find(|n| s(&n["class_type"]) == "TrimAudioDuration" && link_of(&n["inputs"]["audio"]).is_some_and(|l| l.0 == id)).and_then(|n| n["inputs"]["duration"].as_f64());
        if let Some(d) = cut {
            let line = format!("{}不截取时只用前 {} 秒，要用别的段落就在音频素材上填起止秒。", s(&i["label"]), d);
            p["help"] = json!(format!("{}{line}", p["help"].as_str().unwrap_or("")));
        }
    }
    // 缺什么说清楚，不能都叫“适配中”
    let lack = |k: &str| -> Vec<&str> {
        let mut l: Vec<&str> = c.errors.iter().filter_map(|e| e.strip_prefix(k)).filter(|x| !x.is_empty()).collect();
        l.sort_unstable();
        l.dedup();
        l
    };
    let (models, nodes) = (lack("缺模型 "), lack("缺节点 "));
    if !models.is_empty() || !nodes.is_empty() {
        p["missing"] = json!({"models": models, "nodes": nodes});
    }
    if !opts.is_empty() {
        p["options"] = Value::Array(opts);
    }
    if let Some(d) = &director {
        inputs.clear(); // 工作流里的素材节点只作展示，素材都来自分镜
        d.describe(c.api[&d.id]["inputs"].as_object().unwrap(), &mut p);
    }
    let slots = slots.into_iter().map(|(id, _)| format!("in_{id}")).collect();
    Some(Flow { director, public: p, api: c.api, prompt, inputs, outputs, labels, knobs, trim: oi["TrimAudioDuration"].is_object(), pro: vec![], optional: optional.into_iter().map(|id| format!("in_{id}")).collect(), slots })
}

/// 学员的一次填写。素材已是实例里的文件名
pub struct Fill<'a> {
    pub prompt: &'a str,
    pub files: &'a HashMap<String, String>,
    pub refs: &'a [(String, String, String)], // (起的名字, 文件名, image/video/audio)
    pub options: &'a Value,
    pub shots: &'a [director::Shot],
    pub trims: &'a Value, // 口 → 音频起止秒，或视频的总帧数、起始帧、每秒帧数
    pub seed: u32,
}
impl Flow {
    pub fn id(&self) -> &str {
        s(&self.public["id"])
    }
    pub fn media(&self) -> &str {
        s(&self.public["output"])
    }
    /// 参数的全部可选值（图库这类很长的列表不放进目录，用到再取）
    pub fn values(&self, key: &str) -> Option<&[String]> {
        self.knobs.iter().find_map(|k| match &k.kind {
            Kind::Pick(l) if k.key == key => Some(l.as_slice()),
            _ => None,
        })
    }
    /// 这个口能不能涂抹；Some(true) 是必须涂
    pub fn needs_mask(&self, port: &str) -> Option<bool> {
        let p = arr(&self.public["inputs"]).iter().find(|p| s(&p["key"]) == port)?;
        p["mask"].as_str().map(|m| m == "required")
    }
    pub fn label(&self, node: &str) -> Option<&str> {
        let i = self.outputs.iter().position(|o| o == node)?;
        self.labels.get(i).map(String::as_str)
    }
    fn knob(&self, api: &mut Map<String, Value>, k: &Knob, o: &Value, prompt: &str) -> Res<()> {
        let bad = || err("BAD_REQUEST", "参数不对，重新选一下");
        let v = &o[&k.key];
        match &k.kind {
            Kind::Pick(l) => {
                let now = s(&api[&k.node]["inputs"][&k.input]).to_string();
                let x = if !v.is_null() { s(v) } else if l.contains(&now) { &now } else { l.first().ok_or_else(bad)? };
                if !l.iter().any(|y| y == x) {
                    return Err(bad());
                }
                api[&k.node]["inputs"][&k.input] = json!(x);
            }
            Kind::Number { min, max, int } => {
                if !v.is_null() {
                    let x = v.as_f64().or_else(|| s(v).parse().ok()).filter(|x: &f64| x.is_finite()).ok_or_else(bad)?.clamp(*min, *max);
                    let text = api[&k.node]["inputs"][&k.input].is_string(); // 有的节点把数存成文字
                    api[&k.node]["inputs"][&k.input] = if text { json!(x.round().to_string()) } else if *int { json!(x.round() as i64) } else { json!(x) };
                }
            }
            Kind::Background => {
                let t = s(v).trim();
                api[&k.node]["inputs"][&k.input] = json!(if t.is_empty() { prompt } else { t });
            }
            Kind::Size { w, h, step, lo, hi } => {
                // 没选过或旧格式就用工作流自己的
                let Some((a, b)) = s(v).split_once('x').and_then(|(a, b)| Some((a.parse::<f64>().ok()?, b.parse::<f64>().ok()?))) else { return Ok(()) };
                let r = |x: f64| json!(fit(x, *step, *lo, *hi));
                for (src, name, x) in [(w, "width", r(a)), (h, "height", r(b))] {
                    if link_of(src).is_none() {
                        api[&k.node]["inputs"][name] = x;
                        continue;
                    }
                    for n in api.values_mut() {
                        for (key, i) in n["inputs"].as_object_mut().into_iter().flatten() {
                            if i == src && (w != h || key.contains(name)) {
                                *i = x.clone();
                            }
                        }
                    }
                }
            }
            Kind::Boxes => {
                let l: Value = if s(v).is_empty() { json!([]) } else { serde_json::from_str(s(v)).map_err(|_| bad())? };
                let mut out = vec![];
                for b in l.as_array().ok_or_else(bad)?.iter().take(20) {
                    let f = |k: &str| b[k].as_f64().unwrap_or(0.0).clamp(0.0, 1.0);
                    let (x, y) = (f("x"), f("y"));
                    let (w, h) = (f("w").min(1.0 - x), f("h").min(1.0 - y));
                    let cut = |k: &str| s(&b[k]).trim().chars().take(400).collect::<String>();
                    let word = b["type"] == json!("text");
                    let (text, desc) = (if word { cut("text") } else { String::new() }, cut("desc"));
                    if w < 0.01 || h < 0.01 || (if word { &text } else { &desc }).is_empty() {
                        return Err(err("BAD_REQUEST", "排版里有空的框，填上内容或删掉它"));
                    }
                    out.push(json!({"x": x, "y": y, "w": w, "h": h, "type": if word { "text" } else { "obj" }, "text": text, "desc": desc, "palette": []}));
                }
                api[&k.node]["inputs"][&k.input] = json!(Value::Array(out).to_string());
            }
            Kind::Place { side } => {
                // 背景宽高和主体框（占背景的比例），由画布按实际图片算好
                let p: Value = serde_json::from_str(s(v)).map_err(|_| bad())?;
                let f = |k: &str| p[k].as_f64().filter(|x| x.is_finite()).ok_or_else(bad);
                let (bw, bh) = (f("bw")?, f("bh")?);
                if bw < 1.0 || bh < 1.0 {
                    return Err(bad());
                }
                let z = side / bw.max(bh);
                let (bw, bh) = (bw * z, bh * z);
                let px = |r: f64, m: f64| ((r * m).round() as i64).clamp(8, 8192);
                let at = |r: f64, m: f64| ((r * m).round() as i64).clamp(0, (m as i64 - 8).max(0));
                let (w, h) = (px(f("w")?, bw), px(f("h")?, bh));
                api[&k.node]["inputs"]["x"] = json!(at(f("x")?, bw));
                api[&k.node]["inputs"]["y"] = json!(at(f("y")?, bh));
                for n in ["canvas_fg", "canvas_m2"] {
                    api[n]["inputs"]["width"] = json!(w);
                    api[n]["inputs"]["height"] = json!(h);
                }
            }
        }
        Ok(())
    }
    /// 只用素材的一段。没填的项按工作流自己的设置
    fn trim(&self, api: &mut Map<String, Value>, id: &str, t: &Value) -> Res<()> {
        let Some(o) = t.as_object().filter(|o| !o.is_empty()) else { return Ok(()) };
        let get = |k: &str, max: f64| -> Res<Option<f64>> {
            let Some(v) = o.get(k).filter(|v| !v.is_null()) else { return Ok(None) };
            v.as_f64().filter(|x| x.is_finite() && (0.0..=max).contains(x)).map(Some).ok_or_else(|| err("BAD_REQUEST", "素材的截取设置不对，重新填一下"))
        };
        match s(&api[id]["class_type"]) {
            "VHS_LoadVideo" => {
                for (k, name, max) in [("cap", "frame_load_cap", 1e6), ("skip", "skip_first_frames", 1e6), ("rate", "force_rate", 60.0)] {
                    if let Some(x) = get(k, max)? {
                        api[id]["inputs"][name] = if k == "rate" { json!(x) } else { json!(x.round() as i64) };
                    }
                }
            }
            "LoadAudio" => {
                let (a, b) = (get("start", 86400.0)?.unwrap_or(0.0), get("end", 86400.0)?);
                if b.is_some_and(|b| b <= a) {
                    return Err(err("BAD_REQUEST", "音频的结束秒要大于起始秒"));
                }
                if !self.trim {
                    return Err(err("BAD_REQUEST", "这台实例不支持截取音频，清空起止秒再试"));
                }
                // 工作流本来就接了截取节点：直接改它，免得剪两次
                let own: Vec<String> = api.iter().filter(|(_, n)| s(&n["class_type"]) == "TrimAudioDuration" && link_of(&n["inputs"]["audio"]) == Some((id, 0))).map(|x| x.0.clone()).collect();
                let users = api.values().flat_map(|n| n["inputs"].as_object().into_iter().flatten()).filter(|(_, v)| link_of(v) == Some((id, 0))).count();
                if !own.is_empty() && own.len() == users {
                    for k in own {
                        api[&k]["inputs"]["start_index"] = json!(a);
                        if let Some(b) = b {
                            api[&k]["inputs"]["duration"] = json!(b - a);
                        }
                    }
                    return Ok(());
                }
                // 在加载节点后面插一个截取，原来接它的都改接截取后的
                let new = format!("canvas_trim_{id}");
                for n in api.values_mut() {
                    for v in n["inputs"].as_object_mut().into_iter().flatten().map(|x| x.1) {
                        if link_of(v) == Some((id, 0)) {
                            *v = json!([new, 0]);
                        }
                    }
                }
                api.insert(new, json!({"class_type": "TrimAudioDuration", "inputs": {"audio": [id, 0], "start_index": a, "duration": b.unwrap_or(86400.0) - a}}));
            }
            _ => return Err(err("BAD_REQUEST", "这条工作流不支持截取素材，清空截取设置再试")),
        }
        Ok(())
    }
    pub fn fill(&self, f: &Fill) -> Res<Map<String, Value>> {
        let mut api = self.api.clone();
        let mut skip = vec![];
        for (port, inp) in &self.inputs {
            let Some(name) = f.files.get(port) else {
                if self.optional.contains(port) {
                    skip.push(port[3..].to_string());
                    continue;
                }
                return Err(err("BAD_REQUEST", "还有素材没连"));
            };
            api[&port[3..]]["inputs"][inp] = json!(name);
            self.trim(&mut api, &port[3..], &f.trims[port])?;
        }
        if !self.optional.is_empty() && skip.len() == self.optional.len() && self.inputs.iter().all(|i| self.optional.contains(&i.0)) {
            return Err(err("BAD_REQUEST", "至少接一个素材"));
        }
        refs::prune(&mut api, &skip);
        // 按填写后的位置换标记：图1 没接时，图2 就是第 1 张
        let names: Vec<(String, &'static str, usize)> = self.slots.iter().filter_map(|port| {
            let l = arr(&self.public["inputs"]).iter().find(|i| i["key"] == json!(port))?["label"].as_str()?.to_string();
            let (pre, i) = refs::slot(&api, &port[3..])?;
            Some((l, pre, i))
        }).collect();
        let tagged = refs::tags(f.prompt.trim(), &names);
        let p = tagged.as_str();
        if let Some(d) = &self.director {
            d.apply(&mut api, f.shots, p, f.options, f.files, f.trims)?;
        }
        let multi = self.director.is_none() && self.public["dynamic"].is_object();
        if let Some((n, k)) = &self.prompt {
            if multi {
                let count = |t: &str| f.refs.iter().filter(|r| r.2 == t).count();
                let (ni, nv, na) = (count("image"), count("video"), count("audio"));
                if f.refs.is_empty() || ni > 9 || nv > 3 || na > 3 || p.is_empty() {
                    return Err(err("BAD_REQUEST", "需要至少一个参考（图最多 9 张，视频、音频各最多 3 个）和镜头描述"));
                }
                api[n]["inputs"][k] = json!(reference_prompt(p, f.refs));
                let i = api[n]["inputs"].as_object_mut().unwrap();
                i.retain(|k, _| !["ref_images.", "ref_videos.", "ref_video_audios.", "ref_audios."].iter().any(|x| k.starts_with(x)));
                let (mut xi, mut xv, mut xa) = (0, 0, 0);
                let mut add = vec![];
                for (x, r) in f.refs.iter().enumerate() {
                    let id = format!("canvas_ref_{x}");
                    match r.2.as_str() {
                        "video" => {
                            // 按 24 帧读，最多 15 秒；长边缩到 1280 免得太占显存
                            add.push((id.clone(), json!({"class_type": "VHS_LoadVideo", "inputs": {"video": r.1, "force_rate": 24, "custom_width": 0, "custom_height": 0, "frame_load_cap": 360, "skip_first_frames": 0, "select_every_nth": 1, "format": "AnimateDiff"}})));
                            add.push((format!("{id}_s"), json!({"class_type": "ImageScaleToMaxDimension", "inputs": {"image": [id, 0], "upscale_method": "area", "largest_size": 1280}})));
                            i.insert(format!("ref_videos.ref_video_{xv}"), json!([format!("{id}_s"), 0]));
                            i.insert(format!("ref_video_audios.ref_video_audio_{xv}"), json!([id, 2]));
                            xv += 1;
                        }
                        "audio" => {
                            add.push((id.clone(), json!({"class_type": "LoadAudio", "inputs": {"audio": r.1}})));
                            i.insert(format!("ref_audios.ref_audio_{xa}"), json!([id, 0]));
                            xa += 1;
                        }
                        _ => {
                            add.push((id.clone(), json!({"class_type": "LoadImage", "inputs": {"image": r.1}})));
                            i.insert(format!("ref_images.ref_image_{xi}"), json!([id, 0]));
                            xi += 1;
                        }
                    }
                }
                // 工作流自己有时长控件就交给它，否则按档位填帧数（只能是 17k+5）
                if !self.knobs.iter().any(|k| k.key == "seconds") {
                    let frames = match s(&f.options["seconds"]) {
                        "8 秒" => 192,
                        "10 秒" => 243,
                        "15 秒" => 362,
                        _ => 124,
                    };
                    i.insert("length".into(), json!(frames));
                }
                api.extend(add);
                let aspect = match s(&f.options["aspect"]) {
                    "9:16" => Some("9:16 (Portrait Widescreen)"),
                    "1:1" => Some("1:1 (Square)"),
                    "16:9" => Some("16:9 (Widescreen)"),
                    _ => None,
                };
                for n in api.values_mut().filter(|n| s(&n["class_type"]) == "ResolutionSelector") {
                    if let Some(a) = aspect {
                        n["inputs"]["aspect_ratio"] = json!(a);
                    }
                }
            } else if !p.is_empty() {
                api[n]["inputs"][k] = json!(p);
            }
        }
        if p.is_empty() && (self.public["promptRequired"] == json!(true) || self.knobs.iter().any(|k| matches!(k.kind, Kind::Boxes))) {
            return Err(err("BAD_REQUEST", "请填写提示词"));
        }
        for k in &self.knobs {
            self.knob(&mut api, k, f.options, p)?;
        }
        for n in api.values_mut() {
            let vhs = s(&n["class_type"]) == "VHS_VideoCombine";
            let Some(i) = n["inputs"].as_object_mut() else { continue };
            for k in ["seed", "noise_seed"] {
                if i.get(k).is_some_and(|v| v.is_u64() || v.is_i64()) {
                    i.insert(k.into(), json!(f.seed));
                }
            }
            if vhs {
                i.insert("save_metadata".into(), json!(false));
                i.insert("save_output".into(), json!(true));
            }
        }
        // 只留选中的输出，丢掉用不上的节点
        let want = s(&f.options["output"]);
        let pick: Vec<String> = if want == ALL || self.labels.is_empty() {
            self.outputs.clone()
        } else {
            vec![self.outputs[self.labels.iter().position(|l| l == want).unwrap_or(0)].clone()]
        };
        let keep = upstream(&api, &pick);
        api.retain(|k, _| keep.contains(k));
        Ok(api)
    }
}
/// H3 多参考的官方写法：先定义每张图是谁，再写镜头
fn reference_prompt(p: &str, refs: &[(String, String, String)]) -> String {
    // 每类各自编号：图是 <Subject k>/<Picture k>，视频 <Video k>，音频 <Audio k>
    let mut tagged: Vec<(String, String, &str, usize)> = vec![]; // (名字, 标记, 类别, 序号)
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for r in refs {
        let k = seen.entry(r.2.as_str()).or_default();
        *k += 1;
        let (tag, word) = match r.2.as_str() {
            "video" => (format!("<Video {k}>"), "video"),
            "audio" => (format!("<Audio {k}>"), "audio"),
            _ => (format!("<Subject {k}>"), "image"),
        };
        let name = if r.0.trim().is_empty() { format!("{word} reference {k}") } else { r.0.trim().to_string() };
        tagged.push((name, tag, word, *k));
    }
    let mut t = String::from("subject_definitions:\n");
    for (n, _, _, k) in tagged.iter().filter(|x| x.2 == "image") {
        t += &format!("<Subject {k}> is \"{n}\" in <Picture {k}>. Keep its appearance exactly as in <Picture {k}>.\n");
    }
    for (n, tag, _, _) in tagged.iter().filter(|x| x.2 == "video") {
        t += &format!("{tag} is \"{n}\". Follow its motion, camera movement and timing.\n");
    }
    for (n, tag, _, _) in tagged.iter().filter(|x| x.2 == "audio") {
        t += &format!("{tag} is \"{n}\". Use it as the sound reference.\n");
    }
    // 学员写的“图1、视频1、音频1”先换成标记
    let names: Vec<(String, &'static str, usize)> = tagged
        .iter()
        .map(|(_, _, w, k)| {
            let (l, pre) = match *w {
                "video" => (format!("视频{k}"), "ref_videos.ref_video_"),
                "audio" => (format!("音频{k}"), "ref_audios.ref_audio_"),
                _ => (format!("图{k}"), "ref_images.ref_image_"),
            };
            (l, pre, k - 1)
        })
        .collect();
    let mut d = refs::tags(p, &names);
    // 起的名字换成“名字 (标记)”；长名字先换，避免“小红”误伤“小红帽”
    let mut named: Vec<(usize, &str)> = tagged.iter().enumerate().map(|(i, r)| (i, r.0.as_str())).filter(|r| refs.get(r.0).is_some_and(|x| !x.0.trim().is_empty())).collect();
    named.sort_by_key(|r| std::cmp::Reverse(r.1.chars().count()));
    for (i, n) in &named {
        d = d.replace(n, &format!("\u{1}{i}\u{2}"));
    }
    for (i, n) in &named {
        d = d.replace(&format!("\u{1}{i}\u{2}"), &format!("{n} ({})", tagged[*i].1));
    }
    let subjects = tagged.iter().filter(|x| x.2 == "image").count();
    let sound = if tagged.iter().any(|x| x.2 == "audio") { "Follow the audio references." } else { "No audio reference is used in this generation." };
    t + "\nretention_analysis:\n" + &(1..=subjects).map(|i| format!("<Subject {i}>: fully_preserved.\n")).collect::<String>() + sound + "\n\ndetailed_description:\n[Shot 1] " + &d + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;
    fn oi() -> Value {
        json!({
            "LoadImage": {"input": {"required": {"image": [["a.png"], {"image_upload": true}]}}},
            "CLIPTextEncode": {"input": {"required": {"text": ["STRING", {}], "clip": ["CLIP"]}}},
            "CLIPLoader": {"input": {"required": {"clip_name": [["c.safetensors"]]}}},
            "KSampler": {"input": {"required": {"positive": ["CONDITIONING"], "image": ["IMAGE"], "seed": ["INT", {"min": 0, "control_after_generate": true}], "steps": ["INT", {"min": 1, "max": 100}]}}, "input_order": {"required": ["positive", "image", "seed", "steps"]}},
            "SaveImage": {"input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING", {}]}}}
        })
    }
    fn ui() -> Value {
        json!({"nodes": [
            {"id": 1, "type": "LoadImage", "widgets_values": ["old.png", "image"]},
            {"id": 2, "type": "SetNode", "widgets_values": ["原图"], "inputs": [{"name": "x", "link": 1}]},
            {"id": 3, "type": "GetNode", "widgets_values": ["原图"]},
            {"id": 4, "type": "CLIPLoader", "widgets_values": ["c.safetensors"]},
            {"id": 5, "type": "CLIPTextEncode", "title": "提示词", "widgets_values": ["默认"], "inputs": [{"name": "clip", "link": 3}]},
            {"id": 6, "type": "KSampler", "widgets_values": [7, "fixed", 8], "inputs": [{"name": "positive", "link": 4}, {"name": "image", "link": 2}]},
            {"id": 7, "type": "SaveImage", "widgets_values": ["p"], "inputs": [{"name": "images", "link": 5}]},
            {"id": 8, "type": "LoadImage", "widgets_values": ["wx.png", "image"]},
            {"id": 9, "type": "孤海注释"}
        ], "links": [[1,1,0,2,0,"IMAGE"],[2,3,0,6,1,"IMAGE"],[3,4,0,5,0,"CLIP"],[4,5,0,6,0,"CONDITIONING"],[5,6,0,7,0,"IMAGE"]]})
    }
    #[test]
    fn converts_set_get_and_skips_unused() {
        let f = analyse("甲丨x", "图片编辑", &ui(), &oi()).unwrap();
        assert_eq!(f.public["status"], "ready", "{}", f.public);
        assert_eq!(f.public["inputs"].as_array().unwrap().len(), 1);
        assert_eq!(f.public["promptDefault"], "默认");
        assert_eq!(f.api["6"]["inputs"]["image"], json!(["1", 0]));
        assert_eq!(f.api["6"]["inputs"]["steps"], 8);
        assert!(!f.api.contains_key("8"));
        assert!(!f.public.to_string().contains("class_type"));
        let files = HashMap::from([("in_1".to_string(), "new.png".to_string())]);
        let a = f.fill(&Fill { prompt: "红衣", files: &files, refs: &[], options: &Value::Null, shots: &[], trims: &Value::Null, seed: 42 }).unwrap();
        assert_eq!(a["1"]["inputs"]["image"], "new.png");
        assert_eq!(a["5"]["inputs"]["text"], "红衣");
        assert_eq!(a["6"]["inputs"]["seed"], 42);
        assert!(f.fill(&Fill { prompt: "", files: &HashMap::new(), refs: &[], options: &Value::Null, shots: &[], trims: &Value::Null, seed: 1 }).is_err());
    }
    #[test]
    fn recognises_pro_page() {
        let note = |x: i32, t: &str, f: i32| json!({"type": "孤海注释", "pos": [x, 0], "properties": {"text": t, "fontSize": f}});
        let j = json!({"nodes": [note(0, "数字人专业版——获取方式", 75), note(0, "1：点击观看效果", 37), note(500, "2：联系作者定制", 37),
            {"id": 1, "type": "LoadImage", "title": "作者联系方式", "pos": [500, 9], "widgets_values": ["微信.png", "image"]},
            {"id": 2, "type": "LoadVideo", "title": "效果展示", "pos": [0, 9], "widgets_values": ["对比.mp4", "image"]}]});
        let f = analyse("数字人口播丨Minimax", "数字人", &j, &oi()).unwrap();
        assert_eq!((f.public["status"].as_str(), f.public["pro"]["heading"].as_str()), (Some("pro"), Some("数字人专业版——获取方式")));
        assert_eq!(f.pro, ["对比.mp4", "微信.png"]);
        assert_eq!(f.public["pro"]["items"][1]["caption"], "2：联系作者定制");
        assert!(f.fill(&Fill { prompt: "", files: &HashMap::new(), refs: &[], options: &Value::Null, shots: &[], trims: &Value::Null, seed: 1 }).unwrap().is_empty());
        // 没有联系方式的空工作流不算
        assert!(analyse("x", "y", &json!({"nodes": [{"id": 1, "type": "LoadImage", "title": "效果", "widgets_values": ["a.png"]}]}), &oi()).is_none());
    }
    #[test]
    fn missing_node_is_not_ready() {
        let mut o = oi();
        o.as_object_mut().unwrap().remove("CLIPLoader");
        assert_ne!(analyse("甲", "x", &ui(), &o).unwrap().public["status"], "ready");
    }
    #[test]
    fn says_which_models_are_missing() {
        for list in [json!([]), json!(["别的.safetensors"])] {
            let mut o = oi();
            o["CLIPLoader"]["input"]["required"]["clip_name"][0] = list;
            let f = analyse("甲", "x", &ui(), &o).unwrap();
            assert_eq!((f.public["status"].as_str(), &f.public["missing"]["models"]), (Some("adapting"), &json!(["c.safetensors"])));
        }
        assert!(analyse("甲", "x", &ui(), &oi()).unwrap().public["missing"].is_null());
    }
    /// CANVAS_MULTI=多参考工作流 CANVAS_OI=object_info：图、视频、音频混着接
    #[test]
    fn multi_real() {
        let (Ok(f), Ok(o)) = (std::env::var("CANVAS_MULTI"), std::env::var("CANVAS_OI")) else { return };
        let j: Value = serde_json::from_slice(&std::fs::read(f).unwrap()).unwrap();
        let oi: Value = serde_json::from_slice(&std::fs::read(o).unwrap()).unwrap();
        let w = analyse("多参考生视频丨测试", "生成视频", &j, &oi).unwrap();
        println!("状态 {} 动态 {} 参数 {}", w.public["status"], w.public["dynamic"], w.public["options"]);
        let r = |n: &str, f: &str, k: &str| (n.to_string(), f.to_string(), k.to_string());
        let refs = [r("小红", "a.png", "image"), r("舞蹈", "d.mp4", "video"), r("", "m.wav", "audio")];
        // 工作流自己的时长是数字控件，固定档位才是“15 秒”；有比例才给比例
        let has = |k: &str| arr(&w.public["options"]).iter().find(|o| o["key"] == k).cloned();
        let mut opts = json!({"seconds": if has("seconds").is_some_and(|o| o["kind"] == "number") { "15" } else { "15 秒" }});
        if has("aspect").is_some() {
            opts["aspect"] = json!("9:16");
        }
        let a = w.fill(&Fill { prompt: "小红跟着舞蹈跳，配乐用音频1", files: &HashMap::new(), refs: &refs, options: &opts, shots: &[], trims: &Value::Null, seed: 1 }).unwrap();
        let (k, n) = a.iter().find(|(_, n)| n["class_type"] == json!(REF_NODE)).unwrap();
        println!("{k} {}", serde_json::to_string_pretty(&n["inputs"]).unwrap());
        for (k, v) in a.iter().flat_map(|(k, n)| n["inputs"].as_object().unwrap().values().map(move |v| (k, v))) {
            if let Some(l) = link_of(v) {
                assert!(a.contains_key(l.0), "{k} 断线 {}", l.0);
            }
        }
        assert!(n["inputs"]["ref_videos.ref_video_0"].is_array() && n["inputs"]["ref_audios.ref_audio_0"].is_array());
        // 原来的参考素材口一个不剩，只有画布加的
        let refs_in: Vec<&String> = n["inputs"].as_object().unwrap().keys().filter(|k| k.contains('.')).collect();
        assert!(refs_in.iter().all(|k| n["inputs"][k.as_str()].as_array().is_some_and(|l| s(&l[0]).starts_with("canvas_ref"))), "{refs_in:?}");
        assert!(s(&n["inputs"]["prompt"]).contains("subject_definitions"));
    }
    #[test]
    fn names_are_replaced_longest_first() {
        let t = reference_prompt("小红帽看着小红", &[("小红".into(), "a".into(), "image".into()), ("小红帽".into(), "b".into(), "image".into())]);
        assert!(t.contains("小红帽 (<Subject 2>)看着小红 (<Subject 1>)"), "{t}");
        // 视频、音频各自编号；“图1、视频1、音频1”也认
        let r = |n: &str, k: &str| (n.to_string(), "f".to_string(), k.to_string());
        let t = reference_prompt("小红跟着舞蹈动，配上音频1，场景用图2", &[r("小红", "image"), r("舞蹈", "video"), r("", "audio"), r("", "image")]);
        assert!(t.contains("小红 (<Subject 1>)跟着舞蹈 (<Video 1>)动，配上<Audio 1>，场景用<Picture 2>"), "{t}");
        assert!(t.contains("<Video 1> is \"舞蹈\"") && t.contains("<Audio 1> is \"audio reference 1\"") && t.contains("Follow the audio references.") && t.contains("<Subject 2>: fully_preserved"), "{t}");
    }
    #[test]
    fn expands_subgraph_with_promoted_values() {
        let o = json!({"Gen": {"input": {"required": {"w": ["INT", {}], "t": ["STRING", {}]}}}, "Num": {"input": {"required": {"v": ["INT", {}]}}}, "SaveImage": {"input": {"required": {"images": ["IMAGE"]}}}});
        let j = json!({"nodes": [
            {"id": 1, "type": "Num", "widgets_values": [64]},
            {"id": 2, "type": "sub", "widgets_values": ["外面写的"], "inputs": [{"name": "t", "widget": {"name": "t"}, "link": null}, {"name": "w", "link": 5}]},
            {"id": 3, "type": "SaveImage", "inputs": [{"name": "images", "link": 6}]}],
          "links": [[5,1,0,2,1,"INT"],[6,2,0,3,0,"IMAGE"]],
          "definitions": {"subgraphs": [{"id": "sub", "inputs": [{"name": "t"}, {"name": "w"}], "outputs": [{"name": "o"}],
            "nodes": [{"id": 9, "type": "Gen", "widgets_values": [1, "里面默认"], "inputs": [{"name": "w", "widget": {"name": "w"}, "link": 2}, {"name": "t", "widget": {"name": "t"}, "link": 1}]}],
            "links": [{"id": 1, "origin_id": -10, "origin_slot": 0, "target_id": 9, "target_slot": 1}, {"id": 2, "origin_id": -10, "origin_slot": 1, "target_id": 9, "target_slot": 0}, {"id": 3, "origin_id": 9, "origin_slot": 0, "target_id": -20, "target_slot": 0}]}]}});
        let c = convert(&j, &o);
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        assert_eq!(c.api["2:9"]["inputs"], json!({"w": ["1", 0], "t": "外面写的"}));
        assert_eq!(c.api["3"]["inputs"]["images"], json!(["2:9", 0]));
    }
    /// 仙宫云 5 条：XGC_SCAN=目录
    #[test]
    fn real_xgc() {
        let Ok(dir) = std::env::var("XGC_SCAN") else { return };
        let oi: Value = serde_json::from_slice(&std::fs::read(format!("{dir}/object_info.json")).unwrap()).unwrap();
        // 目录下的工作流全看一遍（有 workflows 子目录就读它）
        let wf = if std::path::Path::new(&format!("{dir}/workflows")).is_dir() { format!("{dir}/workflows") } else { dir.clone() };
        let mut names: Vec<String> = std::fs::read_dir(&wf).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".json") && n != "object_info.json").collect();
        names.sort();
        for n in names {
            let f = n.trim_end_matches(".json");
            let j = serde_json::from_slice(&std::fs::read(format!("{wf}/{n}")).unwrap()).unwrap();
            let c = convert(&j, &oi);
            let Some(x) = analyse(f, "全部工作流", &j, &oi) else { println!("{f} 无输出"); continue };
            println!("== {f}\n  状态 {} | {} | 错误 {:?}\n  口 {}\n  参数 {}\n  提示词 {:?} {:.60?} | 节点 {} | 动态 {}", x.public["status"], x.public["reason"], c.errors, x.public["inputs"], x.public["options"], x.prompt, s(&x.public["promptDefault"]), x.api.len(), x.public["dynamic"]);
            if let Ok(d) = std::env::var("XGC_DUMP") {
                std::fs::write(format!("{d}/{f}.api.json"), serde_json::to_string_pretty(&x.api).unwrap()).unwrap();
                std::fs::write(format!("{d}/{f}.public.json"), serde_json::to_string_pretty(&x.public).unwrap()).unwrap();
            }
            // 填一次：可选口只接一部分，参数都改一改，核对去掉的口、编号、标记和连线
            let ports = arr(&x.public["inputs"]);
            let take = |p: &&Value| !p["optional"].as_bool().unwrap_or(false) || ["图1", "图3", "音2"].contains(&s(&p["label"]));
            let files: HashMap<String, String> = ports.iter().filter(take).map(|p| (s(&p["key"]).to_string(), format!("canvas_{}", s(&p["label"])))).collect();
            let o = json!({"size": "1024x576", "seconds": "20", "edge": "960", "scale": "2", "output": "全部", "402.pace": "1.1", "402.emotion": "温柔"});
            let a = x.fill(&Fill { prompt: "图1 在左，图3 在右，音2 是配乐，图5 不动，视频1 的动作", files: &files, refs: &[], options: &o, shots: &[], trims: &Value::Null, seed: 1 }).unwrap();
            for (k, v) in a.iter().flat_map(|(k, n)| n["inputs"].as_object().unwrap().values().map(move |v| (k, v))) {
                if let Some(l) = link_of(v) {
                    assert!(a.contains_key(l.0), "{f} {k} 断线 {}", l.0);
                }
            }
            let r = a.values().find(|n| s(&n["class_type"]) == REF_NODE).map(|n| {
                let i = n["inputs"].as_object().unwrap();
                let refs: Vec<String> = i.iter().filter(|(k, _)| k.contains('.')).map(|(k, v)| format!("{k}←{}", v[0])).collect();
                (refs, link_of(&n["inputs"]["prompt"]).and_then(|l| a[l.0]["inputs"].as_object()?.values().find(|v| v.is_string()).cloned()))
            });
            let size: Vec<String> = a.values().filter(|n| s(&n["class_type"]) == "easy mathInt").map(|n| n["inputs"]["a"].to_string()).collect();
            println!("  填写后 节点 {} | 参考 {:?}\n  数值 {:?} | 最大边长 {:?}", a.len(), r, size, a.values().find(|n| s(&n["_meta"]["title"]) == "最大边长").map(|n| &n["inputs"]));
        }
        if let Ok(f) = std::env::var("XGC_PRINT") {
            let j: Value = serde_json::from_slice(&std::fs::read(format!("{wf}/{f}.json")).unwrap()).unwrap();
            let x = analyse(&f, "全部工作流", &j, &oi).unwrap();
            let (n, k) = x.prompt.clone().unwrap();
            println!("{} | {}", x.public["help"], s(&x.api[&n]["inputs"][&k]).chars().take(80).collect::<String>());
        }
    }
    /// 按结构认“一个个加参考”：多张参考图的算，一张人物图加一段源视频的不算
    #[test]
    fn reference_only_flows_get_dynamic_refs() {
        let oi = json!({
            "LoadImage": {"input": {"required": {"image": [["a.png"], {"image_upload": true}]}}},
            "LoadVideo": {"input": {"required": {"file": [["v.mp4"], {"video_upload": true}]}}},
            "LoadAudio": {"input": {"required": {"audio": [["m.wav"], {"audio_upload": true}]}}},
            REF_NODE: {"input": {"required": {"prompt": ["STRING", {"multiline": true}], "length": ["INT", {"min": 1}]}, "optional": {"ref_images.ref_image_0": ["IMAGE"], "ref_images.ref_image_1": ["IMAGE"], "ref_videos.ref_video_0": ["VIDEO"], "ref_audios.ref_audio_0": ["AUDIO"]}}},
            "SaveVideo": {"input": {"required": {"video": ["LATENT"]}}},
        });
        let flow = |loaders: &[(&str, &str)]| {
            let mut nodes = vec![json!({"id": 9, "type": REF_NODE, "widgets_values": ["示例", 124], "inputs": loaders.iter().enumerate().map(|(i, l)| json!({"name": l.1, "link": i + 1})).collect::<Vec<_>>()}), json!({"id": 10, "type": "SaveVideo", "inputs": [{"name": "video", "link": 99}]})];
            let mut links = vec![json!([99, 9, 0, 10, 0, "LATENT"])];
            for (i, (ty, input)) in loaders.iter().enumerate() {
                nodes.push(json!({"id": i + 1, "type": ty, "widgets_values": ["x"]}));
                links.push(json!([i + 1, i + 1, 0, 9, i, input]));
            }
            json!({"nodes": nodes, "links": links})
        };
        let two = flow(&[("LoadImage", "ref_images.ref_image_0"), ("LoadImage", "ref_images.ref_image_1"), ("LoadAudio", "ref_audios.ref_audio_0")]);
        let w = analyse("AI漫剧双采丨Minimax", "生成视频", &two, &oi).unwrap();
        assert!(w.public["dynamic"].is_object(), "{}", w.public);
        assert_ne!(w.public["id"], MULTI_REF_ID); // 自己的编号，不和课程的多参考生视频互相顶掉
        let swap = flow(&[("LoadImage", "ref_images.ref_image_0"), ("LoadVideo", "ref_videos.ref_video_0")]);
        let w = analyse("视频换人丨Minimax", "换人", &swap, &oi).unwrap();
        assert!(w.public["dynamic"].is_null(), "{}", w.public);
        assert_eq!(arr(&w.public["inputs"]).len(), 2);
    }
    /// 尺寸按实例上节点的限制取：Flux2 要 16 的倍数，最大值小的实例不超
    #[test]
    fn size_respects_node_limits() {
        let oi = json!({
            "EmptyFlux2LatentImage": {"input": {"required": {"width": ["INT", {"min": 16, "max": 1536, "step": 16}], "height": ["INT", {"min": 16, "max": 1536, "step": 16}], "batch_size": ["INT", {}]}}},
            "Dec": {"input": {"required": {"latent": ["LATENT"]}}},
            "SaveImage": {"input": {"required": {"images": ["IMAGE"]}}},
        });
        let j = json!({"nodes": [
            {"id": 1, "type": "EmptyFlux2LatentImage", "widgets_values": [1024, 1024, 1]},
            {"id": 2, "type": "Dec", "inputs": [{"name": "latent", "link": 1}]},
            {"id": 3, "type": "SaveImage", "inputs": [{"name": "images", "link": 2}]}],
          "links": [[1, 1, 0, 2, 0, "LATENT"], [2, 2, 0, 3, 0, "IMAGE"]]});
        let w = analyse("文生图丨测试", "生成图片", &j, &oi).unwrap();
        let o = arr(&w.public["options"]).iter().find(|o| o["key"] == "size").cloned().unwrap();
        assert_eq!((o["max"].as_f64(), o["step"].as_f64()), (Some(1536.0), Some(16.0)), "{o}");
        let a = w.fill(&Fill { prompt: "x", files: &HashMap::new(), refs: &[], options: &json!({"size": "1060x1920"}), shots: &[], trims: &Value::Null, seed: 1 }).unwrap();
        assert_eq!(a["1"]["inputs"]["width"], 1056); // 16 的倍数
        assert_eq!(a["1"]["inputs"]["height"], 1536); // 不超过实例的最大值
        assert_eq!(fit(1000.0, 16.0, 256.0, 1000.0), 992); // 收进范围后还是倍数
    }
    /// 填一条真实工作流看发给 ComfyUI 的内容：CANVAS_FILL=工作流 CANVAS_OI=object_info CANVAS_OPTS=参数 JSON CANVAS_SHOW=要看的节点类型
    #[test]
    fn fill_one() {
        let (Ok(f), Ok(o)) = (std::env::var("CANVAS_FILL"), std::env::var("CANVAS_OI")) else { return };
        let j: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        let oi: Value = serde_json::from_slice(&std::fs::read(o).unwrap()).unwrap();
        let name = std::path::Path::new(&f).file_stem().unwrap().to_string_lossy().into_owned();
        let w = analyse(&name, "x", &j, &oi).unwrap();
        println!("状态 {} {} | 参数 {}", w.public["status"], w.public["reason"], w.public["options"]);
        let opts: Value = std::env::var("CANVAS_OPTS").ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(json!({}));
        let a = w.fill(&Fill { prompt: "测试", files: &HashMap::new(), refs: &[], options: &opts, shots: &[], trims: &Value::Null, seed: 1 }).unwrap();
        let show = std::env::var("CANVAS_SHOW").unwrap_or_default();
        for (k, n) in &a {
            if show.split(',').any(|c| !c.is_empty() && s(&n["class_type"]).contains(c)) {
                println!("{k} {} {}", s(&n["class_type"]), n["inputs"]);
            }
        }
    }
    /// 哪些工作流会变成“一个个加参考”：CANVAS_LIST=工作流目录（含子目录） CANVAS_OI=object_info
    #[test]
    fn list_dynamic() {
        let (Ok(dir), Ok(o)) = (std::env::var("CANVAS_LIST"), std::env::var("CANVAS_OI")) else { return };
        let oi: Value = serde_json::from_slice(&std::fs::read(o).unwrap()).unwrap();
        let mut stack = vec![std::path::PathBuf::from(dir)];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().is_some_and(|x| x == "json") {
                    let Ok(j) = serde_json::from_slice::<Value>(&std::fs::read(&p).unwrap()) else { continue };
                    let name = p.file_stem().unwrap().to_string_lossy().into_owned();
                    let Some(w) = analyse(&name, "x", &j, &oi) else { continue };
                    let h3 = refs::has_node(&w.api);
                    if h3 || w.public["dynamic"].is_object() {
                        println!("{} | H3参考节点 {h3} | 动态 {} | 状态 {} | 口 {}", p.display(), w.public["dynamic"].is_object(), w.public["status"], arr(&w.public["inputs"]).iter().map(|i| s(&i["label"]).to_string()).collect::<Vec<_>>().join(","));
                    }
                }
            }
        }
    }
    /// 用真实镜像扫描结果核对：CANVAS_SCAN=扫描目录
    #[test]
    fn real_scan() {
        let Ok(dir) = std::env::var("CANVAS_SCAN") else { return };
        let oi: Value = serde_json::from_slice(&std::fs::read(format!("{dir}/object_info.json")).unwrap()).unwrap();
        let root = format!("{dir}/wf/root/comfyui/ComfyUI/user/default/workflows/按用途分类（最常使用）");
        let mut n: HashMap<String, u32> = HashMap::new();
        let mut publics: Vec<Value> = vec![];
        let mut files: Vec<(String, std::path::PathBuf)> = std::env::var("CANVAS_MULTI_REF").ok().map(|p| ("生成视频".to_string(), p.into())).into_iter().collect();
        for d in std::fs::read_dir(root).unwrap().flatten() {
            for f in std::fs::read_dir(d.path()).unwrap().flatten() {
                files.push((d.file_name().to_string_lossy().into(), f.path()));
            }
        }
        for (cat, p) in files {
            let name = p.file_stem().unwrap().to_string_lossy().into_owned();
            let j = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
            match analyse(&name, &cat, &j, &oi) {
                None => *n.entry("无输出".into()).or_default() += 1,
                Some(f) => {
                    publics.push(f.public.clone());
                    // 每个音视频口都截一段，核对接线
                    let cut = |p: &str| match s(&f.api[&p[3..]]["class_type"]) {
                        "LoadAudio" => Some(json!({"start": 1.5, "end": 4})),
                        "VHS_LoadVideo" => Some(json!({"cap": 49, "skip": 8, "rate": 16})),
                        _ => None,
                    };
                    let trims: Map<String, Value> = f.inputs.iter().filter_map(|(p, _)| Some((p.clone(), cut(p)?))).collect();
                    if !trims.is_empty() && f.public["status"] == json!("ready") {
                        let files = f.inputs.iter().map(|i| (i.0.clone(), "canvas_x".to_string())).collect();
                        let a = f.fill(&Fill { prompt: "x", files: &files, refs: &[], options: &json!({}), shots: &[], trims: &Value::Object(trims.clone()), seed: 1 }).unwrap();
                        for (p, t) in &trims {
                            let id = &p[3..];
                            let new = format!("canvas_trim_{id}");
                            if t["cap"].is_number() {
                                assert_eq!((&a[id]["inputs"]["frame_load_cap"], &a[id]["inputs"]["skip_first_frames"], &a[id]["inputs"]["force_rate"]), (&json!(49), &json!(8), &json!(16.0)));
                            } else {
                                assert_eq!((&a[&new]["inputs"]["start_index"], &a[&new]["inputs"]["duration"]), (&json!(1.5), &json!(2.5)));
                            }
                            println!("  截取 {name} {p}");
                        }
                        for (k, v) in a.iter().flat_map(|(k, n)| n["inputs"].as_object().unwrap().values().map(move |v| (k, v))) {
                            if let Some(l) = link_of(v) {
                                assert!(a.contains_key(l.0) || !f.api.contains_key(l.0), "{name} {k} 断线 {}", l.0);
                            }
                        }
                    }
                    if f.public["options"].is_array() || f.public["inputs"].to_string().contains("mask") {
                        println!("  参数 {} 口 {}", f.public["options"], f.public["inputs"]);
                        // 按界面默认值填一遍，导出来核对
                        let files = f.inputs.iter().map(|i| (i.0.clone(), "canvas_x.png".to_string())).collect();
                        let o = json!({"place": json!({"bw": 1600, "bh": 900, "x": 0.2, "y": 0.1, "w": 0.5, "h": 0.8}).to_string(), "layout": json!([{"x":0.1,"y":0.1,"w":0.5,"h":0.2,"type":"text","text":"标题","desc":""}]).to_string(), "horizontal_angle": "90", "zoom": "3.5", "size": "1920x1080", "left": "400"});
                        let refs = [("甲".to_string(), "r.png".to_string(), "image".to_string())];
                        let shots = ["a.png", "b.png"].map(|x| director::Shot { start: Some(x.into()), text: "镜头".into(), seconds: 4.0, ..Default::default() });
                        let a = f.fill(&Fill { prompt: "一段描述", files: &files, refs: &refs, options: &o, shots: &shots, trims: &Value::Null, seed: 1 }).unwrap();
                        if let Ok(d) = std::env::var("CANVAS_FILL") { std::fs::write(format!("{d}/{name}.json"), serde_json::to_string(&a).unwrap()).unwrap(); }
                    }
                    *n.entry(s(&f.public["status"]).into()).or_default() += 1;
                    let pr = f.prompt.as_ref().map(|(a, b)| format!("{}#{a}.{b}「{}」", s(&f.api[a]["class_type"]), s(&f.api[a]["_meta"]["title"])));
                    if f.public["status"] == json!("pro") { println!("PRO {} {}", f.public["pro"]["heading"], f.public["pro"]["items"]); }
                    println!("{:11} {name} | 提示词 {pr:?} = {:.40?} | {}", s(&f.public["status"]), s(&f.public["promptDefault"]), f.public["reason"]);
                    // 与 JS 原型的转换结果逐节点比对
                    if let Ok(b) = std::fs::read(format!("{dir}/../../api/{name}.json")) {
                        let js: Value = serde_json::from_slice(&b).unwrap();
                        for (k, v) in js.as_object().unwrap() {
                            if f.api.get(k).map(|x| &x["inputs"]) != Some(&v["inputs"]) {
                                println!("    不同 #{k} {} \n      rs={}\n      js={}", s(&v["class_type"]), f.api.get(k).map(|x| x["inputs"].to_string()).unwrap_or_default(), v["inputs"]);
                            }
                        }
                    }
                }
            }
        }
        println!("{n:?}");
        if let Ok(o) = std::env::var("CANVAS_DUMP") {
            std::fs::write(o, serde_json::to_string_pretty(&publics).unwrap()).unwrap();
        }
    }
}
