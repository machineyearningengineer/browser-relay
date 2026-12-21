//! Generates the Rust types from `../seam.schema.json` with typify at build
//! time. The schema is the contract; nothing here is written by hand.

use std::path::{Path, PathBuf};

fn main() {
    if let Err(err) = generate() {
        eprintln!("seam type generation failed: {err}");
        std::process::exit(1);
    }
}

fn generate() -> Result<(), String> {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").map_err(|e| e.to_string())?;
    let schema_path = Path::new(&manifest).join("../seam.schema.json");
    println!("cargo::rerun-if-changed={}", schema_path.display());
    let text = std::fs::read_to_string(&schema_path)
        .map_err(|e| format!("read {}: {e}", schema_path.display()))?;
    let root: schemars::schema::RootSchema =
        serde_json::from_str(&text).map_err(|e| format!("parse schema: {e}"))?;
    let mut space = typify::TypeSpace::new(&typify::TypeSpaceSettings::default());
    space
        .add_root_schema(root)
        .map_err(|e| format!("typify: {e}"))?;
    let tokens = space.to_stream().map_err(|e| format!("typify: {e}"))?;
    let file = syn::parse2::<syn::File>(tokens).map_err(|e| format!("syn: {e}"))?;
    let out = PathBuf::from(std::env::var("OUT_DIR").map_err(|e| e.to_string())?).join("types.rs");
    std::fs::write(&out, prettyplease::unparse(&file))
        .map_err(|e| format!("write {}: {e}", out.display()))
}
