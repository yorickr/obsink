//! Line prefixes on stdout that tests and scripts parse.
pub const LISTENING: &str = "listening on ";
const PAIRING_CODE_PREFIX: &str = "pairing code (";
/// Printed by `server/examples/mock_issuer.rs`.
pub const ISSUER: &str = "issuer ";

fn ttl_text(ttl_secs: i64) -> String {
    let (count, unit) = if ttl_secs % 60 == 0 {
        (ttl_secs / 60, "minute")
    } else {
        (ttl_secs, "second")
    };
    let plural = if count == 1 { "" } else { "s" };

    format!("{count} {unit}{plural}")
}

/// The pairing line without the code.
pub fn pairing_code_prefix(ttl_secs: i64) -> String {
    format!("{PAIRING_CODE_PREFIX}valid {}, one use): ", ttl_text(ttl_secs))
}

pub fn parse_pairing_code(line: &str) -> Option<&str> {
    line.strip_prefix(PAIRING_CODE_PREFIX)?
        .rsplit_once(": ")
        .map(|(_, code)| code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_prefix_shows_the_ttl() {
        assert_eq!(pairing_code_prefix(900), "pairing code (valid 15 minutes, one use): ");
        for (ttl, text) in [
            (60, "1 minute"),
            (120, "2 minutes"),
            (90, "90 seconds"),
            (1, "1 second"),
        ] {
            let prefix = pairing_code_prefix(ttl);
            assert!(prefix.contains(&format!("valid {text}, one use)")), "{prefix}");
        }
    }

    #[test]
    fn pairing_code_is_parsed_from_its_line() {
        let line = "pairing code (valid 15 minutes, one use): ABCDE-FGHJK";
        assert_eq!(parse_pairing_code(line), Some("ABCDE-FGHJK"));
        assert_eq!(parse_pairing_code("listening on 127.0.0.1:1"), None);
    }
}
