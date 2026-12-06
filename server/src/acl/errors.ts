export abstract class AclFailure extends Error {
  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class AuthenticationRequiredError extends AclFailure {
  constructor() {
    super("Authentication required");
  }
}

export class CredentialRejectedError extends AclFailure {
  constructor(message = "Credential rejected") {
    super(message);
  }
}

export class ShareLinkPasswordRequiredError extends CredentialRejectedError {
  readonly linkName: string | null;

  constructor(linkName: string | null) {
    super("Share link password required");
    this.linkName = linkName;
  }
}

export class PermissionDeniedError extends AclFailure {
  readonly detail: string | undefined;

  constructor(detail?: string) {
    super(detail ?? "Permission denied");
    this.detail = detail;
  }
}

export class ResourceUnavailableError extends AclFailure {
  readonly resource: string;

  constructor(resource: string) {
    super(`${resource} unavailable`);
    this.resource = resource;
  }
}

export class InvalidAclRequestError extends AclFailure {
  constructor(message: string) {
    super(message);
  }
}

export function isAccessDenied(error: unknown): error is AclFailure {
  return error instanceof AclFailure;
}
