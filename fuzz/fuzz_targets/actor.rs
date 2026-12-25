//! Socket messages, driver lines, disconnects and restarts against the actor. The script
//! format and the properties checked are in src/fuzz.rs.
#![no_main]
#[allow(dead_code)]
#[path = "../../src/main.rs"]
mod actor;

libfuzzer_sys::fuzz_target!(init: actor::fuzz::ready(), |script: &[u8]| actor::fuzz::run(script));
