//! 用到 MiniMax H3 参考节点的工作流：素材口按“图1、视频1、音频1”命名，提示词里的这些名字换成模型认的标记；
//! 工作流里关着的参考素材口做成可选口，接了素材才启用
use serde_json::{json, Map, Value};
use std::collections::{HashSet, VecDeque};

pub const NODE: &str = "MiniMaxH3ReferenceToVideo";
/// 参考节点的自动增长输入：前缀、标记名、口的名字
const GROUPS: [(&str, &str, &str); 3] = [("ref_images.ref_image_", "Picture", "图"), ("ref_videos.ref_video_", "Video", "视频"), ("ref_audios.ref_audio_", "Audio", "音频")];
const LOADERS: [&str; 4] = ["LoadImage", "LoadAudio", "LoadVideo", "VHS_LoadVideo"];

fn link(v: &Value) -> Option<&str> {
    v.as_array().filter(|a| a.len() == 2)?[0].as_str()
}
pub fn has_node(api: &Map<String, Value>) -> bool {
    api.values().any(|n| n["class_type"] == json!(NODE))
}

/// 关着（旁路）的素材加载节点先打开。返回改过的工作流和这些节点的编号
pub fn open(j: &Value) -> (Option<Value>, Vec<String>) {
    let shut = |n: &Value| n["mode"] == json!(4) && n["type"].as_str().is_some_and(|t| LOADERS.contains(&t));
    let ids: Vec<String> = j["nodes"].as_array().into_iter().flatten().filter(|n| shut(n)).map(|n| n["id"].to_string()).collect();
    if ids.is_empty() {
        return (None, ids);
    }
    let mut c = j.clone();
    for n in c["nodes"].as_array_mut().unwrap() {
        if shut(n) {
            n["mode"] = json!(0);
        }
    }
    (Some(c), ids)
}

/// 这个加载节点最终接到参考节点的哪个输入，例如 ("ref_images.ref_image_", 2)
pub fn slot(api: &Map<String, Value>, id: &str) -> Option<(&'static str, usize)> {
    let (mut q, mut seen) = (VecDeque::from([id.to_string()]), HashSet::new());
    while let Some(at) = q.pop_front() {
        if !seen.insert(at.clone()) || seen.len() > 200 {
            continue;
        }
        for (k, n) in api {
            for (name, v) in n["inputs"].as_object().into_iter().flatten() {
                if link(v) != Some(at.as_str()) {
                    continue;
                }
                if n["class_type"] == json!(NODE) {
                    if let Some((pre, i)) = GROUPS.iter().find_map(|g| Some((g.0, name.strip_prefix(g.0)?.parse::<usize>().ok()?))) {
                        return Some((pre, i));
                    }
                } else {
                    q.push_back(k.clone());
                }
            }
        }
    }
    None
}
/// 按位置给口起名：图1、视频2、音频1
pub fn label(pre: &str, i: usize) -> String {
    let g = GROUPS.iter().find(|g| g.0 == pre).unwrap();
    format!("{}{}", g.2, i + 1)
}
/// 这个名字是不是“图3、音频1、音2、视频1”这种
pub fn is_label(l: &str) -> bool {
    ["图片", "图", "视频", "音频", "音"].iter().any(|w| l.strip_prefix(w).is_some_and(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit())))
}

/// 去掉没接素材的加载节点，以及只靠它们才成立的下游；参考节点上对应的输入直接删掉
pub fn prune(api: &mut Map<String, Value>, ids: &[String]) {
    let mut gone: HashSet<String> = ids.iter().cloned().collect();
    loop {
        let mut more = vec![];
        for (k, n) in api.iter_mut().filter(|(k, _)| !gone.contains(*k)) {
            let auto = n["class_type"] == json!(NODE);
            let Some(i) = n["inputs"].as_object_mut() else { continue };
            let dead: Vec<String> = i.iter().filter(|(_, v)| link(v).is_some_and(|l| gone.contains(l))).map(|x| x.0.clone()).collect();
            if dead.is_empty() {
                continue;
            }
            if auto && dead.iter().all(|d| d.contains('.')) {
                for d in dead {
                    i.remove(&d);
                }
            } else {
                more.push(k.clone());
            }
        }
        if more.is_empty() {
            break;
        }
        gone.extend(more);
    }
    api.retain(|k, _| !gone.contains(k));
    // 编号要连续：图1 没接时，原来的图2 变成第 1 张
    for n in api.values_mut().filter(|n| n["class_type"] == json!(NODE)) {
        let i = n["inputs"].as_object_mut().unwrap();
        for pre in GROUPS.map(|g| g.0).into_iter().chain(["ref_video_audios.ref_video_audio_"]) {
            let mut l: Vec<(usize, Value)> = i.iter().filter_map(|(k, v)| Some((k.strip_prefix(pre)?.parse().ok()?, v.clone()))).collect();
            l.sort_by_key(|x| x.0);
            i.retain(|k, _| !k.starts_with(pre));
            for (n, (_, v)) in l.into_iter().enumerate() {
                i.insert(format!("{pre}{n}"), v);
            }
        }
    }
}

/// 学员写的“图1”“<视频1>”“音1”换成 <Picture 1> 这类标记。names：口名 → 填写后它在参考节点上的位置
pub fn tags(text: &str, names: &[(String, &'static str, usize)]) -> String {
    let mut words: Vec<(String, String)> = vec![];
    for (l, pre, i) in names {
        let tag = GROUPS.iter().find(|g| g.0 == *pre).map(|g| format!("<{} {}>", g.1, i + 1)).unwrap();
        let d: String = l.chars().filter(char::is_ascii_digit).collect();
        let same: &[&str] = match *pre {
            "ref_images.ref_image_" => &["图片", "图"],
            "ref_videos.ref_video_" => &["视频"],
            _ => &["音频", "音"],
        };
        for w in same.iter().map(|w| format!("{w}{d}")).chain(is_label(l).then(|| l.clone())) {
            words.push((format!("<{w}>"), tag.clone()));
            words.push((w, tag.clone()));
        }
    }
    // 长的先换，免得“图1”把“图10”拆开；换过的地方不再动
    words.sort_by_key(|w| std::cmp::Reverse(w.0.chars().count()));
    words.dedup_by(|a, b| a.0 == b.0);
    let mut out = String::new();
    let mut rest = text;
    'next: while let Some(c) = rest.chars().next() {
        for (w, tag) in &words {
            if let Some(after) = rest.strip_prefix(w.as_str()) {
                // 后面紧跟数字的不算，比如“图10”里的“图1”
                if !after.starts_with(|c: char| c.is_ascii_digit()) {
                    out += tag;
                    rest = after;
                    continue 'next;
                }
            }
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// 工作流说明里给的提示词模板
pub fn template(j: &Value) -> Option<String> {
    j["nodes"].as_array()?.iter().find_map(|n| {
        let t = n["widgets_values"][0].as_str().or(n["widgets_values"].as_str())?;
        let (_, after) = t.rsplit_once("提示词模板")?; // 前面可能先提到“修改提示词模板中…”
        let body = after.trim_start_matches(['：', ':', ' ', '\n', '\r']).trim();
        (!body.is_empty()).then(|| body.chars().take(240).collect())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn api() -> Map<String, Value> {
        json!({
            "1": {"class_type": "LoadImage", "inputs": {"image": "a.png"}},
            "2": {"class_type": "LoadImage", "inputs": {"image": "b.png"}},
            "3": {"class_type": "ImageScale", "inputs": {"image": ["2", 0]}},
            "4": {"class_type": "LoadAudio", "inputs": {"audio": "c.mp3"}},
            "9": {"class_type": NODE, "inputs": {"prompt": "", "ref_images.ref_image_0": ["1", 0], "ref_images.ref_image_1": ["3", 0], "ref_audios.ref_audio_0": ["4", 0]}}
        }).as_object().unwrap().clone()
    }
    #[test]
    fn slots_and_prune() {
        let mut a = api();
        assert_eq!((slot(&a, "2"), slot(&a, "4")), (Some(("ref_images.ref_image_", 1)), Some(("ref_audios.ref_audio_", 0))));
        prune(&mut a, &["1".into()]);
        assert!(!a.contains_key("1"));
        assert_eq!(a["9"]["inputs"]["ref_images.ref_image_0"], json!(["3", 0])); // 补位
        assert!(a["9"]["inputs"].get("ref_images.ref_image_1").is_none());
        prune(&mut a, &["2".into()]); // 中间节点跟着去掉
        assert!(!a.contains_key("3") && a["9"]["inputs"].get("ref_images.ref_image_0").is_none());
    }
    #[test]
    fn writes_tags() {
        let n = vec![("图1".into(), "ref_images.ref_image_", 0), ("图3".into(), "ref_images.ref_image_", 1), ("音1".into(), "ref_audios.ref_audio_", 0), ("视频1".into(), "ref_videos.ref_video_", 0)];
        assert_eq!(tags("把<图片1>里的人换成图3，用音频1，图10 不动，保持视频1的节奏和视频的时长", &n), "把<Picture 1>里的人换成<Picture 2>，用<Audio 1>，图10 不动，保持<Video 1>的节奏和视频的时长");
        assert!(is_label("图3") && is_label("音频12") && !is_label("图片") && !is_label("音色参考"));
    }
    #[test]
    fn finds_template() {
        let j = json!({"nodes": [{"type": "Note", "widgets_values": ["第三步\n提示词模板：\n将<视频1>中【女性】替换为<图片1>"]}]});
        assert_eq!(template(&j).as_deref(), Some("将<视频1>中【女性】替换为<图片1>"));
    }
}
