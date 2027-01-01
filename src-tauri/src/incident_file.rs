//! Shared, inert file format for the desktop client and offline terminal reader.
use serde::{Deserialize, Serialize};

pub const LIMIT: usize = 8 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Incident {
    pub version: u8,
    pub title: String,
    pub context: String,
    pub at: u64,
    pub redactions: u32,
    pub panels: Vec<Panel>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Panel {
    pub title: String,
    pub filter: String,
    pub rows: Vec<Entry>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub at: u64,
    pub source: String,
    pub body: String,
}

impl Incident {
    pub fn valid(&self) -> bool {
        let valid_time = |at: u64| at <= 253402300799999;
        self.version == 1
            && valid_time(self.at)
            && self.context.len() <= 1024
            && self.title.len() <= 1024
            && (1..=32).contains(&self.panels.len())
            && self.panels.iter().map(|p| p.rows.len()).sum::<usize>() <= 6000
            && self.panels.iter().all(|p| {
                p.title.len() <= 1024
                    && p.filter.len() <= 4096
                    && p.rows.iter().all(|r| {
                        valid_time(r.at) && r.body.len() <= 262144 && r.source.len() <= 1024
                    })
            })
    }
}
