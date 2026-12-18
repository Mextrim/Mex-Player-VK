use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn mime_for_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "json" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('_') || name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            collect_files(root, &path, out);
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                let web_path = format!("/{}", rel.to_string_lossy().replace('\\', "/"));
                out.push((web_path, path));
            }
        }
    }
}

fn generate_embedded_assets(manifest_dir: &Path, out_dir: &Path) {
    let ui_dir = manifest_dir.join("ui");
    println!("cargo:rerun-if-changed={}", ui_dir.display());

    let mut files = Vec::new();
    collect_files(&ui_dir, &ui_dir, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut code = String::from(
        "pub fn get_embedded_asset(path: &str) -> Option<(&'static str, &'static [u8])> {\n    match path {\n",
    );

    for (web_path, abs_path) in &files {
        println!("cargo:rerun-if-changed={}", abs_path.display());
        let ext = abs_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        let mime = mime_for_ext(ext);
        let escaped_abs = abs_path.to_string_lossy().replace('\\', "/");
        code.push_str(&format!(
            "        {:?} => Some(({:?}, include_bytes!({:?}))),\n",
            web_path, mime, escaped_abs
        ));
    }

    code.push_str("        _ => None,\n    }\n}\n");
    let target = out_dir.join("embedded_assets.rs");
    fs::write(&target, code).expect("Failed to write embedded_assets.rs");
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    generate_embedded_assets(&manifest_dir, &out_dir);

    println!("cargo:rerun-if-changed=ui/icon.ico");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let ico_path = manifest_dir.join("ui").join("icon.ico");
    if !ico_path.exists() {
        return;
    }

    let rc_path = out_dir.join("mexplayer_icon.rc");
    let obj_path = out_dir.join("mexplayer_icon.o");
    let ico_escaped = ico_path.to_string_lossy().replace('\\', "/");
    let rc_content = format!("1 ICON \"{}\"\n", ico_escaped);

    if fs::write(&rc_path, rc_content).is_err() {
        return;
    }

    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    if target_env == "msvc" {
        let res_path = out_dir.join("mexplayer_icon.res");
        let rc_cmd = find_msvc_rc_exe();
        if let Some(rc_bin) = rc_cmd {
            if let Ok(status) = Command::new(rc_bin)
                .args(["/nologo", "/fo"])
                .arg(&res_path)
                .arg(&rc_path)
                .status()
            {
                if status.success() && res_path.exists() {
                    println!("cargo:rustc-link-arg={}", res_path.display());
                    return;
                }
            }
        }
    }

    if let Ok(status) = Command::new("windres")
        .args(["--input-format=rc", "--output-format=coff"])
        .arg(&rc_path)
        .arg(&obj_path)
        .status()
    {
        if status.success() && obj_path.exists() {
            println!("cargo:rustc-link-arg={}", obj_path.display());
        }
    }
}

fn find_msvc_rc_exe() -> Option<PathBuf> {
    if let Ok(status) = Command::new("rc.exe").arg("/?").output() {
        if status.status.success() || !status.stdout.is_empty() || !status.stderr.is_empty() {
            return Some(PathBuf::from("rc.exe"));
        }
    }

    let kits_root = PathBuf::from(r"C:\Program Files (x86)\Windows Kits\10\bin");
    let entries = fs::read_dir(kits_root).ok()?;
    let mut candidates: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path().join("x64").join("rc.exe"))
        .filter(|p| p.is_file())
        .collect();
    candidates.sort();
    candidates.pop()
}
