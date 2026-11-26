fn main() {
    println!("cargo:rerun-if-changed=image-auth.pub");
    // 没有公钥的正式包谁都连不上，直接不让打
    let k = std::fs::read_to_string("image-auth.pub").unwrap_or_default();
    if std::env::var("PROFILE").as_deref() == Ok("release") && k.trim().len() != 64 {
        panic!("还没有镜像鉴权公钥：先运行 node scripts/image-auth.mjs keygen");
    }
    // 安装包的版本信息（版权由打包模板写）：公司名、内部名称、原始文件名和主程序一致，版本号跟着配置走
    let conf: serde_json::Value = serde_json::from_str(&std::fs::read_to_string("tauri.conf.json").unwrap()).unwrap();
    let s = |k: &str| conf["bundle"][k].as_str().unwrap_or("").to_string();
    let v = conf["version"].as_str().unwrap_or("0.0.0");
    let nsh = format!(
        "VIAddVersionKey \"CompanyName\" \"{}\"\r\nVIAddVersionKey \"InternalName\" \"course-canvas-setup\"\r\nVIAddVersionKey \"OriginalFilename\" \"course-canvas_{v}_x64-setup.exe\"\r\n",
        s("publisher")
    );
    let mut b = vec![0xEF, 0xBB, 0xBF]; // NSIS 按 BOM 认 UTF-8
    b.extend(nsh.as_bytes());
    std::fs::write("version-info.nsh", b).unwrap();
    println!("cargo:rerun-if-changed=tauri.conf.json");
    tauri_build::build()
}
