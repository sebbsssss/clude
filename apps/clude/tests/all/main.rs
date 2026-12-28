//! Tests against a real server and a real database. Everything outside Clude is a stand-in.
//!
//! They need a Postgres server with the vector extension: `TEST_DATABASE_URL=postgres://…` without a
//! database name. Each run makes its own database there.

mod app;
mod busy;
mod chat;
mod connect;
mod dreams;
mod from_before;
mod leaving;
mod passages;
mod plans;
mod site;
mod stand_ins;
mod v1;
mod world;
