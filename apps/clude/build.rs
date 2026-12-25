//! Packs the website and the app into the program. `node web/build.mjs` builds them into `web/dist`.

use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

fn main() -> io::Result<()> {
    let home = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets this"));
    let folder = home.join("web/dist");
    let mut files = Vec::new();
    if folder.is_dir() {
        collect(&folder, &mut files)?;
        println!("cargo:rerun-if-changed=web/dist");
    } else {
        println!("cargo:warning=web/dist is missing, so this program will have no website and no app. Run ./build.sh first");
        println!("cargo:rerun-if-changed=web");
    }
    files.sort();

    let mut code = String::from("static BUILT_IN: &[(&str, &[u8])] = &[\n");
    for file in &files {
        let name = file.strip_prefix(&folder).expect("found in there").to_string_lossy().replace('\\', "/");
        code += &format!("    ({name:?}, include_bytes!({:?})),\n", file.to_string_lossy());
    }
    code += "];\n";
    fs::write(PathBuf::from(env::var_os("OUT_DIR").expect("cargo sets this")).join("pages.rs"), code)
}

fn collect(folder: &Path, files: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_dir() { collect(&path, files)? } else { files.push(path) }
    }
    Ok(())
}
