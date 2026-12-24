//! One after the other for all adds that may touch the same memories.
//!
//! "I moved to Lisbon" followed a second later by "no, Porto" must be read in that order, and the
//! second must see what the first stored. Within this program people wait in line, which keeps the
//! order. A row in the database (`turns`) does the same between several copies of the program.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
};

use tokio::sync::{Mutex as Queue, OwnedMutexGuard};
use uuid::Uuid;

use super::MemoryError;

/// How many adds may be under way for one person. The next one is asked to come back in a moment.
const WAITING_MAX: usize = 5;

type Key = (Uuid, String);

#[derive(Default)]
pub struct Turns {
    lines: Mutex<HashMap<Key, Line>>,
}

#[derive(Default)]
struct Line {
    queue: Arc<Queue<()>>,
    waiting: usize,
}

/// A place in the line. Dropping it lets the next one in.
pub struct Place<'a> {
    turns: &'a Turns,
    key: Key,
    turn: Option<OwnedMutexGuard<()>>,
}

impl Turns {
    pub async fn wait(&self, key: Key) -> Result<Place<'_>, MemoryError> {
        let queue = {
            let mut lines = self.lines.lock().unwrap_or_else(PoisonError::into_inner);
            let line = lines.entry(key.clone()).or_default();
            if line.waiting >= WAITING_MAX {
                return Err(MemoryError::Busy("Too many adds are waiting for this one person. Try again in a few seconds"));
            }
            line.waiting += 1;
            line.queue.clone()
        };
        // From here on the place is given back even if the caller stops waiting.
        let mut place = Place { turns: self, key, turn: None };
        place.turn = Some(queue.lock_owned().await);
        Ok(place)
    }
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        self.turn.take();
        let mut lines = self.turns.lines.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(line) = lines.get_mut(&self.key) {
            line.waiting -= 1;
            if line.waiting == 0 {
                lines.remove(&self.key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn waits_in_order_and_leaves_nothing_behind() {
        let turns = Arc::new(Turns::default());
        let key = (Uuid::nil(), "ana".to_owned());
        let first = turns.wait(key.clone()).await.unwrap();
        let order = Arc::new(Mutex::new(Vec::new()));
        let mut others = Vec::new();
        for i in 0..4 {
            let (turns, key, order) = (turns.clone(), key.clone(), order.clone());
            others.push(tokio::spawn(async move {
                let _place = turns.wait(key).await.unwrap();
                order.lock().unwrap().push(i);
            }));
            tokio::task::yield_now().await;
        }
        assert!(matches!(turns.wait(key.clone()).await, Err(MemoryError::Busy(_))));
        assert!(turns.wait((Uuid::nil(), "ben".to_owned())).await.is_ok());
        drop(first);
        for other in others {
            other.await.unwrap();
        }
        assert_eq!(*order.lock().unwrap(), [0, 1, 2, 3]);
        assert!(turns.lines.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn somebody_who_gives_up_does_not_block_the_line() {
        let turns = Turns::default();
        let key = (Uuid::nil(), "ana".to_owned());
        let first = turns.wait(key.clone()).await.unwrap();
        assert!(tokio::time::timeout(std::time::Duration::from_millis(5), turns.wait(key.clone())).await.is_err());
        drop(first);
        assert!(turns.wait(key).await.is_ok());
        assert!(turns.lines.lock().unwrap().is_empty());
    }
}
