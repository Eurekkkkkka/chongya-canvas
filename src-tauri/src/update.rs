//! 检查更新、下载、校验签名、安装。签名不对的包不会被安装。
use crate::{err, Res};
use serde_json::{json, Value};
use std::{sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

#[tauri::command]
pub async fn update_check(app: AppHandle, pending: State<'_, Pending>) -> Res<Value> {
    let u = app.updater().map_err(|_| err("UPDATE", "更新组件没有启动"))?;
    let found = tokio::time::timeout(Duration::from_secs(20), u.check())
        .await
        .map_err(|_| err("UPDATE", "检查更新超时，请稍后再试"))?
        .map_err(|_| err("UPDATE", "暂时查不到更新，请检查网络"))?;
    let v = found.as_ref().map_or(Value::Null, |u| json!({"version": u.version, "notes": u.body, "date": u.date.map(|d| d.date().to_string())}));
    *pending.0.lock().unwrap() = found;
    Ok(v)
}

/// 成功时程序会退出并由安装器重新打开，所以正常情况下不会返回
#[tauri::command]
pub async fn update_install(pending: State<'_, Pending>, progress: Channel<u8>) -> Res<()> {
    let u = pending.0.lock().unwrap().clone().ok_or_else(|| err("UPDATE", "请先检查更新"))?;
    let (mut got, mut last) = (0usize, 0u8);
    let bytes = u
        .download(
            |n, total| {
                got += n;
                let p = total.filter(|t| *t > 0).map_or(0, |t| (got as u64 * 100 / t).min(100) as u8);
                if p != last {
                    last = p;
                    let _ = progress.send(p);
                }
            },
            || {},
        )
        .await
        .map_err(|e| match e {
            tauri_plugin_updater::Error::Minisign(_) | tauri_plugin_updater::Error::Base64(_) | tauri_plugin_updater::Error::SignatureUtf8(_) => err("UPDATE_SIGN", "更新包校验没通过，已停止安装"),
            _ => err("UPDATE", "更新包下载失败，请检查网络后重试"),
        })?;
    u.install(bytes).map_err(|_| err("UPDATE", "安装没有启动成功，可到群里下载安装包手动更新"))
}
