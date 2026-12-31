//! Every package this crate builds with that Argo's own lock file names is at a version Argo's lock
//! names. An operator and a checker built with other versions could garble different bytes from
//! one seed (SPEC.md section 12, stage 2). The same holds for the program that rebuilds a circuit
//! inside the prover, which is the checker a contract trusts.

use std::collections::{BTreeMap, BTreeSet};

/// The versions of each package in a lock file.
fn versions(lock: &str) -> BTreeMap<&str, BTreeSet<&str>> {
    let mut found: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for package in lock.split("[[package]]").skip(1) {
        let field = |key: &str| {
            package.lines().find_map(|line| line.strip_prefix(key)?.strip_prefix(" = \"")?.strip_suffix('"'))
        };
        if let (Some(name), Some(version)) = (field("name"), field("version")) {
            found.entry(name).or_default().insert(version);
        }
    }
    found
}

fn argos_lock() -> String {
    std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../vendor/argo/Cargo.lock")).unwrap()
}

/// The versions Cargo may put in place of one another: those with the same first number that is
/// not zero. A requirement of Argo's code is never met by a version of another such line.
fn line(version: &str) -> Vec<&str> {
    let parts: Vec<&str> = version.split('.').collect();
    let significant = parts.iter().position(|part| *part != "0").map_or(parts.len(), |at| at + 1);
    parts[..significant.min(parts.len())].to_vec()
}

#[test]
fn every_package_argos_lock_names_is_at_a_version_it_names() {
    let argos = argos_lock();
    let (ours, argos) = (versions(include_str!("../Cargo.lock")), versions(&argos));
    let differ: Vec<_> =
        ours.iter().filter(|(name, here)| argos.get(*name).is_some_and(|there| !here.is_subset(there))).collect();
    assert!(differ.is_empty(), "packages at versions Argo's lock does not name: {differ:?}");
    for package in ["argo", "ark-ff", "ark-ec", "ark-bn254", "ark-serialize", "rand_chacha", "aes", "blake3"] {
        assert!(ours.contains_key(package) && argos.contains_key(package), "{package}");
    }
}

#[test]
fn the_provers_program_builds_argos_packages_at_argos_versions() {
    // The prover's own packages bring versions of some packages that no requirement of Argo's code
    // can be met by, such as an earlier line of a package Argo uses a later line of. Those are let
    // be. Every other version of a package Argo's lock names has to be one it names.
    let argos = argos_lock();
    let (ours, argos) = (versions(include_str!("../../circuit-check/program/Cargo.lock")), versions(&argos));
    let differ: Vec<_> = ours
        .iter()
        .filter_map(|(name, here)| {
            let there = argos.get(name)?;
            let lines: BTreeSet<_> = there.iter().map(|version| line(version)).collect();
            let moved: Vec<_> = here.iter().filter(|version| !there.contains(*version) && lines.contains(&line(version))).collect();
            (!moved.is_empty()).then_some((name, moved))
        })
        .collect();
    assert!(differ.is_empty(), "packages at versions Argo's lock does not name: {differ:?}");
    for package in ["argo", "ark-ff", "ark-ec", "ark-bn254", "ark-serialize", "rand_chacha", "aes", "blake3"] {
        assert_eq!(ours.get(package), argos.get(package), "{package}");
    }
}

#[test]
fn versions_of_one_line_are_those_that_share_the_first_number_that_is_not_zero() {
    assert_eq!(line("1.0.22"), line("1.4.0"));
    assert_ne!(line("0.12.1"), line("0.14.0"));
    assert_ne!(line("0.3.3"), line("0.4.6"));
    assert_eq!(line("0.4.6"), line("0.4.8"));
    assert_ne!(line("0.0.3"), line("0.0.4"));
    assert_ne!(line("1.0.0"), line("2.1.0"));
}
