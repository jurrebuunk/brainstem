/*
 * Single sign-on through OpenID Connect.
 *
 * `auth_users.oidc_issuer` / `oidc_subject` link an account to its
 * identity at the provider (the ID token's iss and sub). Such accounts
 * are created on first sign-in, have no usable password and get their
 * roles from the provider on every sign-in.
 *
 * `auth_oidc_states` holds a sign-in in flight: the state sent to the
 * provider with its nonce, PKCE verifier and where to return. A row is
 * consumed by the callback, so any API replica can finish the flow.
 *
 * `auth_sessions.id_token` keeps the ID token of an SSO session as the
 * id_token_hint for signing out at the provider.
 */
export function createMigration() {
  return {
    async up(db) {
      await db.schema.alterTable("auth_users")
        .addColumn("oidc_issuer", "text")
        .execute();
      await db.schema.alterTable("auth_users")
        .addColumn("oidc_subject", "text")
        .execute();
      await db.schema.createIndex("auth_users_oidc_idx").ifNotExists()
        .on("auth_users").columns(["oidc_issuer", "oidc_subject"]).unique()
        .execute();

      await db.schema.alterTable("auth_sessions")
        .addColumn("id_token", "text")
        .execute();

      await db.schema.createTable("auth_oidc_states").ifNotExists()
        .addColumn("state", "text", col => col.primaryKey())
        .addColumn("nonce", "text", col => col.notNull())
        .addColumn("code_verifier", "text", col => col.notNull())
        .addColumn("return_to", "text", col => col.notNull())
        .addColumn("created_at", "text", col => col.notNull())
        .addColumn("expires_at", "text", col => col.notNull())
        .execute();
      await db.schema.createIndex("auth_oidc_states_expires_idx").ifNotExists()
        .on("auth_oidc_states").column("expires_at").execute();
    },

    async down(db) {
      await db.schema.dropTable("auth_oidc_states").ifExists().execute();
      await db.schema.dropIndex("auth_users_oidc_idx").ifExists().execute();
      await db.schema.alterTable("auth_sessions").dropColumn("id_token").execute();
      await db.schema.alterTable("auth_users").dropColumn("oidc_subject").execute();
      await db.schema.alterTable("auth_users").dropColumn("oidc_issuer").execute();
    }
  };
}
