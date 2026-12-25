//! So many at once, and fewer for one account. Whoever asks for a lot waits for themselves, not in
//! front of everybody else.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError, Weak},
    time::Duration,
};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

pub struct Slots {
    all: Arc<Semaphore>,
    each: usize,
    /// Those who have one or are waiting for one.
    accounts: Mutex<HashMap<Uuid, Weak<Semaphore>>>,
}

/// Free for the next one when it is dropped.
pub struct Slot {
    _of_the_account: OwnedSemaphorePermit,
    _of_all: OwnedSemaphorePermit,
}

impl Slots {
    pub fn new(all: usize, each: usize) -> Self {
        Self { all: Arc::new(Semaphore::new(all)), each, accounts: Mutex::default() }
    }

    /// None when there was no place for that long.
    pub async fn take(&self, account: Uuid, patience: Duration) -> Option<Slot> {
        let line = self.line_of(account);
        let place = async {
            let of_the_account = line.acquire_owned().await.ok()?;
            let of_all = self.all.clone().acquire_owned().await.ok()?;
            Some(Slot { _of_the_account: of_the_account, _of_all: of_all })
        };
        tokio::time::timeout(patience, place).await.ok()?
    }

    fn line_of(&self, account: Uuid) -> Arc<Semaphore> {
        let mut accounts = self.accounts.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(line) = accounts.get(&account).and_then(Weak::upgrade) {
            return line;
        }
        accounts.retain(|_, line| line.strong_count() > 0);
        let line = Arc::new(Semaphore::new(self.each));
        accounts.insert(account, Arc::downgrade(&line));
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn one_account_cannot_take_all_places() {
        let (slots, now) = (Slots::new(3, 2), Duration::from_millis(5));
        let (ana, ben, mia) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let (first, second) = (slots.take(ana, now).await.unwrap(), slots.take(ana, now).await.unwrap());
        assert!(slots.take(ana, now).await.is_none());
        let third = slots.take(ben, now).await.unwrap();
        assert!(slots.take(mia, now).await.is_none(), "all are taken");
        drop(first);
        drop(slots.take(mia, now).await.unwrap());
        drop((second, third));
        assert!(slots.take(ana, now).await.is_some());
        assert_eq!(slots.accounts.lock().unwrap().len(), 1, "nobody is remembered");
        assert_eq!(slots.all.available_permits(), 3);
    }

    #[tokio::test]
    async fn whoever_waits_gets_the_next_place() {
        let slots = Arc::new(Slots::new(1, 1));
        let account = Uuid::nil();
        let first = slots.take(account, Duration::ZERO).await.unwrap();
        let next = tokio::spawn({
            let slots = slots.clone();
            async move { slots.take(account, Duration::from_secs(5)).await.is_some() }
        });
        tokio::task::yield_now().await;
        drop(first);
        assert!(next.await.unwrap());
    }
}
