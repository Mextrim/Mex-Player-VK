use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "wasm" => "application/wasm",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

fn collect(root: &Path, dir: &Path, files: &mut Vec<(String, PathBuf)>) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect(root, &path, files);
            } else if path.is_file() {
                if let Ok(rel) = path.strip_prefix(root) {
                    files.push((
                        format!("/{}", rel.to_string_lossy().replace('\\', "/")),
                        path,
                    ));
                }
            }
        }
    }
}

fn main() {
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("assets/www");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("embedded_assets.rs");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut files = Vec::new();
    collect(&root, &root, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut generated = String::from("pub fn get_embedded_asset(path: &str) -> Option<(&'static str, &'static [u8])> { match path {\n");
    for (url, file) in files {
        println!("cargo:rerun-if-changed={}", file.display());
        let absolute = file.to_string_lossy().replace('\\', "/");
        generated.push_str(&format!(
            "{:?} => Some(({:?}, include_bytes!({:?}))),\n",
            url,
            mime(&file),
            absolute
        ));
    }
    generated.push_str("_ => None } }\n");
    fs::write(out, generated).expect("write embedded Android assets");
}
