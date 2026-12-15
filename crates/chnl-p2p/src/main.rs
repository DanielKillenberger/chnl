use std::process::ExitCode;

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    if let Some(arg) = args.next() {
        if arg == "--version" || arg == "-V" {
            println!("chnl-p2p {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        eprintln!("chnl-p2p: unexpected argument (all config is passed over stdin)");
        return ExitCode::FAILURE;
    }

    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();

    let code = match chnl_p2p::run_session(stdin, stdout).await {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("chnl-p2p error: {err}");
            1
        }
    };
    // Exit immediately so Tokio runtime drop never blocks on a pending blocking stdin/stdout read.
    std::process::exit(code);
}
