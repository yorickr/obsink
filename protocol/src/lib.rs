//! Code that the server and the CLI share: wire frames, HTTP bodies, routes, IDs and auth helpers.
pub mod auth;
pub mod envelope;
pub mod frames;
pub mod http;
pub mod ids;
pub mod limits;
pub mod mass_delete;
pub mod routes;
pub mod settings;
pub mod stdout;
#[cfg(feature = "testkit")]
pub mod testkit;
pub mod time;
pub mod timers;
