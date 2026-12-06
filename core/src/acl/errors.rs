//! Expected failures from ACL evaluation. Port of `server/src/acl/errors.ts`.
//!
//! The data layer never raises these itself (it makes no decisions); they exist
//! so a consumer implementing guards over this crate shares the TS vocabulary.

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AclFailure {
    /// No identity was available for an operation that requires one.
    #[error("Authentication required")]
    AuthenticationRequired,
    /// A credential was presented but could not be authenticated.
    #[error("{0}")]
    CredentialRejected(String),
    /// A share exists but its password was absent or rejected.
    #[error("Share link password required")]
    ShareLinkPasswordRequired { link_name: Option<String> },
    /// The known identity does not hold the permission an operation requires.
    #[error("{}", .0.as_deref().unwrap_or("Permission denied"))]
    PermissionDenied(Option<String>),
    /// A resource is absent or deliberately unavailable to the caller.
    #[error("{0} unavailable")]
    ResourceUnavailable(String),
    /// ACL input violates a domain constraint.
    #[error("{0}")]
    InvalidAclRequest(String),
}

impl AclFailure {
    /// `new CredentialRejectedError()` with its default message.
    pub fn credential_rejected() -> Self {
        AclFailure::CredentialRejected("Credential rejected".to_owned())
    }

    /// Whether this is a `CredentialRejectedError` (which includes the
    /// share-link-password subclass).
    pub fn is_credential_rejection(&self) -> bool {
        matches!(
            self,
            AclFailure::CredentialRejected(_) | AclFailure::ShareLinkPasswordRequired { .. }
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages() {
        assert_eq!(AclFailure::AuthenticationRequired.to_string(), "Authentication required");
        assert_eq!(AclFailure::credential_rejected().to_string(), "Credential rejected");
        assert_eq!(AclFailure::PermissionDenied(None).to_string(), "Permission denied");
        assert_eq!(AclFailure::PermissionDenied(Some("no".into())).to_string(), "no");
        assert_eq!(AclFailure::ResourceUnavailable("Space".into()).to_string(), "Space unavailable");
        assert!(AclFailure::ShareLinkPasswordRequired { link_name: None }.is_credential_rejection());
    }
}
