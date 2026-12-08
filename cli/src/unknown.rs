use std::collections::HashSet;

/// Remembers the unknown values that were reported.
#[derive(Debug, Default)]
pub struct UnknownSeen(HashSet<(String, String, String)>);

impl UnknownSeen {
    /// Returns the report message on the first call for these three values.
    pub fn note(&mut self, what: &str, id: &str, value: &str) -> Option<String> {
        if !self.0.insert((what.into(), id.into(), value.into())) {
            return None;
        }

        let message = format!("unknown {what} \"{value}\" for {id}: skipped");
        tracing::warn!("{message}");
        Some(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_reports_each_set_of_values_once() {
        let mut seen = UnknownSeen::default();
        let message = seen.note("file type", "f1", "folder").unwrap();
        for part in ["file type", "f1", "folder"] {
            assert!(message.contains(part), "{message}");
        }

        assert_eq!(seen.note("file type", "f1", "folder"), None);
        assert!(seen.note("file type", "f1", "socket").is_some());
    }
}
