//! Standalone harness: exercises the data layer against a vektor data directory
//! (the same one the TS server uses, configured through the same env vars) or
//! a fresh one, without the TS server.

use std::path::PathBuf;

use bytes::Bytes;
use clap::{Parser, Subcommand};
use vektor_core::blob::list_all_files;
use vektor_core::documents::serialization::{
    content_from_doc, doc_from_content, CollaborationContentFormat,
};
use vektor_core::platform::config::Config;
use vektor_core::platform::locator::LocalSpaces;
use vektor_core::platform::spaces::get_space;
use vektor_core::platform::state::Platform;
use vektor_core::documents::store::{
    get_document, get_document_by_slug, get_document_content, list_documents, ListDocumentsOptions,
};

#[derive(Parser)]
#[command(name = "vektor-core", about = "Exercise the vektor data layer headlessly")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List the spaces of the local data directory (`<data>/spaces/*.db`).
    Spaces,
    /// List a space's live documents, newest first, as JSON lines.
    Docs {
        space: String,
        #[arg(long, default_value_t = 50)]
        limit: usize,
        #[arg(long = "type")]
        document_type: Option<String>,
    },
    /// Print one document (by id or slug) as JSON, with `--content` its stored content.
    Doc {
        space: String,
        id_or_slug: String,
        #[arg(long)]
        content: bool,
    },
    /// Run stored HTML through the codec (HTML -> Y.Doc -> HTML) and print the result.
    Roundtrip { file: PathBuf },
    /// Blob store operations on a space.
    Blob {
        #[command(subcommand)]
        command: BlobCommand,
    },
}

#[derive(Subcommand)]
enum BlobCommand {
    Put { space: String, key: String, file: PathBuf },
    Get { space: String, key: String },
    Stat { space: String, key: String },
    Ls {
        space: String,
        #[arg(long)]
        prefix: Option<String>,
    },
    Rm { space: String, key: String },
}

type AnyResult<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn not_found(what: &str) -> ! {
    eprintln!("not found: {what}");
    std::process::exit(1);
}

#[tokio::main]
async fn main() -> AnyResult<()> {
    let cli = Cli::parse();

    // The codec needs no platform.
    if let Command::Roundtrip { file } = &cli.command {
        let html = std::fs::read_to_string(file)?;
        let doc = doc_from_content(CollaborationContentFormat::Html, &html);
        println!("{}", content_from_doc(CollaborationContentFormat::Html, &doc));
        return Ok(());
    }

    let platform = Platform::open(Config::from_env()).await?;

    match cli.command {
        Command::Roundtrip { .. } => unreachable!(),
        Command::Spaces => {
            let local = LocalSpaces::new(platform.config.local_spaces_directory());
            for id in local.list_space_ids()? {
                match get_space(&platform, &id).await? {
                    Some(space) => println!("{}\t{}\t{}", space.id, space.slug, space.name),
                    None => println!("{id}\t-\t-"),
                }
            }
        }
        Command::Docs { space, limit, document_type } => {
            let store = platform.open_space_store(&space).await?;
            let listing = list_documents(
                &store,
                ListDocumentsOptions {
                    limit: Some(limit),
                    document_type,
                    count_total: true,
                    ..Default::default()
                },
            )
            .await?;
            for document in &listing.documents {
                println!("{}", serde_json::to_string(document)?);
            }
            eprintln!("{} shown, total {}", listing.documents.len(), listing.total);
        }
        Command::Doc { space, id_or_slug, content } => {
            let store = platform.open_space_store(&space).await?;
            let document = match get_document(&store, &id_or_slug).await? {
                Some(document) => document,
                None => match get_document_by_slug(&store, &id_or_slug).await? {
                    Some(document) => document,
                    None => not_found(&id_or_slug),
                },
            };
            println!("{}", serde_json::to_string_pretty(&document)?);
            if content {
                match get_document_content(&store, &document.id).await? {
                    Some(text) => println!("{text}"),
                    None => not_found("content"),
                }
            }
        }
        Command::Blob { command } => {
            let blobs = platform.blobs.clone();
            match command {
                BlobCommand::Put { space, key, file } => {
                    let url = blobs.put(&space, &key, Bytes::from(std::fs::read(file)?)).await?;
                    println!("{url}");
                }
                BlobCommand::Get { space, key } => match blobs.read(&space, &key).await? {
                    Some(bytes) => {
                        use std::io::Write;
                        std::io::stdout().write_all(&bytes)?;
                    }
                    None => not_found(&key),
                },
                BlobCommand::Stat { space, key } => match blobs.stat(&space, &key).await? {
                    Some(s) => println!("{} bytes, {}, {:?}", s.size, s.etag, s.updated_at),
                    None => not_found(&key),
                },
                BlobCommand::Ls { space, prefix } => {
                    for file in list_all_files(blobs.as_ref(), &space, prefix).await? {
                        println!("{:>10}  {}", file.size, file.key);
                    }
                }
                BlobCommand::Rm { space, key } => blobs.delete(&space, &key).await?,
            }
        }
    }
    Ok(())
}
