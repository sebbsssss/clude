//! Turns the model's proposal into changes that are safe to make.
//!
//! The rule behind every branch: a wrong "add" is a harmless extra line, a wrong "replace" or
//! "forget" destroys something true. So anything unclear becomes an add or is dropped, and a memory
//! can only be touched when the model names one that it was really shown.

use std::collections::HashSet;

use jiff::civil::Date;

use super::{
    Known, MemoryError,
    reader::{Action, Proposed},
    text::{gist, length, one_line},
};

pub const MAX_CHANGES: usize = 200;
/// How long the name of what is to be forgotten can be, and how many there can be at once.
const MAX_TOPIC_LENGTH: usize = 200;
const MAX_TOPICS: usize = 20;
pub const MAX_FACT_LENGTH: usize = 1_000;

/// `target` is the place in the list of known memories.
#[derive(Debug, PartialEq)]
pub enum Change {
    Add { memory: String, date: Option<Date> },
    Replace { target: usize, memory: String, date: Option<Date> },
    Forget { target: usize },
}

/// A real calendar day as YYYY-MM-DD, or nothing.
pub fn clean_date(raw: Option<&str>) -> Option<Date> {
    let raw = raw?;
    let digits = |range: std::ops::Range<usize>| raw.as_bytes()[range].iter().all(u8::is_ascii_digit);
    let shaped = raw.len() == 10 && digits(0..4) && digits(5..7) && digits(8..10) && raw.as_bytes()[4] == b'-' && raw.as_bytes()[7] == b'-';
    if !shaped {
        return None;
    }
    raw.parse::<Date>().ok().filter(|date| date.year() >= 1000)
}

/// What the person wants forgotten, in a few words, also where no memory says it. "everything" is meant so.
pub fn topics(proposed: &[Proposed]) -> Vec<String> {
    let mut topics: Vec<String> = Vec::new();
    for p in proposed.iter().filter(|p| p.action == Action::Forget) {
        let topic = one_line(&p.memory, MAX_TOPIC_LENGTH);
        let topic = if gist(&topic) == EVERYTHING { EVERYTHING.into() } else { topic };
        if !topic.is_empty() && !topics.contains(&topic) {
            topics.push(topic);
        }
    }
    topics.truncate(MAX_TOPICS);
    topics
}

/// As the model is told to write it, and as `forget_topics` in the database understands it.
const EVERYTHING: &str = "everything";

pub fn check(proposed: &[Proposed], known: &[Known]) -> Result<Vec<Change>, MemoryError> {
    // Numbers are counted from 1.
    let target_of =
        |p: &Proposed| p.number.and_then(|n| usize::try_from(n).ok()).and_then(|n| n.checked_sub(1)).filter(|&n| n < known.len());

    // What goes is settled first. It no longer counts as known, so a new fact in its place is kept.
    let mut gone = HashSet::new();
    let mut changes = Vec::new();
    for target in proposed.iter().filter(|p| p.action == Action::Forget).filter_map(target_of) {
        if gone.insert(target) {
            changes.push(Change::Forget { target });
        }
    }
    let mut said: HashSet<String> = known.iter().enumerate().filter(|(i, _)| !gone.contains(i)).map(|(_, k)| gist(&k.memory)).collect();
    let mut replaced = HashSet::new();

    for p in proposed.iter().filter(|p| p.action != Action::Forget) {
        let memory = one_line(&p.memory, MAX_FACT_LENGTH);
        if memory.is_empty() {
            continue;
        }
        let date = clean_date(p.date.as_deref());
        let target = target_of(p).filter(|target| {
            p.action == Action::Replace
                // A text longer than a fact was stored word for word by the customer. Never write over it.
                && length(&known[*target].memory) <= MAX_FACT_LENGTH
                && !gone.contains(target)
                && !replaced.contains(target)
        });
        if let Some(target) = target {
            // Same words again: nothing to do, unless the day became known.
            let old = &known[target];
            if gist(&memory) == gist(&old.memory) && (date.is_none() || date == old.event_date) {
                continue;
            }
            replaced.insert(target);
            said.insert(gist(&memory));
            changes.push(Change::Replace { target, memory, date });
        } else if said.insert(gist(&memory)) {
            changes.push(Change::Add { memory, date });
        }
    }
    if changes.len() > MAX_CHANGES {
        return Err(MemoryError::TooLong("Too many facts for one call. Split the conversation into smaller parts"));
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use jiff::civil::date;
    use uuid::Uuid;

    use super::*;

    fn known(texts: &[&str]) -> Vec<Known> {
        texts.iter().map(|t| Known { id: Uuid::new_v4(), memory: (*t).to_owned(), event_date: None }).collect()
    }

    fn p(action: Action, number: Option<i64>, memory: &str, date: Option<&str>) -> Proposed {
        Proposed { action, number, memory: memory.to_owned(), date: date.map(str::to_owned) }
    }

    fn add(memory: &str) -> Change {
        Change::Add { memory: memory.to_owned(), date: None }
    }

    fn replace(target: usize, memory: &str) -> Change {
        Change::Replace { target, memory: memory.to_owned(), date: None }
    }

    #[test]
    fn adds_replaces_and_forgets_what_was_named() {
        let changes = check(
            &[
                p(Action::Add, None, "Likes tea", None),
                p(Action::Replace, Some(1), "Lives in Porto", Some("2026-11-02")),
                p(Action::Forget, Some(2), "", None),
            ],
            &known(&["Lives in Lisbon", "Has a dog"]),
        )
        .unwrap();
        assert_eq!(
            changes,
            [
                Change::Forget { target: 1 },
                add("Likes tea"),
                Change::Replace { target: 0, memory: "Lives in Porto".into(), date: Some(date(2026, 11, 2)) },
            ]
        );
    }

    #[test]
    fn a_number_that_was_never_shown_destroys_nothing() {
        let known = known(&["Lives in Lisbon"]);
        for number in [None, Some(0), Some(2), Some(-1), Some(i64::MAX)] {
            assert_eq!(check(&[p(Action::Replace, number, "Lives in Porto", None)], &known).unwrap(), [add("Lives in Porto")]);
            assert_eq!(check(&[p(Action::Forget, number, "", None)], &known).unwrap(), []);
        }
    }

    #[test]
    fn a_memory_is_changed_once() {
        let known = known(&["Lives in Lisbon"]);
        let twice = [p(Action::Replace, Some(1), "Lives in Porto", None), p(Action::Replace, Some(1), "Works in Porto", None)];
        assert_eq!(check(&twice, &known).unwrap(), [replace(0, "Lives in Porto"), add("Works in Porto")]);
        let both = [p(Action::Replace, Some(1), "Lives in Porto", None), p(Action::Forget, Some(1), "", None)];
        assert_eq!(check(&both, &known).unwrap(), [Change::Forget { target: 0 }, add("Lives in Porto")]);
        let forget_twice = [p(Action::Forget, Some(1), "", None), p(Action::Forget, Some(1), "", None)];
        assert_eq!(check(&forget_twice, &known).unwrap(), [Change::Forget { target: 0 }]);
    }

    #[test]
    fn what_is_known_is_not_stored_again() {
        let known = known(&["Lives in Lisbon."]);
        assert_eq!(check(&[p(Action::Add, None, "lives in  LISBON", None)], &known).unwrap(), []);
        assert_eq!(check(&[p(Action::Replace, Some(1), "Lives in Lisbon", None)], &known).unwrap(), []);
        assert_eq!(
            check(&[p(Action::Replace, Some(1), "Lives in Lisbon", Some("2020-01-31"))], &known).unwrap(),
            [Change::Replace { target: 0, memory: "Lives in Lisbon".into(), date: Some(date(2020, 1, 31)) }]
        );
        assert_eq!(
            check(&[p(Action::Forget, Some(1), "", None), p(Action::Add, None, "Lives in Lisbon", None)], &known).unwrap(),
            [Change::Forget { target: 0 }, add("Lives in Lisbon")]
        );
    }

    #[test]
    fn a_text_stored_word_for_word_is_never_written_over() {
        let long = "x".repeat(MAX_FACT_LENGTH + 1);
        assert_eq!(check(&[p(Action::Replace, Some(1), "Short", None)], &known(&[&long])).unwrap(), [add("Short")]);
    }

    #[test]
    fn what_is_to_be_forgotten_is_named_once() {
        let proposed = [
            p(Action::Forget, Some(1), "Trip to  Rome", None),
            p(Action::Forget, None, "Trip to Rome", None),
            p(Action::Forget, Some(2), " ", None),
            p(Action::Add, None, "Likes tea", None),
            p(Action::Forget, None, "Everything.", None),
        ];
        assert_eq!(topics(&proposed), ["Trip to Rome", "everything"]);
        let many: Vec<_> = (0..50).map(|i| p(Action::Forget, None, &format!("Topic {i}"), None)).collect();
        assert_eq!(topics(&many).len(), MAX_TOPICS);
    }

    #[test]
    fn dates_have_to_be_real() {
        assert_eq!(clean_date(Some("2024-02-29")), Some(date(2024, 2, 29)));
        for wrong in ["2023-02-29", "2024-2-9", "soon", "", "0999-01-01", "2024-13-01", "2024-01-01T", "２０２４-01-01"] {
            assert_eq!(clean_date(Some(wrong)), None, "{wrong}");
        }
    }

    #[test]
    fn too_many_at_once_is_an_error() {
        let many: Vec<_> = (0..=MAX_CHANGES).map(|i| p(Action::Add, None, &format!("Fact {i}"), None)).collect();
        assert!(matches!(check(&many, &[]), Err(MemoryError::TooLong(_))));
        assert_eq!(check(&many[1..], &[]).unwrap().len(), MAX_CHANGES);
    }
}
