use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=src/microphone.m");
    println!("cargo:rerun-if-changed=src/Info.plist");
    let object = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("microphone.o");
    let status = Command::new("xcrun")
        .args([
            "clang",
            "-fobjc-arc",
            "-fblocks",
            "-Wall",
            "-O2",
            "-c",
            "src/microphone.m",
            "-o",
        ])
        .arg(&object)
        .status()
        .expect("Установите Xcode Command Line Tools");
    assert!(status.success(), "Не удалось собрать модуль микрофона");
    println!("cargo:rustc-link-arg={}", object.display());
    println!("cargo:rustc-link-arg=-Wl,-sectcreate,__TEXT,__info_plist,src/Info.plist");
    for framework in ["Foundation", "AVFoundation", "CoreMedia"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
    println!("cargo:rustc-link-lib=objc");
}
