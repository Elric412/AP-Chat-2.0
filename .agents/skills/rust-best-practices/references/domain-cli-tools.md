# Domain: CLI Tools

The defaults that make a CLI feel professional and that your future self won't hate.

## Stack picks

| Need | Default |
|---|---|
| Argument parsing | `clap` v4 with derive macros |
| Error type at the binary edge | `anyhow::Result` with `.context()` |
| Logging | `tracing` + `tracing-subscriber` (env-filter) |
| Progress bars / spinners | `indicatif` |
| Colored output | `owo-colors` (zero-config) or `nu-ansi-term` |
| Terminal detection | `is-terminal` (avoid coloring when piped) |
| Config files | `figment` for layered config; `directories` for OS-aware paths |
| Interactive prompts | `dialoguer` |
| Tables | `comfy-table` or `tabled` |
| Subcommand-heavy CLIs | `clap` with `#[command(subcommand)]` |

## Skeleton

```rust
use anyhow::{Context, Result};
use clap::Parser;
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(name = "myapp", version, about = "what this does")]
struct Cli {
    /// Path to the config file
    #[arg(short, long, default_value = "config.toml")]
    config: PathBuf,

    /// Verbosity (-v, -vv, -vvv)
    #[arg(short, long, action = clap::ArgAction::Count)]
    verbose: u8,

    #[command(subcommand)]
    command: Command,
}

#[derive(clap::Subcommand, Debug)]
enum Command {
    /// Process the input file
    Run { input: PathBuf },
    /// Show stats
    Stats,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    init_logging(cli.verbose);

    match cli.command {
        Command::Run { input } => run(&cli.config, &input).context("running"),
        Command::Stats => stats(&cli.config).context("computing stats"),
    }
}

fn init_logging(verbosity: u8) {
    let level = match verbosity {
        0 => "warn",
        1 => "info",
        2 => "debug",
        _ => "trace",
    };
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| level.into()))
        .with_target(false)
        .with_writer(std::io::stderr)   // logs to stderr, output to stdout
        .compact()
        .init();
}
```

## Exit codes

Distinguish three cases:

```rust
fn main() {
    match real_main() {
        Ok(()) => std::process::exit(0),
        Err(e) => {
            // Try to recognize a user error.
            if let Some(user_err) = e.downcast_ref::<UserError>() {
                eprintln!("error: {}", user_err);
                std::process::exit(1);   // "user did something wrong"
            } else {
                eprintln!("internal error: {:#}", e);
                eprintln!();
                eprintln!("This is a bug. Please report it at https://...");
                std::process::exit(2);   // "tool itself broke"
            }
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum UserError {
    #[error("input file not found: {0}")]
    InputNotFound(PathBuf),
    #[error("invalid value for --threads: {0}")]
    InvalidThreads(String),
}
```

The convention: 0 = success, 1 = user error, 2 = tool error. Some standards use 64–78 for specific failures (`sysexits.h`).

## Stdout vs. stderr

- **Stdout**: the actual output the user wants to consume (or pipe to another tool).
- **Stderr**: progress, logs, errors, status messages.

A well-behaved CLI runs cleanly in `myapp | grep foo` because logs aren't intermixed with output.

## Detecting non-interactive use

```rust
use is_terminal::IsTerminal;

let use_color = std::io::stdout().is_terminal();
let progress = std::io::stderr().is_terminal();
```

When the user pipes you, drop the colors and the progress bars. They're noise in a pipeline.

`indicatif` does this by default with `ProgressBar::new(...).with_finish(ProgressFinish::AndClear)` and detection of TTY.

## Configuration loading

Three layers, in order of precedence (highest wins):

1. CLI flags.
2. Environment variables (`MYAPP_*`).
3. Config file.
4. Built-in defaults.

```rust
use figment::{Figment, providers::{Format, Toml, Env, Serialized}};

#[derive(serde::Deserialize, serde::Serialize, Default)]
struct Config {
    threads: usize,
    output_dir: PathBuf,
}

let config: Config = Figment::new()
    .merge(Serialized::defaults(Config::default()))
    .merge(Toml::file(&cli.config))
    .merge(Env::prefixed("MYAPP_"))
    .extract()?;
```

Use `directories` for OS-appropriate config locations:

```rust
use directories::ProjectDirs;
let dirs = ProjectDirs::from("com", "Acme", "MyApp").expect("home dir");
let config_path = dirs.config_dir().join("config.toml");  // ~/.config/MyApp on Linux
```

## Progress bars

```rust
use indicatif::{ProgressBar, ProgressStyle};

let pb = ProgressBar::new(items.len() as u64);
pb.set_style(ProgressStyle::with_template("{bar:40} {pos}/{len} {msg}").unwrap());

for item in items {
    pb.set_message(format!("processing {}", item.name));
    process(&item)?;
    pb.inc(1);
}
pb.finish_with_message("done");
```

For multiple bars: `MultiProgress` and one `ProgressBar` per task.

## Long-running CLIs — handle Ctrl-C

```rust
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

let cancelled = Arc::new(AtomicBool::new(false));
{
    let cancelled = Arc::clone(&cancelled);
    ctrlc::set_handler(move || {
        cancelled.store(true, Ordering::SeqCst);
    })?;
}

for item in items {
    if cancelled.load(Ordering::Relaxed) {
        eprintln!("cancelled by user");
        return Ok(());
    }
    process(&item)?;
}
```

For async CLIs, `tokio::signal::ctrl_c().await` integrated into `select!` is cleaner.

## Friendly error messages

The user just wants to know what to do. Compare:

```
error: ParseIntError { kind: InvalidDigit }
```

vs.

```
error: --port expects a number; got "abc"
        ^
help: try --port 8080
```

`clap` gives you the second form for free if you write good `#[arg(...)]` attributes. For your own validation, mirror the style:

```rust
fn parse_threads(s: &str) -> Result<usize, String> {
    s.parse().map_err(|_| format!("must be a positive integer; got {:?}", s))
}

#[arg(long, value_parser = parse_threads, default_value = "4")]
threads: usize,
```

## Testing CLIs

`assert_cmd` and `predicates` for end-to-end testing:

```rust
use assert_cmd::Command;
use predicates::prelude::*;

#[test]
fn fails_when_input_missing() {
    Command::cargo_bin("myapp").unwrap()
        .arg("run").arg("/nonexistent/file")
        .assert()
        .failure()
        .code(1)
        .stderr(predicate::str::contains("input file not found"));
}
```

For snapshot testing of human-readable output: `insta`.

## Subcommands as separate functions

Each subcommand goes in its own function (and ideally its own module) with the parsed args struct. The main `match` is just dispatch.

```rust
mod commands {
    pub mod run;
    pub mod stats;
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    init_logging(cli.verbose);
    match cli.command {
        Command::Run(args) => commands::run::execute(args),
        Command::Stats(args) => commands::stats::execute(args),
    }
}
```

This keeps `main.rs` small and lets each subcommand have its own integration tests.

## The "wow" details that make a CLI feel polished

- `--version` works (clap gives you this for free with `#[command(version)]`).
- Tab completion: `clap_complete` generates shell completion scripts.
- Man pages: `clap_mangen` generates them at build time.
- Helpful error messages with suggestions: clap does this for typos in subcommands ("did you mean `run`?").
- A `--no-color` flag and respecting `NO_COLOR` env var.
- Progress bars that disappear when piped.
- Output formats: `--format json` for machine-readable, default to human-readable.
- Don't print to stderr in the success path. Quiet success is a feature.
