# @vektorapp/identity

Sign-in, accounts and groups. It knows nothing of Vektor: the server picks a
provider, hands it a database and a logger, and only uses the `Identity` it gets back.

```ts
createIdentity(oidc({ AUTH_ISSUER, … }), { db, logger, onGroupsChanged });
```

| Provider | Signs people in |
|---|---|
| `builtIn(config)` | here, with better-auth: email, Google, one OAuth provider, peers |
| `oidc(config)` | at an outside OIDC issuer |
| `noAuth(everyoneIs, key?)` | never; everyone is the same person, or with a key only whoever brings it |

## Adding a provider

1. Write `src/<name>.ts` exporting a function that takes the provider's settings
   and returns a `CreateProvider`. `noAuth.ts` is the smallest example.
2. Export it from `src/index.ts`.
3. Choose it in `server/src/services/identityProvider.ts`, and read its settings
   in `server/src/config.ts`.

Accounts have to end up in the `user` table, because names, groups and mentions
are read from there.

A provider that trusts a signed token on every request, such as a proxy that
signs people in before the request arrives, has little left to write:

- `verifyToken` (`tokens.ts`) checks signature, issuer, audience and expiry, and
  returns the claims, or null.
- `identityFromClaims` (`accounts.ts`) creates or updates the account and returns
  what `resolve` has to answer.
- `signInPath` returns null when there is no page to send people to.
- `handle` answers `GET /api/auth/get-session` with `{ user, session }` or null.
  `POST /api/auth/sign-out` may return a `url` that the browser then opens.
- `bearer: true` belongs in the answer only when the token came in the
  `Authorization` header; otherwise Vektor's own tokens stop working there.
- Set `email_verified` in the claims when the issuer vouches for the address but
  does not say so: notification emails only go to verified addresses.
- An account is found by the token's `sub`. Someone who already has an account
  with the same email from another provider is refused, unless `linkByEmail` is
  set; then the `sub` is linked to that account.
