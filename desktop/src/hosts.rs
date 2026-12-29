//! The Vektor servers the app can show, by origin: the one it runs itself on this Mac, the one it
//! was built against, and those added in the host picker. Pages may only switch between these.

use std::path::PathBuf;

use gpui::{App, Global};
use url::{Host, Url};

use crate::local;
use crate::mounts::{load, support_dir, write};

pub struct Hosts {
    pub built_in: String,
    pub added: Vec<String>,
}

impl Global for Hosts {}

fn hosts_path() -> PathBuf {
    support_dir().join("hosts.json")
}

/// `scheme://host[:port]`, or `None` for URLs without a host, e.g. `about:blank`.
pub fn origin_of(url: &str) -> Option<String> {
    let origin = Url::parse(url).ok()?.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

pub fn is_local(url: &str) -> bool {
    origin_of(url).as_deref() == Some(local::ORIGIN)
}

/// What people call the host: `host[:port]`, or the computer they sit at.
pub fn label(origin: &str) -> String {
    if origin == local::ORIGIN {
        return "This Mac".into();
    }
    let (_, authority) = origin.split_once("://").expect("origin has a scheme");
    authority.into()
}

pub fn init(built_in: &str, cx: &mut App) {
    cx.set_global(Hosts {
        built_in: origin_of(built_in).expect("VEKTOR_URL has no host"),
        added: load(hosts_path()),
    });
}

impl Hosts {
    pub fn all(&self) -> Vec<String> {
        let mut hosts = vec![local::ORIGIN.to_string(), self.built_in.clone()];
        for host in &self.added {
            if !hosts.contains(host) {
                hosts.push(host.clone());
            }
        }
        hosts
    }

    /// The origin of `url` if it is one of the hosts.
    pub fn known(&self, url: &str) -> Option<String> {
        origin_of(url).filter(|origin| self.all().contains(origin))
    }

    /// The origin `address` names, remembered from now on, or why it cannot be a host.
    pub fn add(&mut self, address: &str) -> Result<String, String> {
        let address = address.trim();
        if address.is_empty() {
            return Err("Enter the host's address.".into());
        }
        let url = match address.contains("://") {
            true => Url::parse(address),
            false => Url::parse(&format!("https://{address}")),
        }
        .map_err(|_| "That is not a host address.")?;
        let loopback = match url.host() {
            Some(Host::Domain(name)) => name == "localhost",
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            None => return Err("That is not a host address.".into()),
        };
        if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
            return Err("Only https hosts are supported.".into());
        }
        let origin = url.origin().ascii_serialization();
        if !self.all().contains(&origin) {
            self.added.push(origin.clone());
            write(hosts_path(), &self.added);
        }
        Ok(origin)
    }

    pub fn remove(&mut self, origin: &str) {
        self.added.retain(|host| host != origin);
        write(hosts_path(), &self.added);
    }

    /// As the page reads it (`NativeHosts` in `server/src/utils/nativeApp.ts`).
    pub fn payload(&self, current: &str) -> String {
        serde_json::json!({ "hosts": self.all(), "current": current, "local": local::ORIGIN })
            .to_string()
    }
}
