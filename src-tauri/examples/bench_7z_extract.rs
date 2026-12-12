//! Standalone release-mode extractor CLI for benchmarking `downloads::extract_7z_file_safe`
//! against system `7z x` using `/usr/bin/time -v`.
//! Usage: bench_7z_extract <archive_path> <dest_dir>

use std::env;
use std::path::Path;
use std::process;
use std::time::Instant;

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() != 3 {
        eprintln!("Usage: bench_7z_extract <archive_path> <dest_dir>");
        process::exit(2);
    }
    let archive = Path::new(&args[1]);
    let dest = Path::new(&args[2]);

    let t0 = Instant::now();
    if let Err(err) = app_lib::downloads::extract_7z_file_safe(archive, dest) {
        eprintln!("Extraction failed: {err}");
        process::exit(1);
    }
    println!(
        "sevenz-rust2 extracted {} -> {} in {:.2}s",
        archive.display(),
        dest.display(),
        t0.elapsed().as_secs_f64()
    );
}
