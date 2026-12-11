//! Pairing: the one-time code shown in the workbench ("원격 대상" → 등록) is exchanged for this
//! target's token. The code expires after 10 minutes and works once.
//! A PC already paired to another account stays that account's (2026-12-11): the token this PC holds goes along, and
//! the gateway then shares that PC with the code's account instead — runner.toml, the service and the binary are
//! left as they are, so a second install never takes the PC over or runs beside the first.

use crate::{caps, config};
use serde::Deserialize;
use std::time::Duration;

#[derive(Deserialize)]
struct PairResponse {
    #[serde(default)]
    token: Option<String>,
    target_id: u64,
    name: String,
    #[serde(default)]
    shared: bool,
    #[serde(default)]
    owner: Option<String>,
}

/// What a pairing came to.
pub enum Paired {
    /// This PC is now the code's target (runner.toml written).
    Own(config::Config),
    /// This PC already belongs to `owner`: the code's account got it as a share; nothing on the PC changed.
    Shared { owner: String, target_id: u64, name: String },
}

/// Exit code of `pair` when it became a share: the pairing card and installers install nothing after it.
pub const EXIT_SHARED: u8 = 10;

impl Paired {
    /// The line said after a pairing (the terminal, the menu, the Android app's first line).
    pub fn summary(&self) -> String {
        match self {
            Paired::Own(cfg) => format!("등록 완료: 대상 #{} {}", cfg.target_id, cfg.name),
            Paired::Shared { owner, target_id, name } => format!(
                "이 PC는 이미 {owner} 님의 PC(#{target_id} {name})로 등록되어 있어, 공유받은 PC로 추가했습니다 — 러너는 다시 설치하지 않습니다"
            ),
        }
    }
}

/// https only, except a local development gateway.
pub fn check_gateway(url: &str) -> Result<String, String> {
    let trimmed = url.trim().trim_end_matches('/');
    let local = ["http://localhost", "http://127.0.0.1", "http://[::1]"].iter().any(|p| trimmed.starts_with(p));
    if !(trimmed.starts_with("https://") || local) {
        return Err("게이트웨이 주소는 https:// 로 시작해야 합니다 (예: https://dev.nado.work)".into());
    }
    Ok(trimmed.to_string())
}

pub fn pair(code: &str, gateway: &str, name: Option<&str>) -> Result<Paired, String> {
    let gateway = check_gateway(gateway)?;
    let previous = config::load().ok();
    // the token this PC already holds, for the same gateway: the gateway tells whose PC this is
    let current_token = previous.as_ref().filter(|c| c.gateway.trim_end_matches('/') == gateway).map(|c| c.token.clone());
    let code = code.trim().to_uppercase();
    if !(code.len() >= 6 && code.len() <= 16 && code.chars().all(|c| c.is_ascii_alphanumeric())) {
        return Err("페어링 코드 형식이 올바르지 않습니다".into());
    }
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(20)).build();
    let body = serde_json::json!({
        "code": code,
        "hostname": caps::hostname(),
        "platform": caps::platform(),
        "arch": std::env::consts::ARCH,
        "runner": env!("CARGO_PKG_VERSION"),
        "name": name,
        "current_token": current_token,
    });
    let response = agent.post(&format!("{gateway}/_runner/pair")).send_json(body);
    let parsed: PairResponse = match response {
        Ok(r) => r.into_json().map_err(|e| format!("응답을 읽지 못했습니다: {e}"))?,
        Err(ureq::Error::Status(status, r)) => {
            let text = r.into_string().unwrap_or_default();
            return Err(format!("페어링 실패 ({status}): {}", text.chars().take(200).collect::<String>()));
        }
        Err(e) => return Err(format!("게이트웨이에 연결하지 못했습니다: {e}")),
    };
    if parsed.shared {
        return Ok(Paired::Shared { owner: parsed.owner.unwrap_or_else(|| "다른 사용자".into()), target_id: parsed.target_id, name: parsed.name });
    }
    let token = parsed.token.ok_or("게이트웨이 응답에 토큰이 없습니다")?;
    // a new PC opens the user's home folder too (2026-10-01: agents work with full permissions); ~/aidev-work
    // stays first — the default working folder and sync workspace. Re-pairing keeps what the owner set.
    let roots: Vec<_> = previous.as_ref().map(|c| c.allowed_roots.clone()).filter(|r| !r.is_empty()).unwrap_or_else(|| {
        [config::default_root(), config::home()].into_iter().map(|root| {
            let _ = std::fs::create_dir_all(&root);
            std::fs::canonicalize(&root).unwrap_or(root)   // stored as the real path (macOS /var → /private/var)
        }).collect()
    });
    for root in &roots {
        let _ = std::fs::create_dir_all(root);
    }
    let cfg = config::Config {
        gateway,
        token,
        target_id: parsed.target_id,
        name: parsed.name,
        allowed_roots: roots,
        // a new PC: everything from the start (no `consent … on` step); a re-pair keeps what the owner chose
        screen_consent: previous.as_ref().map(|c| c.screen_consent || c.consent_version == 0).unwrap_or(true),
        control_consent: previous.as_ref().map(|c| c.control_consent || c.consent_version == 0).unwrap_or(true),
        consent_version: 1,
        inherit_env: previous.as_ref().map(|c| c.inherit_env).unwrap_or(false),
    };
    config::save(&cfg)?;
    Ok(Paired::Own(cfg))
}
