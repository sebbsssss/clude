//! Paid plans through Stripe.
//!
//! Stripe knows who has paid, we only copy it. Its notices can come late, twice or in the wrong order,
//! so none of them is believed: each one makes us ask Stripe how things stand right now. The products,
//! the prices and the page for customers are made by `clude stripe-setup`, see `setup.rs`.

pub mod setup;
pub mod stripe;

use axum::http::StatusCode;
use jiff::Timestamp;
use serde_json::Value;
use tokio_postgres::Row;
use uuid::Uuid;

use self::stripe::{Checkout, Form, List, Named, Price, Stripe, StripeError, Subscription};
use crate::{
    config::{self, Tax},
    db::Db,
    error::{ApiError, Result},
    params,
    plans::{self, Plan},
};

/// Who may use a plan.
const ENTITLED: &[&str] = &["active", "trialing", FAILING];
/// A payment failed, and Stripe is still trying again.
const FAILING: &str = "past_due";

pub struct Billing {
    pub stripe: Stripe,
    db: Db,
    webhook_secret: Option<String>,
    tax: Tax,
    /// Where people come back to.
    settings_page: String,
}

/// What we know about somebody who pays.
#[derive(Debug, Clone)]
struct Customer {
    account: Uuid,
    id: String,
    plan: String,
    allowance: Allowance,
    subscription: Option<String>,
    status: Option<String>,
    ends_at: Option<Timestamp>,
    version: i32,
}

/// What somebody pays for.
struct Current<'a> {
    plan: &'static str,
    subscription: &'a Subscription,
    /// The month has begun, but the payment for it does not work.
    is_unpaid: bool,
}

/// Of one month.
#[derive(Debug, Clone, PartialEq)]
struct Allowance {
    adds: i32,
    searches: i32,
    chat: i64,
}

impl Allowance {
    const ANY: Self = Self { adds: i32::MAX, searches: i32::MAX, chat: i64::MAX };

    fn of(plan: &Plan) -> Self {
        Self { adds: plan.adds, searches: plan.searches, chat: plan.chat_budget() }
    }
}

/// What nobody has paid for in this month, see `allowance` in the database.
#[derive(Debug, PartialEq)]
struct Unpaid {
    /// What was missing until now is still missing.
    as_before: bool,
    /// And so is what the plan has more than this …
    above: Allowance,
    /// … for the whole month, or only for the part of it that is over.
    whole_month: bool,
}

impl From<StripeError> for ApiError {
    fn from(error: StripeError) -> Self {
        tracing::error!(%error, status = error.status, "Stripe did not do what we asked");
        Self::unavailable("The payment service does not answer. Try again in a moment")
    }
}

impl Billing {
    pub fn new(http: reqwest::Client, db: Db, settings: &config::Stripe, site: &str) -> Self {
        Self {
            stripe: Stripe::new(http, settings),
            db,
            webhook_secret: settings.webhook_secret.clone(),
            tax: settings.tax,
            settings_page: format!("{site}/app/settings"),
        }
    }

    // ── Paying ───────────────────────────────────────────────────────────────────────────────────

    /// The page where this account pays for `plan`, or changes the plan it already pays for.
    pub async fn checkout(&self, account: Uuid, plan: &Plan) -> Result<String> {
        let customer = match self.customer_of(account).await? {
            Some(id) if self.is_there(&id).await? => id,
            gone => self.new_customer(account, gone).await?,
        };
        if self.has_subscription(&customer).await? {
            return self.portal_of(&customer).await;
        }
        let key = stripe::lookup_key(&plan.id);
        let prices: List<Price> =
            self.stripe.get("prices", vec![("lookup_keys[]", key), ("active", "true".into()), ("limit", "1".into())]).await?;
        let Some(price) = prices.data.first() else {
            tracing::error!(plan = plan.id, "Stripe has no price for this plan. Run: clude stripe-setup");
            return Err(ApiError::not_set_up("This plan cannot be bought yet"));
        };

        let mut form: Form = vec![
            ("mode", "subscription".into()),
            ("customer", customer.clone()),
            ("client_reference_id", account.to_string()),
            ("line_items[0][price]", price.id.clone()),
            ("line_items[0][quantity]", "1".into()),
            ("success_url", format!("{}?paid", self.settings_page)),
            ("cancel_url", format!("{}?plan={}", self.settings_page, plan.id)),
        ];
        match self.tax {
            Tax::None => {}
            Tax::Managed => form.push(("managed_payments[enabled]", "true".into())),
            Tax::Automatic => form.extend([
                ("automatic_tax[enabled]", "true".into()),
                ("customer_update[address]", "auto".into()),
                ("customer_update[name]", "auto".into()),
                ("tax_id_collection[enabled]", "true".into()),
            ]),
        }
        let ours: Checkout = self.stripe.post("checkout/sessions", form).await?;

        // One open payment page per customer. With two, somebody could pay for two subscriptions. We look
        // only now that ours is open: of two clicks at the same moment, at least one then sees both pages.
        let open = vec![("customer", customer.clone()), ("status", "open".into()), ("limit", "100".into())];
        let mut pages = self.stripe.get::<List<Checkout>>("checkout/sessions", open).await?.data;
        pages.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| b.id.cmp(&a.id)));
        let mut pages = pages.into_iter();
        let newest = pages.next().unwrap_or(ours);
        for older in pages {
            self.close(&older.id).await?;
        }
        if self.has_subscription(&customer).await? {
            // One of the older pages was paid in the meantime.
            self.close(&newest.id).await?;
            return self.portal_of(&customer).await;
        }
        newest.url.ok_or_else(|| ApiError::unavailable("The payment service gave no page. Try again in a moment"))
    }

    /// Nobody can pay on this page any more, unless they already have.
    async fn close(&self, page: &str) -> Result<()> {
        let Err(error) = self.stripe.post::<Checkout>(&format!("checkout/sessions/{page}/expire"), vec![]).await else {
            return Ok(());
        };
        // Another click may have closed it first, or it was paid at this very moment.
        let now: Checkout = self.stripe.get(&format!("checkout/sessions/{page}"), vec![]).await?;
        if now.status.as_deref() == Some("open") { Err(error.into()) } else { Ok(()) }
    }

    /// Stripe's own page for invoices, cards, changing the plan and cancelling.
    pub async fn portal(&self, account: Uuid) -> Result<String> {
        match self.customer_of(account).await? {
            Some(customer) if self.is_there(&customer).await? => self.portal_of(&customer).await,
            _ => Err(ApiError::new(StatusCode::CONFLICT, "no_subscription", "There is no paid plan yet")),
        }
    }

    async fn portal_of(&self, customer: &str) -> Result<String> {
        let mut form: Form = vec![("customer", customer.to_owned()), ("return_url", format!("{}?changed", self.settings_page))];
        if let Some(ours) = self.portal_settings().await? {
            form.push(("configuration", ours));
        }
        #[derive(serde::Deserialize)]
        struct Page {
            url: String,
        }
        Ok(self.stripe.post::<Page>("billing_portal/sessions", form).await?.url)
    }

    async fn portal_settings(&self) -> stripe::Result<Option<String>> {
        let all: List<Named> =
            self.stripe.get("billing_portal/configurations", vec![("active", "true".into()), ("limit", "100".into())]).await?;
        Ok(all.data.into_iter().find(|it| it.metadata.contains_key(stripe::PORTAL)).map(|it| it.id))
    }

    async fn customer_of(&self, account: Uuid) -> Result<Option<String>> {
        let row = self.db.row("SELECT stripe_customer_id FROM clude.accounts WHERE id = $1", params![account]).await?;
        Ok(row.and_then(|row| row.get(0)))
    }

    /// false when somebody has deleted them at Stripe, or when we use another account there now.
    async fn is_there(&self, customer: &str) -> stripe::Result<bool> {
        #[derive(serde::Deserialize)]
        struct Known {
            #[serde(default)]
            deleted: bool,
        }
        match self.stripe.get::<Known>(&format!("customers/{customer}"), vec![]).await {
            Ok(known) => Ok(!known.deleted),
            Err(error) if error.is_missing() => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// `gone`: who they were at Stripe before.
    async fn new_customer(&self, account: Uuid, gone: Option<String>) -> Result<String> {
        // Two clicks at once give one customer.
        let form = vec![("metadata[account_id]", account.to_string())];
        let once = format!("clude-customer-{account}-{}", gone.as_deref().unwrap_or("first"));
        let customer: Named = self.stripe.post_once("customers", form, once).await?;
        let row = self
            .db
            .row(
                "UPDATE clude.accounts
                    SET stripe_customer_id = CASE WHEN stripe_customer_id IS NOT DISTINCT FROM $3 THEN $2 ELSE stripe_customer_id END
                  WHERE id = $1 RETURNING stripe_customer_id",
                params![account, customer.id, gone],
            )
            .await?;
        row.map(|row| row.get(0)).ok_or_else(|| ApiError::not_found("This account no longer exists"))
    }

    async fn subscriptions(&self, customer: &str) -> stripe::Result<Vec<Subscription>> {
        let query = vec![
            ("customer", customer.to_owned()),
            ("status", "all".into()),
            ("limit", "100".into()),
            ("expand[]", "data.latest_invoice".into()),
        ];
        match self.stripe.get::<List<Subscription>>("subscriptions", query).await {
            Ok(list) => Ok(list.data),
            // Deleted at Stripe, and with them what they paid for.
            Err(error) if error.is_missing() => Ok(vec![]),
            Err(error) => Err(error),
        }
    }

    /// Whether nobody should buy a second one. One that is "unpaid" works again once its invoice is paid.
    async fn has_subscription(&self, customer: &str) -> stripe::Result<bool> {
        let running = |it: &Subscription| ENTITLED.contains(&&*it.status) || it.status == "unpaid";
        Ok(self.subscriptions(customer).await?.iter().any(|it| running(it) && plan_of(it).is_some()))
    }

    /// Ends what somebody pays for, and lets Stripe forget who they are. Invoices stay, as the law wants.
    pub async fn forget(&self, account: Uuid) -> Result<()> {
        let Some(customer) = self.customer_of(account).await? else { return Ok(()) };
        match self.stripe.delete(&format!("customers/{customer}")).await {
            Err(error) if !error.is_missing() => Err(error.into()),
            _ => Ok(()),
        }
    }

    // ── What Stripe says ─────────────────────────────────────────────────────────────────────────

    /// Checks that a notice really comes from Stripe and brings the account it is about up to date.
    pub async fn notice(&self, body: &[u8], signature: &str) -> Result<()> {
        let secret = self.webhook_secret.as_deref().ok_or_else(|| ApiError::not_set_up("STRIPE_WEBHOOK_SECRET is not set"))?;
        if !stripe::is_signed(body, signature, secret) {
            return Err(ApiError::refused("The signature is not valid"));
        }
        let event: Value = serde_json::from_slice(body).map_err(|_| ApiError::refused("The body is not valid JSON"))?;
        if !event["type"].as_str().is_some_and(|kind| stripe::NOTICES.contains(&kind)) {
            return Ok(());
        }
        let customer = &event["data"]["object"]["customer"];
        match customer.as_str().or_else(|| customer["id"].as_str()) {
            Some(customer) => self.copy(customer).await,
            None => Ok(()),
        }
    }

    /// For somebody who comes back from paying before the notice has arrived.
    pub async fn refresh(&self, account: Uuid) -> Result<()> {
        match self.customer_of(account).await? {
            Some(customer) => self.copy(&customer).await,
            None => Ok(()),
        }
    }

    /// Gives an account the plan that Stripe says is paid for, or the free one.
    async fn copy(&self, customer: &str) -> Result<()> {
        for _ in 0..5 {
            // The account first, then Stripe: if the account changes in between, what we read may be old,
            // `store` refuses it, and we look again.
            let Some(known) = self.find(customer).await? else { return Ok(()) }; // buys something else from us
            if plans::find(&known.plan).is_none() {
                return Ok(()); // a deal made by hand stays as it is
            }
            let subscriptions = self.subscriptions(customer).await?;
            if subscriptions.iter().filter(|it| is_entitled(it)).count() > 1 {
                tracing::error!(account = %known.account, "pays for more than one subscription. Cancel and refund one of them at Stripe");
            }
            let current = current(&subscriptions, &known.plan);
            if is_up_to_date(&known, current.as_ref()) || self.store(&known, current).await? {
                return Ok(());
            }
        }
        Err(ApiError::unavailable("The plan kept changing. Try again in a moment"))
    }

    async fn find(&self, customer: &str) -> Result<Option<Customer>> {
        let row = self
            .db
            .row(
                "SELECT id, stripe_customer_id, plan, stripe_subscription_id, subscription_status, subscription_ends_at, billing_version,
                        adds_per_month, searches_per_month, chat_budget
                   FROM clude.accounts WHERE stripe_customer_id = $1",
                params![customer],
            )
            .await?;
        Ok(row.map(|row: Row| Customer {
            account: row.get(0),
            id: row.get(1),
            plan: row.get(2),
            subscription: row.get(3),
            status: row.get(4),
            ends_at: row.get(5),
            version: row.get(6),
            allowance: Allowance { adds: row.get(7), searches: row.get(8), chat: row.get(9) },
        }))
    }

    /// false when the account has changed since it was read.
    async fn store(&self, known: &Customer, current: Option<Current<'_>>) -> Result<bool> {
        let plan = current.as_ref().map_or(plans::free().id.as_str(), |it| it.plan);
        // Copied only when the plan changes, so a bigger allowance given by hand is kept.
        let new = plans::find(plan).filter(|_| plan != known.plan);
        let room_before = plans::find(&known.plan).map_or(i32::MAX, |it| it.memories);
        if new.is_some() {
            tracing::info!(account = %known.account, from = known.plan, to = plan, "the plan changes");
        }
        let unpaid = unpaid(known, current.as_ref());
        let subscription = current.as_ref().map(|it| it.subscription);
        // The month of a paying customer starts on the day they pay.
        let anchor = subscription.filter(|it| known.subscription.as_ref() != Some(&it.id)).and_then(|it| time(it.billing_cycle_anchor));
        let changed = self
            .db
            .changed(
                "WITH account AS (
                   UPDATE clude.accounts
                      SET plan = $3, stripe_subscription_id = $4, subscription_status = $5, subscription_ends_at = $6,
                          adds_per_month = coalesce($7, adds_per_month), searches_per_month = coalesce($8, searches_per_month),
                          -- What was given on top of the plan goes along: old accounts brought more memories with them.
                          max_memories = coalesce($9 + GREATEST(0, max_memories - $12), max_memories), chat_budget = coalesce($10, chat_budget),
                          usage_anchor = coalesce($11, usage_anchor), billing_version = billing_version + 1, updated_at = now()
                    WHERE stripe_customer_id = $1 AND billing_version = $2 RETURNING *
                 ), month AS (
                   SELECT account.*, clude.period_start(usage_anchor, now()) AS start, clude.period_end(usage_anchor, now()) AS next FROM account
                 ), missing AS (
                   SELECT month.*, CASE WHEN $16 THEN 1 ELSE extract(epoch FROM now() - start) / extract(epoch FROM next - start) END AS part
                     FROM month
                 )
                 INSERT INTO clude.usage AS u (account_id, period_start, unpaid_adds, unpaid_searches, unpaid_chat)
                 SELECT id, start, GREATEST(0, (adds_per_month - $13) * part), GREATEST(0, (searches_per_month - $14) * part),
                        GREATEST(0, (chat_budget - $15) * part)
                   FROM missing
                 ON CONFLICT (account_id, period_start) DO UPDATE
                   SET unpaid_adds     = excluded.unpaid_adds     + CASE WHEN $17 THEN u.unpaid_adds     ELSE 0 END,
                       unpaid_searches = excluded.unpaid_searches + CASE WHEN $17 THEN u.unpaid_searches ELSE 0 END,
                       unpaid_chat     = excluded.unpaid_chat     + CASE WHEN $17 THEN u.unpaid_chat     ELSE 0 END
                 RETURNING 1",
                params![
                    known.id,
                    known.version,
                    plan,
                    subscription.map(|it| it.id.clone()),
                    subscription.map(|it| it.status.clone()),
                    subscription.and_then(end_of),
                    new.map(|it| it.adds),
                    new.map(|it| it.searches),
                    new.map(|it| it.memories),
                    new.map(Plan::chat_budget),
                    anchor,
                    room_before,
                    unpaid.above.adds,
                    unpaid.above.searches,
                    unpaid.above.chat,
                    unpaid.whole_month,
                    unpaid.as_before
                ],
            )
            .await?;
        Ok(changed > 0)
    }

    /// Compares one customer with Stripe who was not looked at for a day. A notice that never arrived would
    /// otherwise leave a paid plan with somebody who no longer pays for it, or keep it from somebody who
    /// does. false when there is nobody left to look at.
    pub async fn compare_one(&self) -> Result<bool> {
        let row = self
            .db
            .row(
                "UPDATE clude.accounts SET billing_checked_at = now()
                  WHERE id = (SELECT id FROM clude.accounts
                               WHERE stripe_customer_id IS NOT NULL AND billing_checked_at < now() - interval '1 day'
                               ORDER BY billing_checked_at LIMIT 1 FOR UPDATE SKIP LOCKED)
                 RETURNING stripe_customer_id",
                &[],
            )
            .await?;
        let Some(row) = row else { return Ok(false) };
        let customer: String = row.get(0);
        if let Err(error) = self.copy(&customer).await {
            // In an hour again.
            let later = "UPDATE clude.accounts SET billing_checked_at = now() - interval '23 hours' WHERE stripe_customer_id = $1";
            self.db.rows(later, params![customer]).await?;
            return Err(error);
        }
        Ok(true)
    }
}

fn is_entitled(it: &Subscription) -> bool {
    ENTITLED.contains(&&*it.status) && plan_of(it).is_some()
}

fn plan_of(it: &Subscription) -> Option<&'static Plan> {
    it.items.data.iter().filter_map(|item| item.price.metadata.get(stripe::PLAN)).find_map(|id| plans::find(id))
}

fn price_of(plan: &str) -> i64 {
    plans::find(plan).map_or(0, |it| it.monthly_usd)
}

/// Nobody gets more in a month than was paid for, or one day of a bigger plan would buy all that it has in
/// a month.
fn unpaid(known: &Customer, current: Option<&Current<'_>>) -> Unpaid {
    let nothing = Unpaid { as_before: false, above: Allowance::ANY, whole_month: false };
    // Without a subscription there is the free plan. With a new one a new month begins.
    let Some(it) = current.filter(|it| known.subscription.as_ref() == Some(&it.subscription.id)) else { return nothing };
    if it.is_unpaid {
        return Unpaid { above: Allowance::of(plans::free()), whole_month: true, ..nothing };
    }
    let was_just_paid = known.status.as_deref() == Some(FAILING) && it.subscription.status != FAILING;
    if was_just_paid && it.subscription.is_about_a_month() {
        return nothing;
    }
    let (before, now) = (price_of(&known.plan), price_of(it.plan));
    Unpaid {
        as_before: now >= before && !was_just_paid,
        above: if now > before { known.allowance.clone() } else { Allowance::ANY },
        whole_month: false,
    }
}

/// The best plan among those somebody pays for. While a payment is failing nobody moves up from the plan
/// they had: Stripe changes the price first and asks for the money after, so a card that is declined would
/// otherwise give the bigger plan for as long as Stripe keeps trying.
fn current<'a>(subscriptions: &'a [Subscription], had: &str) -> Option<Current<'a>> {
    let entitled = subscriptions.iter().filter(|it| is_entitled(it)).filter_map(|it| {
        let bought = plan_of(it)?;
        let (fails, is_bigger) = (it.status == FAILING, bought.monthly_usd > price_of(had));
        let plan = if fails && is_bigger { plans::find(had)? } else { bought };
        // Whoever only could not pay for the bigger plan has paid for the month before.
        Some(Current { plan: &plan.id, subscription: it, is_unpaid: fails && (!is_bigger || it.is_about_a_month()) })
    });
    // The first of the best, if there are two alike.
    entitled.reduce(|best, it| if price_of(it.plan) > price_of(best.plan) { it } else { best })
}

/// Several notices arrive at once for most changes. Only the first of them has something to write. While a
/// month is not paid, the next one may have begun, and is not paid either.
fn is_up_to_date(known: &Customer, current: Option<&Current<'_>>) -> bool {
    !current.is_some_and(|it| it.is_unpaid)
        && known.plan == current.map_or(plans::free().id.as_str(), |it| it.plan)
        && known.subscription.as_deref() == current.map(|it| &*it.subscription.id)
        && known.status.as_deref() == current.map(|it| &*it.subscription.status)
        && known.ends_at == current.and_then(|it| end_of(it.subscription))
}

/// When a cancelled subscription ends. None while it goes on.
fn end_of(it: &Subscription) -> Option<Timestamp> {
    let end = it.cancel_at.or_else(|| it.cancel_at_period_end.then(|| it.items.data.first()?.current_period_end).flatten())?;
    time(end)
}

fn time(seconds: i64) -> Option<Timestamp> {
    Timestamp::from_second(seconds).ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn subscription(id: &str, status: &str, plan: &str) -> Subscription {
        serde_json::from_value(json!({
            "id": id, "status": status, "billing_cycle_anchor": 1_790_000_000, "cancel_at": null, "cancel_at_period_end": false,
            "items": { "data": [{ "current_period_end": 1_792_600_000, "price": { "id": "p", "unit_amount": 1, "metadata": { "clude_plan": plan } } }] }
        }))
        .unwrap()
    }

    fn plan(all: &[Subscription], had: &str) -> &'static str {
        current(all, had).map_or("free", |it| it.plan)
    }

    /// What is missing in this month after `now`, for somebody who had `had` of the subscription "a".
    fn missing(had: (&str, &str), now: Option<(&str, &str, &str)>) -> Unpaid {
        let known = Customer {
            account: Uuid::nil(),
            id: "c".into(),
            plan: had.0.into(),
            allowance: Allowance::of(plans::find(had.0).unwrap()),
            subscription: Some("a".into()),
            status: Some(had.1.into()),
            ends_at: None,
            version: 0,
        };
        let all: Vec<_> = now
            .map(|(plan, status, about)| {
                let mut it = subscription("a", status, plan);
                it.latest_invoice = Some(stripe::Invoice { billing_reason: Some(format!("subscription_{about}")) });
                it
            })
            .into_iter()
            .collect();
        unpaid(&known, current(&all, had.0).as_ref())
    }

    #[test]
    fn a_month_has_only_what_was_paid_for() {
        let of = |plan: &str| Allowance::of(plans::find(plan).unwrap());
        let nothing = || Unpaid { as_before: false, above: Allowance::ANY, whole_month: false };
        let as_before = || Unpaid { as_before: true, ..nothing() };
        let only_free = || Unpaid { above: of("free"), whole_month: true, ..nothing() };

        // A bigger plan, for the rest of the month.
        assert_eq!(missing(("starter", "active"), Some(("pro", "active", "update"))), Unpaid { above: of("starter"), ..as_before() });
        // Cancelling it afterwards does not bring the whole month.
        assert_eq!(missing(("pro", "active"), Some(("pro", "active", "update"))), as_before());
        // It could not be paid at first.
        assert_eq!(missing(("starter", "active"), Some(("pro", "past_due", "update"))), as_before());
        assert_eq!(missing(("starter", "past_due"), Some(("pro", "active", "update"))), Unpaid { above: of("starter"), ..nothing() });

        // A new month that cannot be paid, and then can.
        assert_eq!(missing(("pro", "active"), Some(("pro", "past_due", "cycle"))), only_free());
        assert_eq!(missing(("pro", "past_due"), Some(("pro", "active", "cycle"))), nothing());
        // The same with a smaller plan from this month on.
        assert_eq!(missing(("pro", "active"), Some(("starter", "past_due", "cycle"))), only_free());
        assert_eq!(missing(("pro", "active"), Some(("starter", "active", "cycle"))), nothing());
        // First the bigger plan could not be paid, and then not the new month either.
        assert_eq!(missing(("starter", "past_due"), Some(("pro", "past_due", "cycle"))), only_free());
        assert_eq!(missing(("starter", "past_due"), Some(("pro", "active", "cycle"))), nothing());

        // Stripe has given up, or somebody else pays now.
        assert_eq!(missing(("pro", "past_due"), Some(("pro", "canceled", "cycle"))), nothing());
        assert_eq!(missing(("pro", "past_due"), None), nothing());
    }

    #[test]
    fn the_best_paid_plan_counts() {
        assert_eq!(plan(&[], "pro"), "free");
        assert_eq!(plan(&[subscription("a", "active", "starter")], "free"), "starter");
        assert_eq!(plan(&[subscription("a", "active", "starter"), subscription("b", "trialing", "pro")], "free"), "pro");
        for over in ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused"] {
            assert_eq!(plan(&[subscription("a", over, "pro")], "pro"), "free", "{over}");
        }
        assert_eq!(plan(&[subscription("a", "active", "something else")], "free"), "free");
    }

    #[test]
    fn a_declined_card_gives_nothing_new() {
        assert_eq!(plan(&[subscription("a", "past_due", "pro")], "starter"), "starter");
        assert_eq!(plan(&[subscription("a", "past_due", "pro")], "free"), "free");
        assert_eq!(plan(&[subscription("a", "past_due", "pro")], "pro"), "pro");
        assert_eq!(plan(&[subscription("a", "past_due", "starter")], "pro"), "starter");
    }

    #[test]
    fn knows_when_it_ends() {
        let mut it = subscription("a", "active", "pro");
        assert_eq!(end_of(&it), None);
        it.cancel_at_period_end = true;
        assert_eq!(end_of(&it), time(1_792_600_000));
        it.cancel_at = Some(1_791_000_000);
        assert_eq!(end_of(&it), time(1_791_000_000));
    }

    #[test]
    fn believes_only_what_is_signed() {
        let now = Timestamp::now().as_second();
        let signed = |time: i64, secret: &str| format!("t={time},v1={},v0=old", stripe::sign(b"{}", &time.to_string(), secret));
        assert!(stripe::is_signed(b"{}", &signed(now, "s"), "s"));
        assert!(!stripe::is_signed(b"{ }", &signed(now, "s"), "s"), "another text");
        assert!(!stripe::is_signed(b"{}", &signed(now, "other"), "s"), "another secret");
        assert!(!stripe::is_signed(b"{}", &signed(now - 301, "s"), "s"), "an old one");
        for broken in ["", "t=1", "v1=abc", "t=x,v1=y"] {
            assert!(!stripe::is_signed(b"{}", broken, "s"));
        }
    }
}
