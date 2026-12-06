#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AclFailure {
    #[error("Authentication required")]
    AuthenticationRequired,
    #[error("{0}")]
    CredentialRejected(String),
    #[error("Share link password required")]
    ShareLinkPasswordRequired { link_name: Option<String> },
    #[error("{}", .0.as_deref().unwrap_or("Permission denied"))]
    PermissionDenied(Option<String>),
    #[error("{0} unavailable")]
    ResourceUnavailable(String),
    #[error("{0}")]
    InvalidAclRequest(String),
}

impl AclFailure {
    pub fn credential_rejected() -> Self {
        AclFailure::CredentialRejected("Credential rejected".to_owned())
    }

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
