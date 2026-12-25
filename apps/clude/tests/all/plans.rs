//! Paid plans, against a stand-in for Stripe.

use clude::{
    billing::{setup, stripe::NOTICES},
    plans, upkeep,
};
use serde_json::{Value, json};

use crate::{
    stand_ins::stripe::{self, notice},
    world::{Customer, World},
};

impl World {
    async fn open_shop(&self) -> Vec<String> {
        setup::run(&self.app.billing.as_ref().unwrap().stripe, "https://clude.example").await.unwrap()
    }

    /// The id of the page they are sent to.
    async fn checkout(&self, who: &Customer, plan: &str) -> String {
        let url = self.app(who, "POST", "/checkout", json!({ "plan": plan })).await.ok()["url"].as_str().unwrap().to_owned();
        assert!(url.starts_with(&self.outside.url));
        url.rsplit('/').next().unwrap().to_owned()
    }

    async fn tell(&self, kind: &str, about: &Value) -> u16 {
        let (body, signature) = notice(kind, about.clone());
        let request = self.http.post(format!("{}/webhook/stripe", self.site)).header("stripe-signature", signature).body(body);
        request.send().await.unwrap().status().as_u16()
    }

    async fn plan(&self, who: &Customer) -> String {
        self.app(who, "GET", "/usage", None).await.ok()["plan"].as_str().unwrap().to_owned()
    }

    /// Somebody who pays for this plan.
    async fn payer(&self, plan: &str) -> (Customer, String) {
        let who = self.customer().await;
        let subscription = self.outside.bank.pay(&self.checkout(&who, plan).await);
        assert_eq!(self.tell("customer.subscription.created", &subscription).await, 204);
        assert_eq!(self.plan(&who).await, plan);
        (who, subscription["id"].as_str().unwrap().to_owned())
    }

    fn price(&self, plan: &str) -> Value {
        self.outside.bank.all("price_", "lookup_key", &format!("clude_{plan}_monthly")).pop().unwrap()
    }
}

#[tokio::test]
async fn the_shop_is_set_up_once_and_kept_up_to_date() {
    let world = World::new().await;
    let bank = &world.outside.bank;
    let said = world.open_shop().await.join("\n");
    assert!(said.contains("Starter: new price of $19 a month") && said.contains("Pro: new price of $99 a month"), "{said}");
    assert!(said.contains(&format!("STRIPE_WEBHOOK_SECRET={}", stripe::SECRET)), "{said}");
    let ours = bank.all("we_", "object", "webhook_endpoint");
    assert_eq!(ours[0]["url"], "https://clude.example/webhook/stripe");
    assert_eq!(ours[0]["events"], NOTICES.len());
    let price = world.price("pro");
    assert_eq!((&price["unit_amount"], &price["metadata"]["clude_plan"]), (&json!(9900), &json!("pro")));

    let again = world.open_shop().await.join("\n");
    assert!(again.contains("is there") && !again.contains("new price") && !again.contains("SECRET="), "{again}");
    assert_eq!(bank.all("bpc_", "object", "configuration").len(), 1);

    // The price has changed since: customers keep the old one, new ones pay the new one.
    bank.change(price["id"].as_str().unwrap(), json!({ "unit_amount": 4900 }));
    assert!(world.open_shop().await.join("\n").contains("Pro: new price of $99 a month"));
    assert_ne!(world.price("pro")["id"], price["id"]);
    assert_eq!(bank.get(price["id"].as_str().unwrap()).unwrap()["lookup_key"], Value::Null);
}

#[tokio::test]
async fn buying_a_plan_gives_its_allowance() {
    let world = World::new().await;
    world.open_shop().await;
    let who = world.customer().await;
    // Their month began long ago. It begins again on the day they pay.
    world.set(&who, "usage_anchor = now() - interval '40 days'").await;
    let page = world.checkout(&who, "starter").await;
    let session = world.outside.bank.get(&page).unwrap();
    assert_eq!(session["success_url"], format!("{}/app/settings?paid", world.site));
    assert_eq!(session["cancel_url"], format!("{}/app/settings?plan=starter", world.site));
    assert_eq!(world.plan(&who).await, "free");

    let subscription = world.outside.bank.pay(&page);
    assert_eq!(world.tell("checkout.session.completed", &session).await, 204);
    let usage = world.app(&who, "GET", "/usage", None).await.ok();
    let starter = plans::find("starter").unwrap();
    assert_eq!(usage["plan"], "starter");
    assert_eq!(usage["adds"], json!({ "used": 0, "limit": starter.adds }));
    assert_eq!(usage["searches"]["limit"], starter.searches);
    assert_eq!(usage["memories"]["limit"], starter.memories);
    assert_eq!(usage["subscription"], json!({ "status": "active", "ends_at": null }));
    assert_eq!(usage["customer"], true);
    let resets: jiff::Timestamp = usage["resets_at"].as_str().unwrap().parse().unwrap();
    let days = resets.duration_since(jiff::Timestamp::now()).as_hours() / 24;
    assert!((27..=31).contains(&days), "{days}");

    // The same notice again, others about the same thing, and some that do not concern us.
    for kind in ["customer.subscription.created", "invoice.paid", "customer.subscription.updated", "charge.refunded"] {
        assert_eq!(world.tell(kind, &subscription).await, 204);
    }
    assert_eq!(world.tell("invoice.paid", &json!({ "customer": "cus_of_somebody_else" })).await, 204);
    assert_eq!(world.tell("invoice.paid", &json!({ "customer": { "id": session["customer"] } })).await, 204);
    assert_eq!(world.plan(&who).await, "starter");
}

#[tokio::test]
async fn nobody_pays_twice() {
    let world = World::new().await;
    world.open_shop().await;
    let bank = &world.outside.bank;
    let who = world.customer().await;
    let pages = futures_util::future::join_all((0..4).map(|_| world.checkout(&who, "pro"))).await;
    let open: Vec<_> = pages.iter().filter(|page| bank.get(page).unwrap()["status"] == "open").collect();
    assert_eq!(bank.all("cus_", "object", "customer").len(), 1, "one customer");
    let customer = bank.all("cus_", "object", "customer")[0]["id"].as_str().unwrap().to_owned();
    let still_open = bank.all("cs_", "customer", &customer).into_iter().filter(|it| it["status"] == "open").count();
    assert_eq!(still_open, 1, "{open:?}");

    // Another plan instead: the page for the first one is closed.
    let other = world.checkout(&who, "starter").await;
    let still_open: Vec<_> = bank.all("cs_", "customer", &customer).into_iter().filter(|it| it["status"] == "open").collect();
    assert_eq!((still_open.len(), &still_open[0]["id"]), (1, &json!(other)));

    // Who pays already gets the page to change it, also before we heard of the payment.
    bank.pay(&other);
    assert!(world.checkout(&who, "pro").await.starts_with("bps_"));
    assert!(world.checkout(&who, "starter").await.starts_with("bps_"));
}

#[tokio::test]
async fn coming_back_from_paying_is_enough() {
    let world = World::with(|config| config.stripe.as_mut().unwrap().webhook_secret = None).await;
    world.open_shop().await;
    let who = world.customer().await;
    let before = world.app(&who, "POST", "/usage/refresh", json!({})).await.ok();
    assert_eq!((&before["plan"], &before["customer"]), (&json!("free"), &json!(false)));
    world.outside.bank.pay(&world.checkout(&who, "pro").await);
    assert_eq!(world.app(&who, "POST", "/usage/refresh", json!({})).await.ok()["plan"], "pro");
    // Without the secret nobody can prove to be Stripe.
    assert_eq!(world.tell("invoice.paid", &json!({ "customer": "cus_0001" })).await, 503);
}

#[tokio::test]
async fn changing_and_cancelling() {
    let world = World::new().await;
    world.open_shop().await;
    let bank = &world.outside.bank;
    let (who, subscription) = world.payer("starter").await;
    let on = |plan: &str| json!({ "data": [{ "price": world.price(plan), "current_period_end": 1_800_000_000 }] });
    let after = async |changes: Value| {
        bank.change(&subscription, changes);
        assert_eq!(world.tell("customer.subscription.updated", &bank.get(&subscription).unwrap()).await, 204);
        world.app(&who, "GET", "/usage", None).await.ok()
    };
    // They came with more notes than the plan has room for. What was given for that goes along.
    world.set(&who, "max_memories = max_memories + 5000").await;
    let room = |plan: &str| plans::find(plan).unwrap().memories + 5_000;
    // The payment for a bigger plan fails: they keep what they had.
    let usage = after(json!({ "items": on("pro"), "status": "past_due" })).await;
    assert_eq!((&usage["plan"], &usage["subscription"]["status"]), (&json!("starter"), &json!("past_due")));
    let usage = after(json!({ "status": "active" })).await;
    assert_eq!((&usage["plan"], &usage["adds"]["limit"]), (&json!("pro"), &json!(plans::find("pro").unwrap().adds)));
    assert_eq!(usage["memories"]["limit"], room("pro"));

    // A better deal made by hand survives as long as the plan stays the same.
    world.set(&who, "adds_per_month = 500000").await;
    let usage = after(json!({ "cancel_at_period_end": true })).await;
    assert_eq!(usage["subscription"]["ends_at"], "2027-01-15T08:00:00Z");
    assert_eq!(usage["adds"]["limit"], 500_000);
    assert!(world.app(&who, "POST", "/portal", None).await.ok()["url"].as_str().unwrap().contains("/manage/bps_"));

    let usage = after(json!({ "status": "canceled" })).await;
    assert_eq!((&usage["plan"], &usage["subscription"]), (&json!("free"), &Value::Null));
    assert_eq!((&usage["adds"]["limit"], &usage["memories"]["limit"]), (&json!(plans::free().adds), &json!(room("free"))));
    // They can come back.
    assert!(world.checkout(&who, "pro").await.starts_with("cs_"));

    // A plan we made up for one customer is none of Stripe's business.
    world.set(&who, "plan = 'friends', adds_per_month = 7").await;
    let usage = after(json!({ "status": "active" })).await;
    assert_eq!((&usage["plan"], &usage["adds"]["limit"]), (&json!("friends"), &json!(7)));
}

#[tokio::test]
async fn whoever_was_deleted_at_stripe_can_pay_again() {
    let world = World::new().await;
    world.open_shop().await;
    let bank = &world.outside.bank;
    let (who, _) = world.payer("starter").await;
    let mut customers = Vec::new();
    for _ in 0..2 {
        // Somebody tidies up at Stripe, which also ends what they pay for.
        let theirs = bank.all("cus_", "object", "customer").into_iter().find(|it| it["deleted"] != true).unwrap();
        let id = theirs["id"].as_str().unwrap().to_owned();
        bank.change(&id, json!({ "deleted": true }));
        for subscription in bank.all("sub_", "customer", &id) {
            bank.change(subscription["id"].as_str().unwrap(), json!({ "status": "canceled" }));
        }
        customers.push(id);
        assert_eq!(world.app(&who, "POST", "/portal", None).await.refused(409), "no_subscription");
        assert_eq!(world.app(&who, "POST", "/usage/refresh", json!({})).await.ok()["plan"], "free");
        let page = world.checkout(&who, "pro").await;
        assert_ne!(bank.get(&page).unwrap()["customer"], json!(customers.last()));
        let subscription = bank.pay(&page);
        assert_eq!(world.tell("customer.subscription.created", &subscription).await, 204);
        assert_eq!(world.plan(&who).await, "pro");
    }
}

#[tokio::test]
async fn only_stripe_is_believed() {
    let world = World::new().await;
    world.open_shop().await;
    let (who, subscription) = world.payer("starter").await;
    world.outside.bank.change(&subscription, json!({ "status": "canceled" }));
    let (body, right) = notice("customer.subscription.deleted", world.outside.bank.get(&subscription).unwrap());
    let send = async |signature: &str, body: &str| {
        let request = world.http.post(format!("{}/webhook/stripe", world.site)).header("stripe-signature", signature);
        request.body(body.to_owned()).send().await.unwrap().status().as_u16()
    };
    assert_eq!(send("", &body).await, 400);
    assert_eq!(send("t=1,v1=00", &body).await, 400);
    assert_eq!(send(&right, &body.replace("deleted", "updated")).await, 400);
    assert_eq!(world.plan(&who).await, "starter");
    assert_eq!(send(&right, &body).await, 204);
    assert_eq!(world.plan(&who).await, "free");
}

#[tokio::test]
async fn lost_notices_are_found_within_a_day() {
    let world = World::new().await;
    world.open_shop().await;
    let (who, subscription) = world.payer("pro").await;
    let calls = || world.outside.bank.calls().iter().filter(|it| *it == "GET subscriptions").count();
    world.outside.bank.change(&subscription, json!({ "status": "canceled" }));
    let before = calls();
    upkeep::round(&world.app).await.unwrap();
    assert_eq!((calls(), &*world.plan(&who).await), (before, "pro"), "looked at just now");

    // Stripe does not answer: nothing changes, and it is tried again in an hour.
    world.set(&who, "billing_checked_at = now() - interval '25 hours'").await;
    world.outside.bank.fall_asleep(true);
    upkeep::round(&world.app).await.unwrap();
    world.outside.bank.fall_asleep(false);
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.plan(&who).await, "pro");
    world.set(&who, "billing_checked_at = billing_checked_at - interval '61 minutes'").await;
    upkeep::round(&world.app).await.unwrap();
    assert_eq!(world.plan(&who).await, "free");
}

#[tokio::test]
async fn wrong_calls_are_explained() {
    let world = World::new().await;
    let who = world.customer().await;
    for body in [json!({}), json!({ "plan": "free" }), json!({ "plan": "gold" }), json!({ "plan": 1 }), json!({ "plan": "pro", "x": 1 })] {
        assert_eq!(world.app(&who, "POST", "/checkout", body).await.refused(400), "invalid_request");
    }
    // Nobody ran the set-up.
    assert_eq!(world.app(&who, "POST", "/checkout", json!({ "plan": "pro" })).await.refused(503), "unavailable");
    let other = world.customer().await;
    assert_eq!(world.app(&other, "POST", "/portal", None).await.refused(409), "no_subscription");
    world.outside.bank.fall_asleep(true);
    assert_eq!(world.app(&other, "POST", "/checkout", json!({ "plan": "pro" })).await.refused(503), "unavailable");

    let closed = World::with(|config| config.stripe = None).await;
    let who = closed.customer().await;
    assert_eq!(closed.app(&who, "GET", "/start", None).await.ok()["payments"], false);
    assert_eq!(closed.app(&who, "POST", "/checkout", json!({ "plan": "pro" })).await.refused(503), "unavailable");
    assert_eq!(closed.tell("invoice.paid", &json!({})).await, 404);
}
