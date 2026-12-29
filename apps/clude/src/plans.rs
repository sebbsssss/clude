//! What each plan costs and includes. `plans.json` is read by the server and by the pages, so they
//! cannot disagree.
//!
//! The allowance of a customer is copied into the database when their plan starts, so a change
//! reaches new customers only. Prices must match Stripe: `clude stripe-setup` creates them from this.

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

/// What reading conversations may cost us per add, in millionths of a dollar, on average over a month. With
/// ordinary conversations it is about half of that. See `count_reading` in the database.
pub const PER_ADD: i64 = 800;

pub static PLANS: LazyLock<Vec<Plan>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../plans.json")).expect("plans.json is checked by a test"));

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub id: String,
    pub name: String,
    pub monthly_usd: i64,
    /// What the chat may cost us in a month. People see it in percent.
    #[serde(skip_serializing)]
    pub chat_usd: f64,
    /// Where a new chat starts, see `models::CHAT`. People can choose another one.
    pub first_model: String,
    pub adds: i32,
    pub searches: i32,
    pub memories: i32,
}

impl Plan {
    /// In millionths of a dollar, as the database counts.
    pub fn chat_budget(&self) -> i64 {
        (self.chat_usd * 1_000_000.0).round() as i64
    }

    pub fn is_paid(&self) -> bool {
        self.monthly_usd > 0
    }
}

pub fn free() -> &'static Plan {
    &PLANS[0]
}

pub fn find(id: &str) -> Option<&'static Plan> {
    PLANS.iter().find(|p| p.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models;

    #[test]
    fn plans_make_sense() {
        assert_eq!(free().id, "free");
        assert!(!free().is_paid());
        let first = |plan: &Plan| models::chat(&plan.first_model).expect("a model on offer").name;
        assert_eq!(PLANS.iter().map(first).collect::<Vec<_>>(), ["Haiku 5.5", "Opus 5.6", "Opus 5.6"]);
        for pair in PLANS.windows(2) {
            let (small, big) = (&pair[0], &pair[1]);
            assert!(big.is_paid() && big.monthly_usd > small.monthly_usd);
            assert!(big.adds > small.adds && big.searches > small.searches && big.memories > small.memories);
            assert!(big.chat_budget() > small.chat_budget());
            // The chat alone must never cost more than what the plan brings in.
            assert!(big.chat_usd < big.monthly_usd as f64 / 2.0);
        }
    }
}
