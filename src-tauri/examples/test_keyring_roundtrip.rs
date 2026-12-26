//! Cross-process OS Keychain persistence check for `keyring 3.6.3`.
//! Run Process 1: `cargo run --example test_keyring_roundtrip -- write <account> <value>`
//! Run Process 2: `cargo run --example test_keyring_roundtrip -- verify <account> <expected>`
//! Run Process 3: `cargo run --example test_keyring_roundtrip -- delete <account>`
//! If keyring fell back to an in-memory mock store, Process 2 would fail with NoEntry.

use std::env;
use std::process;

const SERVICE: &str = "com.khanork.tama-noquiz";

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 {
        eprintln!("Usage: test_keyring_roundtrip <write|verify|delete> <account> [value]");
        process::exit(2);
    }

    let action = args[1].as_str();
    let account = args[2].as_str();
    let entry = match keyring::Entry::new(SERVICE, account) {
        Ok(e) => e,
        Err(err) => {
            eprintln!("Failed to open OS keyring entry: {err}");
            process::exit(1);
        }
    };

    match action {
        "write" => {
            let value = args.get(3).map(String::as_str).unwrap_or("");
            if let Err(err) = entry.set_password(value) {
                eprintln!("set_password failed: {err}");
                process::exit(1);
            }
            println!("OK write ({account})");
        }
        "verify" => {
            let expected = args.get(3).map(String::as_str).unwrap_or("");
            match entry.get_password() {
                Ok(actual) if actual == expected => {
                    println!("OK verify ({account}) matched across process boundary");
                }
                Ok(_) => {
                    eprintln!("MISMATCH reading {account} from OS keyring");
                    process::exit(1);
                }
                Err(err) => {
                    eprintln!("get_password failed ({account}): {err}");
                    process::exit(1);
                }
            }
        }
        "delete" => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {
                println!("OK delete ({account})");
            }
            Err(err) => {
                eprintln!("delete_credential failed: {err}");
                process::exit(1);
            }
        },
        other => {
            eprintln!("Unknown action: {other}");
            process::exit(2);
        }
    }
}
