use crate::acl::actor::Actor;
use crate::acl::permissions::{Permission, ResourceType};
use crate::acl::store::{grant_permission, AclGrantee};
use crate::db::SpaceStore;
use crate::documents::types::slugify;
use crate::space::spaces::{create_space_metadata, read_space, update_space_metadata, Space};
use crate::{Error, Result};

use super::locator::SpaceLocation;
use super::state::Platform;

pub const RESERVED_SPACE_SLUGS: &[&str] = &[
    "404",
    "desktop-login",
    "docs",
    "login",
    "new",
    "spaces",
    "api",
    ".well-known",
    "metrics",
    "assets",
    "onboarding",
    "favicon.ico",
    "robots.txt",
    "manifest.json",
    "manifest.dev.json",
    "sw.js",
    "llms.txt",
    "favicon_dark.png",
    "favicon_light.png",
    "favicon_dev.png",
    "180x180.png",
    "180x180_dev.png",
    "192x192.png",
    "192x192_dev.png",
    "512x512.png",
    "512x512_dev.png",
];

pub fn is_reserved_space_slug(slug: &str) -> bool {
    let lower = slug.to_lowercase();
    RESERVED_SPACE_SLUGS.contains(&lower.as_str())
}

pub fn space_slug_rejection(input: &str) -> Option<String> {
    let trimmed = input.trim();
    let slug = slugify(trimmed);
    if slug.is_empty() {
        return Some("Slug must contain at least one lowercase letter or number".to_owned());
    }
    if slug != trimmed.to_lowercase() {
        return Some(format!(
            "Slug must be lowercase letters, numbers and single inner hyphens — try \"{slug}\""
        ));
    }
    if is_reserved_space_slug(&slug) {
        return Some(format!("\"{slug}\" is reserved by Vektor — pick another slug"));
    }
    None
}

pub fn resolve_space_slug(input: &str) -> Result<String> {
    match space_slug_rejection(input) {
        Some(rejection) => Err(Error::Invalid(rejection)),
        None => Ok(input.trim().to_lowercase()),
    }
}

#[derive(Debug, Clone, Default)]
pub struct NewSpace<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub slug: &'a str,
    pub creator_name: Option<String>,
    pub preferences: &'a [(String, String)],
}

impl Platform {
    pub async fn create_space(&self, actor: Actor, location: &SpaceLocation, new: NewSpace<'_>) -> Result<Space> {
        let created_by = actor.creator()?.to_owned();
        let platform = self;
        let slug = resolve_space_slug(new.slug)?;
        let store = platform.create_space_store(new.id, location).await?.with_actor(actor);
        let now = store.now_secs();
        let created = async {
            let preferences =
                create_space_metadata(&store, new.id, new.name, &slug, new.preferences)
                    .await?;
            let grantee = AclGrantee { target_name: new.creator_name.clone(), ..AclGrantee::user(&created_by) };
            grant_permission(
                &store,
                ResourceType::Space,
                new.id,
                &grantee,
                Permission::Owner.as_str(),
            )
            .await?;
            Ok::<_, Error>(preferences)
        }
        .await;
        let preferences = match created {
            Ok(preferences) => preferences,
            Err(error) => {
                platform.close_space(new.id);
                return Err(error);
            }
        };

        Ok(Space {
            id: new.id.to_owned(),
            name: new.name.to_owned(),
            slug,
            created_by,
            preferences,
            created_at: now,
            updated_at: now,
            user_role: None,
            member_count: None,
            admin_access: None,
            user_preferences: None,
        })
    }

    pub async fn get_space(&self, id: &str) -> Result<Option<Space>> {
        match self.open_space_store(id).await {
            Ok(store) => read_space(&store).await,
            Err(Error::NotFound(_)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub async fn purge_space(&self, space_id: &str) -> Result<()> {
        self.close_space(space_id);
        self.blobs.delete_all(space_id).await?;
        self.transform_cache.delete_all(space_id).await?;
        Ok(())
    }
}

pub(crate) async fn update_space(
    store: &SpaceStore,
    name: &str,
    slug: &str,
    preferences: Option<&[(String, String)]>,
) -> Result<Option<Space>> {
    let Some(existing) = read_space(store).await? else {
        return Ok(None);
    };
    let slug = if slug != existing.slug { resolve_space_slug(slug)? } else { slug.to_owned() };
    let now = store.now_secs();
    update_space_metadata(store, name, &slug, preferences).await?;

    let mut updated_preferences = existing.preferences;
    for (key, value) in preferences.unwrap_or_default() {
        updated_preferences.insert(key.clone(), value.clone().into());
    }
    Ok(Some(Space { name: name.to_owned(), slug, preferences: updated_preferences, updated_at: now, ..existing }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert_eq!(space_slug_rejection("my-team"), None);
        assert_eq!(space_slug_rejection("  My-Team "), None);
        assert_eq!(resolve_space_slug("  My-Team ").unwrap(), "my-team");
        assert!(space_slug_rejection("my team").unwrap().contains("try \"my-team\""));
        assert!(space_slug_rejection("my-team-").is_some());
        assert!(space_slug_rejection("---").unwrap().starts_with("Slug must contain"));
        assert!(space_slug_rejection("api").unwrap().contains("reserved"));
        assert!(is_reserved_space_slug("API"));
    }
}
