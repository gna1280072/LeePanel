use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
pub struct Resources {
    pub cpu_pct: Option<u32>,
    pub cores: Option<u32>,
    pub load: Option<[f64; 3]>,
    pub memory_pct: Option<u32>,
    pub swap_pct: Option<u32>,
    pub swap_disabled: bool,
    pub root_pct: Option<u32>,
    pub inode_pct: Option<u32>,
    pub alerts: Vec<&'static str>,
}

fn numbers<T: std::str::FromStr, const N: usize>(value: &str) -> Option<[T; N]> {
    value
        .split_whitespace()
        .map(|n| n.parse().ok())
        .collect::<Option<Vec<_>>>()?
        .try_into()
        .ok()
}

fn used(total: u64, free: u64) -> Option<u32> {
    if total == 0 || free > total {
        return None;
    }
    Some(((total - free) as u128 * 100 / total as u128) as u32)
}

// Linux ticks: user, nice, system, idle, iowait, irq, softirq, steal.
// Avoid counting guest ticks twice or treating I/O waits as CPU execution.
fn cpu(start: &str, end: &str) -> Option<u32> {
    let a = numbers::<u64, 8>(start)?;
    let b = numbers::<u64, 8>(end)?;
    let mut total = 0u64;
    let mut idle = 0u64;
    for i in 0..8 {
        let delta = b[i].checked_sub(a[i])?;
        total = total.checked_add(delta)?;
        if i == 3 || i == 4 {
            idle += delta;
        }
    }
    used(total, idle)
}

pub fn parse(data: &str) -> Option<(i64, Resources)> {
    let field = |key: &str| {
        data.lines()
            .filter_map(|line| line.split_once(' '))
            .find(|(k, _)| *k == key)
            .map(|(_, v)| v.trim())
            .unwrap_or("")
    };
    let captured = field("epoch")
        .parse::<i64>()
        .ok()
        .filter(|n| (1..4_102_444_800).contains(n))?;
    let pct = |name| {
        field(name)
            .strip_suffix('%')?
            .parse::<u32>()
            .ok()
            .filter(|v| *v <= 100)
    };
    let kib = |name| field(name).parse::<u64>().ok();
    let swap = kib("SwapTotal:");
    let mut r = Resources {
        cpu_pct: cpu(field("start"), field("end")),
        cores: field("cores").parse::<u32>().ok().filter(|v| *v > 0),
        load: numbers::<f64, 3>(field("load"))
            .filter(|v| v.iter().all(|n| n.is_finite() && *n >= 0.0 && *n < 1e9)),
        memory_pct: kib("MemTotal:")
            .zip(kib("MemAvailable:"))
            .and_then(|(t, f)| used(t, f)),
        swap_pct: swap.zip(kib("SwapFree:")).and_then(|(t, f)| used(t, f)),
        swap_disabled: swap == Some(0),
        root_pct: pct("root"),
        inode_pct: pct("inodes"),
        alerts: vec![],
    };
    for (key, value) in [
        ("root", r.root_pct),
        ("inode", r.inode_pct),
        ("memory", r.memory_pct),
        ("cpu", r.cpu_pct),
        ("swap", r.swap_pct),
    ] {
        if value.is_some_and(|v| v >= 90) {
            r.alerts.push(key);
        }
    }
    if let (Some(load), Some(cores)) = (r.load, r.cores) {
        if load[0] >= cores as f64 {
            r.alerts.push("load");
        }
    }
    Some((captured, r))
}

impl Resources {
    pub fn available(&self) -> [bool; 3] {
        [
            self.cpu_pct.is_some() || self.load.is_some(),
            self.memory_pct.is_some() || self.swap_pct.is_some(),
            self.root_pct.is_some() || self.inode_pct.is_some(),
        ]
    }
    pub fn diagnosis(&self) -> &'static str {
        if !self.alerts.is_empty() {
            "attention"
        } else if self.cpu_pct.is_none()
            || self.cores.is_none()
            || self.load.is_none()
            || self.memory_pct.is_none()
            || (self.swap_pct.is_none() && !self.swap_disabled)
            || self.root_pct.is_none()
            || self.inode_pct.is_none()
        {
            "incomplete"
        } else {
            "normal"
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const NORMAL:&str="epoch 1735689600\nstart 20 0 10 15 0 0 0 0\nend 40 0 20 65 20 0 0 0\ncores 2\nload 1.99 1.10 0.01\nMemTotal: 1000\nMemAvailable: 110\nSwapTotal: 0\nSwapFree: 0\nroot 80%\ninodes 42%\n";
    #[test]
    fn snapshot_and_thresholds() {
        let (_, r) = parse(NORMAL).unwrap();
        assert_eq!(r.cpu_pct, Some(30));
        assert_eq!(r.memory_pct, Some(89));
        assert_eq!(r.diagnosis(), "normal");
        assert!(r.swap_disabled && r.swap_pct.is_none());
        let (_, r) = parse(
            &NORMAL
                .replace("1.99", "2.00")
                .replace("110", "100")
                .replace("42%", "100%")
                .replace("80%", "90%")
                .replace("SwapTotal: 0", "SwapTotal: 10"),
        )
        .unwrap();
        assert_eq!(r.alerts, ["root", "inode", "memory", "swap", "load"]);
        assert_eq!(r.diagnosis(), "attention");
    }
    #[test]
    fn missing_metrics_never_mean_healthy() {
        let (_, r) =
            parse("epoch 3\nload NaN 2 3\nroot 101%\ninodes -\nMemTotal: 8\nMemAvailable: 10\n")
                .unwrap();
        assert_eq!(r.available(), [false; 3]);
        assert_eq!(r.diagnosis(), "incomplete");
        assert!(parse("epoch -1").is_none());
    }
    #[test]
    fn counter_reset_or_zero_delta_is_unknown() {
        let row = "100 0 0 10 0 0 0 0";
        assert_eq!(cpu(row, row), None);
        assert_eq!(cpu(row, "90 0 0 100 0 0 0 0"), None);
        assert_eq!(cpu(row, "190 0 0 20 0 0 0 0"), Some(90));
    }
}
