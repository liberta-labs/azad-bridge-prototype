use sp1_build::{build_program_with_args, BuildArgs};

fn main() {
    // A GPU machine that only proves reads the programs from files that another machine built, so
    // its proofs are of the same programs, and builds none itself.
    println!("cargo:rerun-if-env-changed=CIRCUIT_CHECK_NO_PROGRAMS");
    if std::env::var_os("CIRCUIT_CHECK_NO_PROGRAMS").is_some() {
        return;
    }
    build_program_with_args("../program", Default::default());
    build_program_with_args("../costs", Default::default());
    build_program_with_args("../claim", Default::default());
    // The reduced proof program is built with the testnet4 run's deposit unit when this crate is, so
    // the host tools run the program their own checks match.
    let withdrawal = if std::env::var_os("CARGO_FEATURE_TESTNET4_RUN").is_some() {
        BuildArgs { features: vec!["testnet4-run".into()], ..Default::default() }
    } else {
        Default::default()
    };
    build_program_with_args("../withdrawal", withdrawal);
}
