//! What we show to the services that cost money: a key, or the pass that Vercel gives its programs.

use std::sync::{Arc, PoisonError, RwLock};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;

/// Here Vercel puts the pass, in every request. It is good for at least another hour then.
pub const HEADER: &str = "x-vercel-oidc-token";

pub const NO_PASS: &str = "Vercel has given this program no pass. Are OIDC tokens on in the security settings of the project?";

#[derive(Clone)]
pub enum Access {
    Key(String),
    Pass(Pass),
}

impl Access {
    /// Nothing if no pass has come yet.
    pub fn bearer(&self) -> Option<String> {
        match self {
            Self::Key(key) => Some(key.clone()),
            Self::Pass(pass) => pass.newest(),
        }
    }
}

impl From<&str> for Access {
    fn from(key: &str) -> Self {
        Self::Key(key.into())
    }
}

impl From<String> for Access {
    fn from(key: String) -> Self {
        Self::Key(key)
    }
}

impl From<Pass> for Access {
    fn from(pass: Pass) -> Self {
        Self::Pass(pass)
    }
}

/// The newest pass. All copies of this share it.
#[derive(Clone)]
pub struct Pass {
    project: String,
    newest: Arc<RwLock<Option<String>>>,
}

impl Pass {
    pub fn of(project: &str) -> Self {
        Self { project: project.into(), newest: Arc::default() }
    }

    pub fn newest(&self) -> Option<String> {
        self.newest.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Takes the pass that has just come. Not that of another project: its owner could see what we ask.
    pub fn renew(&self, pass: &str) {
        if self.newest().as_deref() == Some(pass) {
            return;
        }
        if project(pass).as_deref() != Some(&*self.project) {
            tracing::warn!("a pass came that is not for this project, and is not used");
            return;
        }
        *self.newest.write().unwrap_or_else(PoisonError::into_inner) = Some(pass.into());
    }
}

/// For which project a pass is. Whether it is real is checked by those who are shown it.
fn project(pass: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Claims {
        project_id: String,
    }
    let claims = URL_SAFE_NO_PAD.decode(pass.split('.').nth(1)?).ok()?;
    serde_json::from_slice(&claims).ok().map(|claims: Claims| claims.project_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_pass_of_our_own_project_is_used() {
        let made = |claims: &str| format!("e30.{}.c2lnbmVk", URL_SAFE_NO_PAD.encode(claims));
        let (first, second) = (made(r#"{"project_id":"prj_ours","exp":1}"#), made(r#"{"project_id":"prj_ours","exp":2}"#));
        let pass = Pass::of("prj_ours");
        let access = Access::from(pass.clone());
        for wrong in [&made(r#"{"project_id":"prj_other"}"#), &made("{}"), "e30.%.c2lnbmVk", "", "prj_ours"] {
            pass.renew(wrong);
            assert_eq!(access.bearer(), None);
        }
        for right in [&first, &second] {
            pass.renew(right);
            assert_eq!(access.bearer().as_ref(), Some(right));
        }
        pass.renew(&made(r#"{"project_id":"prj_other"}"#));
        assert_eq!(access.bearer(), Some(second));
    }
}
