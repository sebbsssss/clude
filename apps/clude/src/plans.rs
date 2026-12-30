//! What each plan costs and includes. `plans.json` is read by the server and by the pages, so they
//! cannot disagree.
//!
//! The allowance of a customer is copied into the database when their plan starts, so a change
//! reaches new customers only. Prices must match Stripe: `clude stripe-setup` creates them from this.

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

/// What an add may cost us, in millionths of a dollar, on average over a month: reading the conversation, and
/// making what is kept of it searchable. About 2,500 characters cost that much when a lot is known about the
/// person already. More than that counts as more than one add, see `count_add` in the database.
pub const PER_ADD: i64 = 600;
/// The same for a search, which is a question of about 300 characters. See `count_search`.
pub const PER_SEARCH: i64 = 8;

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
        }
    }

    /// Whoever uses up everything a plan includes, month after month, must not cost more than they pay.
    #[test]
    fn no_plan_costs_more_than_it_brings_in() {
        for plan in PLANS.iter().filter(|plan| plan.is_paid()) {
            let price = plan.monthly_usd as f64;
            let each = |count: i32, cost: f64| f64::from(count) * cost / 1e6;
            // For the payment, with a card from abroad and in another currency.
            let payment = price * 0.066 + 0.39;
            // Wherever something is added, that is what the servers cost while they wait for the models: one with
            // 2 GB at Vercel in Sydney. With 4 GB it is twice as much.
            let chat = plan.chat_usd * 1.1;
            // One add in twenty may be lost on our side, see `give_back` in the database.
            let adds = each(plan.adds, PER_ADD as f64 * 1.05 + 50.0);
            let searches = each(plan.searches, PER_SEARCH as f64 + 8.0);
            // Memories as long as they may be, and as many passages: 21 KB for both, at 0.125 dollars for a GB.
            let storage = each(plan.memories, 21e3 / 1e9 * 0.125 * 1e6);
            // One each night, see `memory::dreams`.
            let dreams = 0.07;
            let most = payment + chat + adds + searches + storage + dreams;
            println!("{}: at most {most:.2} of {price:.2} dollars", plan.name);
            // Whoever changes to a bigger plan in the middle of a month pays the difference for the rest of it, and
            // gets the same part of what it has more, see `allowance`. Only the fixed part of the fee is due again.
            assert!(most + 0.39 < price, "{} may cost {most:.2} dollars", plan.name);
        }
    }
}
