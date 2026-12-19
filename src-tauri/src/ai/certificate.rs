use crate::ssl_cert::{cert_covers, days_until_expiry, parse_san};
use serde::Serialize;

#[derive(Clone, Serialize)]
pub struct Certificate {
    pub validity: &'static str,
    pub days_left: Option<i64>,
    pub expires: Option<i64>,
    pub covers: Option<bool>,
    pub source: &'static str,
    pub count: Option<u32>,
}

impl Certificate {
    pub fn diagnosis(&self) -> &'static str {
        match self.validity {
            "expired" | "future" => self.validity,
            _ if self.covers == Some(false) => "mismatch",
            "soon" => "soon",
            "valid" if self.covers == Some(true) => "valid",
            _ => "unknown",
        }
    }
}

pub fn parse(data: &str, domain: &str) -> Option<(i64, Certificate)> {
    let field = |name: &str| {
        data.lines()
            .filter_map(|l| l.split_once(' '))
            .find(|(k, _)| *k == name)
            .map(|(_, v)| v.trim())
            .unwrap_or("")
    };
    let epoch = |name| {
        field(name)
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=253402300799).contains(n))
    };
    let now = epoch("epoch")?;
    let end = epoch("notAfter");
    let start = epoch("notBefore");
    let days_left = end.map(|v| days_until_expiry(v, now));
    let validity = match (start, end) {
        (Some(a), Some(b)) if a >= b => "unknown",
        (_, Some(b)) if b <= now => "expired",
        (Some(a), Some(_)) if a > now => "future",
        (Some(_), Some(b)) if b - now <= 30 * 86400 => "soon",
        (Some(_), Some(_)) => "valid",
        _ => "unknown",
    };
    let source = match field("source") {
        "letsencrypt" => "letsencrypt",
        "custom" => "custom",
        "other" => "other",
        _ => "unknown",
    };
    let sans = parse_san(field("san"));
    let covers = (!sans.is_empty() && domain.parse::<std::net::IpAddr>().is_err())
        .then(|| cert_covers(&sans, domain));
    let count = field("count").parse::<u32>().ok().filter(|v| *v > 0);
    Some((
        now,
        Certificate {
            validity,
            days_left,
            expires: end,
            covers,
            source,
            count,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn expiry_boundaries_are_exact() {
        for (left, expected, days) in [
            (-1, "expired", 0),
            (0, "expired", 0),
            (1, "soon", 1),
            (86400, "soon", 1),
            (30 * 86400, "soon", 30),
            (30 * 86400 + 1, "valid", 31),
        ] {
            let raw = format!(
                "epoch 1000\nnotBefore 1\nnotAfter {}\nsan DNS:*.example.org\n",
                1000 + left
            );
            let (_, e) = parse(&raw, "www.example.org").unwrap();
            assert_eq!(e.diagnosis(), expected);
            assert_eq!(e.days_left, Some(days));
        }
    }
    #[test]
    fn incomplete_and_mismatch_are_distinct() {
        let (_, unknown) = parse("epoch 10\n", "example.org").unwrap();
        assert_eq!(unknown.diagnosis(), "unknown");
        assert!(super::super::provider::certificate(
            super::super::provider::Provider::Qwen,
            &unknown,
            "en"
        )
        .is_none());
        let (_, future) = parse("epoch 10\nnotBefore 11\nnotAfter 100\n", "example.org").unwrap();
        assert_eq!(future.diagnosis(), "future");
        let (_,e)=parse("epoch 10\nnotBefore 1\nnotAfter 100\nsan DNS:*.secret.example\nsource private\ncount 2","a.b.secret.example").unwrap();
        assert_eq!(e.diagnosis(), "mismatch");
        assert_eq!(e.source, "unknown");
        let req = super::super::provider::certificate(
            super::super::provider::Provider::DeepSeek,
            &e,
            "en",
        )
        .unwrap();
        assert!(!req.body.contains("secret.example") && !req.body.contains("private"));
    }
}
