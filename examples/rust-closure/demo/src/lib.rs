//! Benign fixed demo crate for FVA compiler-derived closure capture.
//! It is compiled only to metadata and dep-info. It has no build script,
//! no external crates and no procedural macros.

mod hidden;

/// Data table embedded at compile time. Tracked by dep-info.
const TABLE: &str = include_str!("../data/table.txt");

/// Optional build profile label. Tracked as an environment dependency.
pub const PROFILE: Option<&str> = option_env!("FVA_DEMO_PROFILE");

/// Returns the value clamped to a bound defined in a private module.
pub fn clamp(value: u32) -> u32 {
    if value > hidden::LIMIT {
        hidden::LIMIT
    } else {
        value
    }
}

/// Number of non-empty lines in the embedded table.
pub fn table_rows() -> usize {
    TABLE.lines().filter(|line| !line.trim().is_empty()).count()
}
