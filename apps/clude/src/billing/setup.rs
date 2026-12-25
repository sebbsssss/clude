//! `clude stripe-setup`: creates at Stripe what we sell. A product and a monthly price for each paid
//! plan, the page where customers manage their plan, and the address Stripe sends its notices to. Run it
//! again after a change in `plans.json`: what is there is kept or updated, and customers keep the price
//! they signed up for.

use serde_json::Value;

use super::stripe::{self, Form, List, Named, Price, Stripe};
use crate::plans::{PLANS, Plan};

/// "Software as a service, business use" in Stripe's list. Decides the sales tax.
const TAX_CODE: &str = "txcd_10103001";

/// Says what it has done, line by line.
pub async fn run(stripe: &Stripe, site: &str) -> stripe::Result<Vec<String>> {
    let mut said = Vec::new();
    let mut sold = Vec::new();
    for plan in PLANS.iter().filter(|plan| plan.is_paid()) {
        sold.push(set_up_plan(stripe, plan, &mut said).await?);
    }
    set_up_portal(stripe, &sold, &mut said).await?;
    if site.starts_with("https://") {
        set_up_notices(stripe, site, &mut said).await?;
    } else {
        said.push("Notices: skipped, because Stripe cannot reach this address".into());
    }
    Ok(said)
}

/// The product and its price.
async fn set_up_plan(stripe: &Stripe, plan: &Plan, said: &mut Vec<String>) -> stripe::Result<(String, String)> {
    let product = format!("clude_{}", plan.id);
    let mut text: Form = vec![
        ("name", format!("Clude {}", plan.name)),
        ("description", format!("Chat, {} notes, {} additions and {} searches a month by apps", plan.memories, plan.adds, plan.searches)),
        ("tax_code", TAX_CODE.into()),
    ];
    match stripe.post::<Named>(&format!("products/{product}"), text.clone()).await {
        Err(error) if error.is_missing() => {
            text.push(("id", product.clone()));
            stripe.post::<Named>("products", text).await?;
        }
        other => drop(other?),
    }

    let (key, cents) = (stripe::lookup_key(&plan.id), plan.monthly_usd * 100);
    let known: List<Price> =
        stripe.get("prices", vec![("lookup_keys[]", key.clone()), ("active", "true".into()), ("limit", "1".into())]).await?;
    let fits = |it: &Price| it.unit_amount == Some(cents) && it.metadata.get(stripe::PLAN) == Some(&plan.id);
    if let Some(price) = known.data.into_iter().find(fits) {
        said.push(format!("{}: the price of ${} a month is there", plan.name, plan.monthly_usd));
        return Ok((product, price.id));
    }
    let price: Price = stripe
        .post(
            "prices",
            vec![
                ("product", product.clone()),
                ("currency", "usd".into()),
                ("unit_amount", cents.to_string()),
                ("recurring[interval]", "month".into()),
                ("tax_behavior", "exclusive".into()),
                ("lookup_key", key),
                // An older price keeps its customers but is no longer sold.
                ("transfer_lookup_key", "true".into()),
                ("metadata[clude_plan]", plan.id.clone()),
            ],
        )
        .await?;
    said.push(format!("{}: new price of ${} a month", plan.name, plan.monthly_usd));
    Ok((product, price.id))
}

async fn set_up_portal(stripe: &Stripe, sold: &[(String, String)], said: &mut Vec<String>) -> stripe::Result<()> {
    let yes = || "true".to_owned();
    let mut form: Vec<(String, String)> = [
        ("business_profile[headline]", "Your Clude plan".to_owned()),
        ("metadata[clude]", yes()),
        ("features[customer_update][enabled]", yes()),
        ("features[customer_update][allowed_updates][0]", "email".into()),
        ("features[customer_update][allowed_updates][1]", "name".into()),
        ("features[customer_update][allowed_updates][2]", "address".into()),
        ("features[customer_update][allowed_updates][3]", "tax_id".into()),
        ("features[invoice_history][enabled]", yes()),
        ("features[payment_method_update][enabled]", yes()),
        ("features[subscription_cancel][enabled]", yes()),
        ("features[subscription_cancel][mode]", "at_period_end".into()),
        ("features[subscription_update][enabled]", yes()),
        ("features[subscription_update][default_allowed_updates][0]", "price".into()),
        // A bigger plan is paid and works at once, a smaller one starts next month.
        ("features[subscription_update][proration_behavior]", "always_invoice".into()),
        ("features[subscription_update][schedule_at_period_end][conditions][0][type]", "decreasing_item_amount".into()),
    ]
    .map(|(name, value)| (name.to_owned(), value))
    .into();
    for (n, (product, price)) in sold.iter().enumerate() {
        form.push((format!("features[subscription_update][products][{n}][product]"), product.clone()));
        form.push((format!("features[subscription_update][products][{n}][prices][0]"), price.clone()));
    }
    let form = || form.iter().map(|(name, value)| (&**name, value.clone())).collect::<Form>();
    let known: List<Named> = stripe.get("billing_portal/configurations", vec![("active", "true".into()), ("limit", "100".into())]).await?;
    match known.data.iter().find(|it| it.metadata.contains_key(stripe::PORTAL)) {
        Some(ours) => {
            stripe.post::<Named>(&format!("billing_portal/configurations/{}", ours.id), form()).await?;
            said.push("Page for customers: updated".into());
        }
        None => {
            stripe.post::<Named>("billing_portal/configurations", form()).await?;
            said.push("Page for customers: created".into());
        }
    }
    Ok(())
}

async fn set_up_notices(stripe: &Stripe, site: &str, said: &mut Vec<String>) -> stripe::Result<()> {
    let url = format!("{site}/webhook/stripe");
    let events = || stripe::NOTICES.iter().map(|it| ("enabled_events[]", (*it).to_owned())).collect::<Form>();
    let known: List<Value> = stripe.get("webhook_endpoints", vec![("limit", "100".into())]).await?;
    if let Some(ours) = known.data.iter().find(|it| it["url"] == url.as_str()).and_then(|it| it["id"].as_str()) {
        stripe.post::<Value>(&format!("webhook_endpoints/{ours}"), events()).await?;
        said.push(format!("Notices to {url}: are there. Stripe's own pages show their signing secret"));
        return Ok(());
    }
    let mut form = events();
    form.extend([("url", url.clone()), ("api_version", stripe::VERSION.into())]);
    let made: Value = stripe.post("webhook_endpoints", form).await?;
    said.push(format!("Notices to {url}: created. Set this on the server, it is shown only now:"));
    said.push(format!("STRIPE_WEBHOOK_SECRET={}", made["secret"].as_str().unwrap_or_default()));
    Ok(())
}
