use std::path::Path;
use std::process::{Output, Stdio};

use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::{Error, Result};

async fn run(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<Output> {
    let mut child = Command::new("git")
        .args(args)
        .current_dir(dir)
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let pipe = child.stdin.take();
    let feed = async move {
        if let Some((mut pipe, data)) = pipe.zip(stdin) {
            pipe.write_all(data).await?;
            pipe.shutdown().await?;
        }
        std::io::Result::Ok(())
    };
    let (fed, output) = tokio::join!(feed, child.wait_with_output());
    let output = output?;
    // Git that exits early closes the pipe; its own exit status explains why.
    if output.status.success() {
        fed?;
    }
    Ok(output)
}

pub(crate) async fn git(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<String> {
    let output = run(dir, args, stdin).await?;
    if !output.status.success() {
        return Err(Error::other(format!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Output of a lookup, `None` when git refuses it because the named object does not exist.
pub(crate) async fn lookup(dir: &Path, args: &[&str]) -> Result<Option<Vec<u8>>> {
    let output = run(dir, args, None).await?;
    Ok(output.status.success().then_some(output.stdout))
}

pub(crate) async fn lookup_text(dir: &Path, args: &[&str]) -> Result<Option<String>> {
    Ok(lookup(dir, args).await?.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
}
