use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, FixedOffset, NaiveDateTime, TimeZone};
use serde::Serialize;

#[derive(Clone, Default, Serialize, Debug)]
pub struct Sample {
    pub state: &'static str,
    pub truncated: bool,
    pub unknown: u32,
    pub recent: u32,
}

#[derive(Clone, Default, Serialize, Debug)]
pub struct Evidence {
    pub nginx: &'static str,
    pub access: Sample,
    pub error: Sample,
    pub http_502: u32,
    pub refused: u32,
    pub timed_out: u32,
    pub missing_socket: u32,
}

impl Evidence {
    pub fn diagnosis(&self) -> &'static str {
        if self.http_502 == 0 {
            return if self.access.recent == 0 {
                "insufficient"
            } else {
                "no502"
            };
        }
        match (
            self.refused > 0,
            self.timed_out > 0,
            self.missing_socket > 0,
        ) {
            (true, false, false) => "refusal",
            (false, true, false) => "timeout",
            (false, false, true) => "socket",
            (false, false, false) => "unmapped",
            _ => "mixed",
        }
    }
}

fn access_line(line: &str) -> Option<(i64, bool)> {
    // Combined / common format. Never search URLs, referrers or user agents for status codes.
    let (_, rest) = line.split_once('[')?;
    let (timestamp, request) = rest.split_once("] \"")?;
    let ts = DateTime::parse_from_str(timestamp, "%d/%b/%Y:%H:%M:%S %z").ok()?;
    let (_, fields) = request.split_once("\" ")?;
    let status = fields.split_whitespace().next()?.parse::<u16>().ok()?;
    (100..600)
        .contains(&status)
        .then_some((ts.timestamp(), status == 502))
}

fn error_line(line: &str, offset: FixedOffset) -> Option<(i64, &str)> {
    let dt = NaiveDateTime::parse_from_str(line.get(..19)?, "%Y/%m/%d %H:%M:%S").ok()?;
    let ts = offset.from_local_datetime(&dt).single()?.timestamp();
    let (_, message) = line.get(19..)?.strip_prefix(" [")?.split_once("] ")?;
    // Exclude all client-supplied request fields.
    Some((ts, message.split(", client:").next()?))
}

fn sample(raw: &str, now: i64, mut parse: impl FnMut(&str) -> Option<i64>) -> Option<Sample> {
    let mut result = Sample::default();
    if matches!(raw, "unavailable" | "unverified") {
        result.state = if raw == "unavailable" {
            "unavailable"
        } else {
            "unverified"
        };
        return Some(result);
    }
    let bytes = STANDARD.decode(raw.strip_prefix("ok:")?).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let mut lines = text.lines();
    if bytes.len() > 65536 {
        result.truncated = true;
        lines.next();
    }
    result.state = "ok";
    for (idx, line) in lines.rev().enumerate() {
        if idx == 200 {
            result.truncated = true;
            break;
        }
        match parse(line) {
            Some(ts) if ts > now => result.unknown += 1,
            Some(ts) if ts > now - 300 => result.recent += 1,
            None => result.unknown += 1,
            _ => {}
        }
    }
    Some(result)
}

pub fn parse(raw: &str) -> Option<(i64, Evidence)> {
    let (header, body) = raw.split_once("\nEND_STATE\n")?;
    let mut lines = header.lines();
    let (epoch, zone) = lines.next()?.split_once(' ')?;
    let now = epoch
        .parse::<i64>()
        .ok()
        .filter(|v| (1..4_102_444_800).contains(v))?;
    let offset = *DateTime::parse_from_str(&format!("2000-01-01 00:00:00 {zone}"), "%F %T %z")
        .ok()?
        .offset();
    let mut ev = Evidence {
        nginx: match lines.next() {
            Some("active") => "active",
            Some("inactive" | "failed") => "inactive",
            _ => "unknown",
        },
        ..Default::default()
    };
    let mut logs = body.lines();
    ev.access = sample(logs.next()?, now, |line| {
        let (ts, bad) = access_line(line)?;
        if ts > now - 300 && ts <= now && bad {
            ev.http_502 += 1;
        }
        Some(ts)
    })?;
    ev.error = sample(logs.next()?, now, |line| {
        let (ts, msg) = error_line(line, offset)?;
        if ts > now - 300 && ts <= now && msg.contains("upstream") {
            if msg.contains("Connection refused") {
                ev.refused += 1;
            } else if msg.contains("upstream timed out") {
                ev.timed_out += 1;
            } else if msg.contains("unix:") && msg.contains("No such file or directory") {
                ev.missing_socket += 1;
            }
        }
        Some(ts)
    })?;
    Some((now, ev))
}

#[cfg(test)]
mod tests {
    use super::*;
    const ACCESS: &str =
        r#"127.0.0.1 - - [01/Jan/2025:08:00:00 +0800] "GET /private HTTP/1.1" 502 32"#;
    fn report(a: &str, e: &str) -> Evidence {
        let log = format!(
            "1735689600 +0800\nactive\nEND_STATE\nok:{}\nok:{}\n",
            STANDARD.encode(a),
            STANDARD.encode(e)
        );
        parse(&log).unwrap().1
    }
    #[test]
    fn classified_without_disclosing_text() {
        for (reason,expected) in [
            ("connect() failed (111: Connection refused) while connecting to upstream","refusal"),
            ("upstream timed out","timeout"),
            ("connect() to unix:/private failed (2: No such file or directory) while connecting to upstream","socket"),
            ("other, client: 1, request: upstream timed out","unmapped")
        ] {
            let ev=report(ACCESS,&format!("2025/01/01 08:00:00 [error] 1#1: {reason}"));
            assert_eq!(ev.diagnosis(),expected);
            assert!(!serde_json::to_string(&ev).unwrap().contains("private"));
        }
    }
    #[test]
    fn only_recent_samples() {
        let ev = report(
            &format!(
                "{}\n{}\ninvalid",
                ACCESS.replace("08:00:00", "07:55:00"),
                ACCESS.replace("08:00:00", "08:00:01")
            ),
            "",
        );
        assert_eq!(ev.access.unknown, 2);
        assert_eq!(ev.diagnosis(), "insufficient");
        let ev = report(
            &format!(
                "{ACCESS}\n{}",
                (ACCESS.replace("502 32", "200 502") + "\n").repeat(200)
            ),
            "",
        );
        assert!(ev.access.truncated);
        assert_eq!(ev.diagnosis(), "no502");
    }
    #[test]
    fn absent_data_is_not_success() {
        let (_, ev) = parse("1735689600 +0000\nEND_STATE\nunverified\nunavailable\n").unwrap();
        assert_eq!(ev.nginx, "unknown");
        assert_eq!(ev.access.state, "unverified");
        assert_eq!(ev.diagnosis(), "insufficient");
        assert!(parse("bad").is_none());
    }
}
