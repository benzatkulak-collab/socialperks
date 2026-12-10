/**
 * Database Schema Definition for Social Perks
 * ─────────────────────────────────────────────
 * This maps directly to a Prisma schema.
 * When ready to migrate: convert these to schema.prisma format.
 *
 * Conventions:
 * - All tables use UUID primary keys
 * - All timestamps are ISO 8601 stored as TIMESTAMPTZ
 * - Soft deletes via deleted_at where applicable
 * - snake_case for column names (Prisma will map to camelCase in the client)
 * - Foreign keys always have ON DELETE behavior specified
 */

// ─── Column Type Helpers ─────────────────────────────────────────────────────

type ColumnType =
  | "uuid"
  | "text"
  | "varchar(255)"
  | "varchar(50)"
  | "varchar(100)"
  | "int"
  | "bigint"
  | "decimal(10,2)"
  | "decimal(5,4)"
  | "float"
  | "boolean"
  | "timestamptz"
  | "jsonb"
  | "text[]";

interface Column {
  readonly type: ColumnType;
  readonly nullable: boolean;
  readonly default?: string;
  readonly references?: {
    readonly table: string;
    readonly column: string;
    readonly onDelete: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION";
  };
}

interface Index {
  readonly columns: readonly string[];
  readonly unique: boolean;
  readonly name?: string;
}

interface Relation {
  readonly type: "one-to-one" | "one-to-many" | "many-to-one" | "many-to-many";
  readonly table: string;
  readonly foreignKey: string;
  readonly description?: string;
}

interface TableDef {
  readonly columns: Readonly<Record<string, Column>>;
  readonly indexes: readonly Index[];
  readonly relations: readonly Relation[];
}

// ─── Schema Definition ───────────────────────────────────────────────────────

export const SCHEMA = {

  // ═══════════════════════════════════════════════════════════════════════════
  // USERS
  // ═══════════════════════════════════════════════════════════════════════════

  users: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      email: { type: "varchar(255)", nullable: false },
      name: { type: "varchar(255)", nullable: false },
      password_hash: { type: "text", nullable: true },
      role: { type: "varchar(50)", nullable: false, default: "'business_owner'" },
      business_id: {
        type: "uuid",
        nullable: true,
        references: { table: "businesses", column: "id", onDelete: "SET NULL" },
      },
      influencer_id: {
        type: "uuid",
        nullable: true,
        references: { table: "influencers", column: "id", onDelete: "SET NULL" },
      },
      avatar_url: { type: "text", nullable: true },
      email_verified: { type: "boolean", nullable: false, default: "false" },
      email_verified_at: { type: "timestamptz", nullable: true },
      last_login_at: { type: "timestamptz", nullable: true },
      preferences: { type: "jsonb", nullable: false, default: "'{}'" },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
      deleted_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "users_pkey" },
      { columns: ["email"], unique: true, name: "users_email_unique" },
      { columns: ["role"], unique: false, name: "users_role_idx" },
      { columns: ["business_id"], unique: false, name: "users_business_id_idx" },
      { columns: ["influencer_id"], unique: false, name: "users_influencer_id_idx" },
      { columns: ["created_at"], unique: false, name: "users_created_at_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "businesses", foreignKey: "business_id", description: "User belongs to a business (for owners and managers)" },
      { type: "one-to-one", table: "influencers", foreignKey: "influencer_id", description: "User has an influencer profile" },
      { type: "one-to-many", table: "notifications", foreignKey: "user_id", description: "User has many notifications" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // BUSINESSES
  // ═══════════════════════════════════════════════════════════════════════════

  businesses: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      name: { type: "varchar(255)", nullable: false },
      type: { type: "varchar(255)", nullable: false },
      email: { type: "varchar(255)", nullable: false },
      pin: { type: "varchar(100)", nullable: true },
      avatar: { type: "text", nullable: false, default: "''" },
      industry: { type: "varchar(100)", nullable: true },
      size: { type: "varchar(50)", nullable: false, default: "'small'" },
      location: { type: "varchar(255)", nullable: true },
      website: { type: "text", nullable: true },
      social_links: { type: "jsonb", nullable: false, default: "'[]'" },
      plan: { type: "varchar(50)", nullable: false, default: "'free'" },
      description: { type: "text", nullable: true },
      avg_rating: { type: "decimal(5,4)", nullable: true },
      campaign_count: { type: "int", nullable: false, default: "0" },
      verified: { type: "boolean", nullable: false, default: "false" },
      stripe_customer_id: { type: "varchar(255)", nullable: true },
      stripe_subscription_id: { type: "varchar(255)", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
      deleted_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "businesses_pkey" },
      { columns: ["email"], unique: true, name: "businesses_email_unique" },
      { columns: ["type"], unique: false, name: "businesses_type_idx" },
      { columns: ["industry"], unique: false, name: "businesses_industry_idx" },
      { columns: ["size"], unique: false, name: "businesses_size_idx" },
      { columns: ["plan"], unique: false, name: "businesses_plan_idx" },
      { columns: ["location"], unique: false, name: "businesses_location_idx" },
      { columns: ["verified"], unique: false, name: "businesses_verified_idx" },
      { columns: ["created_at"], unique: false, name: "businesses_created_at_idx" },
    ],
    relations: [
      { type: "one-to-many", table: "users", foreignKey: "business_id", description: "Business has many team members" },
      { type: "one-to-many", table: "api_keys", foreignKey: "business_id", description: "Business has many API keys" },
      { type: "one-to-many", table: "webhooks", foreignKey: "business_id", description: "Business has many webhooks" },
      { type: "one-to-many", table: "platform_connections", foreignKey: "business_id", description: "Business has many platform connections" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // INFLUENCERS
  // ═══════════════════════════════════════════════════════════════════════════

  influencers: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      user_id: {
        type: "uuid",
        nullable: false,
        references: { table: "users", column: "id", onDelete: "CASCADE" },
      },
      display_name: { type: "varchar(255)", nullable: false },
      bio: { type: "text", nullable: false, default: "''" },
      follower_count: { type: "int", nullable: false, default: "0" },
      engagement_rate: { type: "decimal(5,4)", nullable: false, default: "0" },
      niches: { type: "text[]", nullable: false, default: "'{}'" },
      location: { type: "varchar(255)", nullable: false, default: "''" },
      rate_card: { type: "jsonb", nullable: false, default: "'{}'" },
      portfolio: { type: "jsonb", nullable: false, default: "'[]'" },
      verified: { type: "boolean", nullable: false, default: "false" },
      tier: { type: "varchar(50)", nullable: false, default: "'micro'" },
      avg_response_time_hours: { type: "float", nullable: true },
      completion_rate: { type: "decimal(5,4)", nullable: true },
      campaigns_completed: { type: "int", nullable: false, default: "0" },
      stripe_connect_id: { type: "varchar(255)", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
      deleted_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "influencers_pkey" },
      { columns: ["user_id"], unique: true, name: "influencers_user_id_unique" },
      { columns: ["tier"], unique: false, name: "influencers_tier_idx" },
      { columns: ["follower_count"], unique: false, name: "influencers_follower_count_idx" },
      { columns: ["engagement_rate"], unique: false, name: "influencers_engagement_rate_idx" },
      { columns: ["verified"], unique: false, name: "influencers_verified_idx" },
      { columns: ["location"], unique: false, name: "influencers_location_idx" },
      { columns: ["created_at"], unique: false, name: "influencers_created_at_idx" },
    ],
    relations: [
      { type: "one-to-one", table: "users", foreignKey: "user_id", description: "Influencer belongs to a user account" },
      { type: "one-to-many", table: "influencer_platforms", foreignKey: "influencer_id", description: "Influencer has many platform connections" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // INFLUENCER PLATFORMS
  // ═══════════════════════════════════════════════════════════════════════════

  influencer_platforms: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      influencer_id: {
        type: "uuid",
        nullable: false,
        references: { table: "influencers", column: "id", onDelete: "CASCADE" },
      },
      platform_id: { type: "varchar(50)", nullable: false },
      handle: { type: "varchar(255)", nullable: false },
      followers: { type: "int", nullable: false, default: "0" },
      engagement_rate: { type: "decimal(5,4)", nullable: false, default: "0" },
      verified: { type: "boolean", nullable: false, default: "false" },
      profile_url: { type: "text", nullable: true },
      last_synced_at: { type: "timestamptz", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "influencer_platforms_pkey" },
      { columns: ["influencer_id", "platform_id"], unique: true, name: "influencer_platforms_influencer_platform_unique" },
      { columns: ["influencer_id"], unique: false, name: "influencer_platforms_influencer_id_idx" },
      { columns: ["platform_id"], unique: false, name: "influencer_platforms_platform_id_idx" },
      { columns: ["handle"], unique: false, name: "influencer_platforms_handle_idx" },
      { columns: ["followers"], unique: false, name: "influencer_platforms_followers_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "influencers", foreignKey: "influencer_id", description: "Platform connection belongs to an influencer" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // CAMPAIGNS (AI-suggested templates, stored for reuse)
  // ═══════════════════════════════════════════════════════════════════════════

  campaigns: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      name: { type: "varchar(255)", nullable: false },
      description: { type: "text", nullable: false },
      actions: { type: "text[]", nullable: false },
      discount_value: { type: "decimal(10,2)", nullable: false },
      discount_type: { type: "varchar(50)", nullable: false },
      category: { type: "varchar(100)", nullable: false },
      tier: { type: "varchar(50)", nullable: false },
      ai_reason: { type: "text", nullable: false },
      business_type: { type: "varchar(255)", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "campaigns_pkey" },
      { columns: ["tier"], unique: false, name: "campaigns_tier_idx" },
      { columns: ["category"], unique: false, name: "campaigns_category_idx" },
      { columns: ["business_type"], unique: false, name: "campaigns_business_type_idx" },
    ],
    // NOTE: the `launched_campaigns` relation was removed — that v1 table was
    // dropped (campaigns are now persisted in `launched_campaign_state`, which
    // does not carry a from_suggestion FK).
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // API KEYS
  // ═══════════════════════════════════════════════════════════════════════════

  api_keys: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      // The app's business id (biz_<user id>), which is not a uuid, and has no
      // row in businesses. As a uuid with a foreign key it refused every key;
      // an existing database is changed by changeApiKeysBusinessIdToText
      // (migrate.ts).
      business_id: { type: "text", nullable: true },
      agent_name: { type: "varchar(255)", nullable: false },
      key_hash: { type: "varchar(255)", nullable: false },
      key_prefix: { type: "varchar(50)", nullable: false },
      permissions: { type: "text[]", nullable: false, default: "'{}'" },
      rate_limit: { type: "int", nullable: false, default: "60" },
      total_requests: { type: "bigint", nullable: false, default: "0" },
      requests_today: { type: "int", nullable: false, default: "0" },
      requests_this_month: { type: "int", nullable: false, default: "0" },
      last_reset_date: { type: "timestamptz", nullable: false, default: "now()" },
      active: { type: "boolean", nullable: false, default: "true" },
      last_used_at: { type: "timestamptz", nullable: true },
      expires_at: { type: "timestamptz", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "api_keys_pkey" },
      { columns: ["key_hash"], unique: true, name: "api_keys_key_hash_unique" },
      { columns: ["key_prefix"], unique: false, name: "api_keys_key_prefix_idx" },
      { columns: ["business_id"], unique: false, name: "api_keys_business_id_idx" },
      { columns: ["active"], unique: false, name: "api_keys_active_idx" },
      { columns: ["expires_at"], unique: false, name: "api_keys_expires_at_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "businesses", foreignKey: "business_id", description: "API key belongs to a business (or platform if null)" },
      { type: "one-to-many", table: "agent_queries", foreignKey: "api_key_id", description: "API key has many queries" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // AGENT AUTHORIZATIONS
  // An owner's approval of an agent, until the agent exchanges its code for an
  // API key (src/lib/auth/agent-auth.ts). Holds the code's SHA-256, never the
  // code, and no key: the key is made at the exchange. Rows are deleted a day
  // after they were made. business_id is the app's business id (text, no
  // foreign key), like api_keys.
  // ═══════════════════════════════════════════════════════════════════════════

  agent_authorizations: {
    columns: {
      code_hash: { type: "varchar(100)", nullable: false },
      business_id: { type: "text", nullable: false },
      approved_by: { type: "varchar(100)", nullable: false },
      agent_name: { type: "varchar(255)", nullable: false },
      scope: { type: "text[]", nullable: false },
      redirect_uri: { type: "text", nullable: false },
      expires_at: { type: "timestamptz", nullable: false },
      used_at: { type: "timestamptz", nullable: true },
      api_key_id: { type: "uuid", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["code_hash"], unique: true, name: "agent_authorizations_code_hash_unique" },
      { columns: ["created_at"], unique: false, name: "agent_authorizations_created_at_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // WEBHOOKS
  // Unused: webhook_endpoints and webhook_deliveries (below) replaced it. Its
  // business_id is a uuid, which cannot hold the app's business ids, and it
  // never held a row.
  // ═══════════════════════════════════════════════════════════════════════════

  webhooks: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      business_id: {
        type: "uuid",
        nullable: false,
        references: { table: "businesses", column: "id", onDelete: "CASCADE" },
      },
      url: { type: "text", nullable: false },
      events: { type: "text[]", nullable: false },
      active: { type: "boolean", nullable: false, default: "true" },
      secret: { type: "varchar(255)", nullable: false },
      failure_count: { type: "int", nullable: false, default: "0" },
      last_success_at: { type: "timestamptz", nullable: true },
      last_failure_at: { type: "timestamptz", nullable: true },
      last_failure_reason: { type: "text", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "webhooks_pkey" },
      { columns: ["business_id"], unique: false, name: "webhooks_business_id_idx" },
      { columns: ["active"], unique: false, name: "webhooks_active_idx" },
      { columns: ["business_id", "active"], unique: false, name: "webhooks_business_active_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "businesses", foreignKey: "business_id", description: "Webhook belongs to a business" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // WEBHOOK ENDPOINTS AND DELIVERIES
  // A business's registered webhooks, and each send to them
  // (src/lib/webhooks). In the database so every serverless instance lists,
  // changes and delivers the same ones. business_id is the app's business id
  // (text, no foreign key), like api_keys. A delivery's row is deleted 30
  // days after it was made, when its endpoint gets a new one.
  // ═══════════════════════════════════════════════════════════════════════════

  webhook_endpoints: {
    columns: {
      id: { type: "varchar(100)", nullable: false },
      business_id: { type: "text", nullable: false },
      url: { type: "text", nullable: false },
      events: { type: "text[]", nullable: false },
      secret: { type: "varchar(255)", nullable: false },
      status: { type: "varchar(50)", nullable: false, default: "'active'" },
      failure_count: { type: "int", nullable: false, default: "0" },
      last_triggered_at: { type: "timestamptz", nullable: true },
      last_success_at: { type: "timestamptz", nullable: true },
      last_failure_at: { type: "timestamptz", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "webhook_endpoints_pkey" },
      { columns: ["business_id", "status"], unique: false, name: "webhook_endpoints_business_status_idx" },
    ],
    relations: [
      { type: "one-to-many", table: "webhook_deliveries", foreignKey: "webhook_id", description: "Endpoint has many deliveries" },
    ],
  },

  webhook_deliveries: {
    columns: {
      id: { type: "varchar(100)", nullable: false },
      webhook_id: {
        type: "varchar(100)",
        nullable: false,
        references: { table: "webhook_endpoints", column: "id", onDelete: "CASCADE" },
      },
      business_id: { type: "text", nullable: false },
      event_type: { type: "varchar(100)", nullable: false },
      payload: { type: "jsonb", nullable: true },
      status: { type: "varchar(50)", nullable: false, default: "'pending'" },
      status_code: { type: "int", nullable: true },
      attempts: { type: "int", nullable: false, default: "0" },
      max_attempts: { type: "int", nullable: false, default: "6" },
      next_retry_at: { type: "timestamptz", nullable: true },
      response: { type: "text", nullable: true },
      error: { type: "text", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      delivered_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "webhook_deliveries_pkey" },
      { columns: ["webhook_id", "created_at"], unique: false, name: "webhook_deliveries_webhook_created_idx" },
      { columns: ["status", "next_retry_at"], unique: false, name: "webhook_deliveries_status_retry_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "webhook_endpoints", foreignKey: "webhook_id", description: "Delivery belongs to an endpoint" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // ANALYTICS EVENTS
  // ═══════════════════════════════════════════════════════════════════════════

  analytics_events: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      type: { type: "varchar(100)", nullable: false },
      entity_id: { type: "uuid", nullable: false },
      entity_type: { type: "varchar(50)", nullable: false },
      data: { type: "jsonb", nullable: false, default: "'{}'" },
      user_id: {
        type: "uuid",
        nullable: true,
        references: { table: "users", column: "id", onDelete: "SET NULL" },
      },
      session_id: { type: "varchar(255)", nullable: true },
      source: { type: "varchar(50)", nullable: true },
      ip_address: { type: "varchar(50)", nullable: true },
      user_agent: { type: "text", nullable: true },
      timestamp: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "analytics_events_pkey" },
      { columns: ["type"], unique: false, name: "analytics_events_type_idx" },
      { columns: ["entity_id", "entity_type"], unique: false, name: "analytics_events_entity_idx" },
      { columns: ["user_id"], unique: false, name: "analytics_events_user_id_idx" },
      { columns: ["session_id"], unique: false, name: "analytics_events_session_id_idx" },
      { columns: ["timestamp"], unique: false, name: "analytics_events_timestamp_idx" },
      { columns: ["type", "timestamp"], unique: false, name: "analytics_events_type_timestamp_idx" },
      { columns: ["source"], unique: false, name: "analytics_events_source_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "users", foreignKey: "user_id", description: "Event triggered by a user" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // NOTIFICATIONS
  // ═══════════════════════════════════════════════════════════════════════════

  notifications: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      user_id: {
        type: "uuid",
        nullable: false,
        references: { table: "users", column: "id", onDelete: "CASCADE" },
      },
      type: { type: "varchar(100)", nullable: false },
      title: { type: "varchar(255)", nullable: false },
      body: { type: "text", nullable: false },
      read: { type: "boolean", nullable: false, default: "false" },
      action_url: { type: "text", nullable: true },
      entity_id: { type: "uuid", nullable: true },
      entity_type: { type: "varchar(50)", nullable: true },
      read_at: { type: "timestamptz", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "notifications_pkey" },
      { columns: ["user_id"], unique: false, name: "notifications_user_id_idx" },
      { columns: ["user_id", "read"], unique: false, name: "notifications_user_read_idx" },
      { columns: ["type"], unique: false, name: "notifications_type_idx" },
      { columns: ["created_at"], unique: false, name: "notifications_created_at_idx" },
      { columns: ["entity_id", "entity_type"], unique: false, name: "notifications_entity_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "users", foreignKey: "user_id", description: "Notification belongs to a user" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // AGENT SESSIONS
  // ═══════════════════════════════════════════════════════════════════════════

  agent_sessions: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      api_key_id: {
        type: "uuid",
        nullable: false,
        references: { table: "api_keys", column: "id", onDelete: "CASCADE" },
      },
      agent_name: { type: "varchar(255)", nullable: false },
      agent_type: { type: "varchar(100)", nullable: true },
      ip_address: { type: "varchar(50)", nullable: true },
      user_agent: { type: "text", nullable: true },
      total_queries: { type: "int", nullable: false, default: "0" },
      total_response_ms: { type: "bigint", nullable: false, default: "0" },
      started_at: { type: "timestamptz", nullable: false, default: "now()" },
      last_activity_at: { type: "timestamptz", nullable: false, default: "now()" },
      ended_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "agent_sessions_pkey" },
      { columns: ["api_key_id"], unique: false, name: "agent_sessions_api_key_id_idx" },
      { columns: ["agent_name"], unique: false, name: "agent_sessions_agent_name_idx" },
      { columns: ["started_at"], unique: false, name: "agent_sessions_started_at_idx" },
      { columns: ["last_activity_at"], unique: false, name: "agent_sessions_last_activity_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "api_keys", foreignKey: "api_key_id", description: "Session authenticated by an API key" },
      { type: "one-to-many", table: "agent_queries", foreignKey: "session_id", description: "Session has many queries" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // AGENT QUERIES
  // ═══════════════════════════════════════════════════════════════════════════

  agent_queries: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      session_id: {
        type: "uuid",
        nullable: false,
        references: { table: "agent_sessions", column: "id", onDelete: "CASCADE" },
      },
      api_key_id: {
        type: "uuid",
        nullable: false,
        references: { table: "api_keys", column: "id", onDelete: "CASCADE" },
      },
      endpoint: { type: "varchar(255)", nullable: false },
      method: { type: "varchar(100)", nullable: false },
      request_body: { type: "jsonb", nullable: true },
      response_status: { type: "int", nullable: false },
      response_body_preview: { type: "text", nullable: true },
      response_ms: { type: "int", nullable: false },
      error: { type: "text", nullable: true },
      timestamp: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "agent_queries_pkey" },
      { columns: ["session_id"], unique: false, name: "agent_queries_session_id_idx" },
      { columns: ["api_key_id"], unique: false, name: "agent_queries_api_key_id_idx" },
      { columns: ["endpoint"], unique: false, name: "agent_queries_endpoint_idx" },
      { columns: ["response_status"], unique: false, name: "agent_queries_response_status_idx" },
      { columns: ["timestamp"], unique: false, name: "agent_queries_timestamp_idx" },
      { columns: ["endpoint", "timestamp"], unique: false, name: "agent_queries_endpoint_timestamp_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "agent_sessions", foreignKey: "session_id", description: "Query belongs to a session" },
      { type: "many-to-one", table: "api_keys", foreignKey: "api_key_id", description: "Query authenticated by an API key" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // PLATFORM CONNECTIONS (OAuth tokens for social platform APIs)
  // ═══════════════════════════════════════════════════════════════════════════

  platform_connections: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      business_id: {
        type: "uuid",
        nullable: true,
        references: { table: "businesses", column: "id", onDelete: "CASCADE" },
      },
      influencer_id: {
        type: "uuid",
        nullable: true,
        references: { table: "influencers", column: "id", onDelete: "CASCADE" },
      },
      platform_id: { type: "varchar(50)", nullable: false },
      platform_user_id: { type: "varchar(255)", nullable: true },
      handle: { type: "varchar(255)", nullable: true },
      access_token_encrypted: { type: "text", nullable: true },
      refresh_token_encrypted: { type: "text", nullable: true },
      token_expires_at: { type: "timestamptz", nullable: true },
      scopes: { type: "text[]", nullable: false, default: "'{}'" },
      status: { type: "varchar(50)", nullable: false, default: "'active'" },
      last_synced_at: { type: "timestamptz", nullable: true },
      sync_error: { type: "text", nullable: true },
      metadata: { type: "jsonb", nullable: false, default: "'{}'" },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "platform_connections_pkey" },
      { columns: ["business_id", "platform_id"], unique: true, name: "platform_connections_business_platform_unique" },
      { columns: ["influencer_id", "platform_id"], unique: true, name: "platform_connections_influencer_platform_unique" },
      { columns: ["business_id"], unique: false, name: "platform_connections_business_id_idx" },
      { columns: ["influencer_id"], unique: false, name: "platform_connections_influencer_id_idx" },
      { columns: ["platform_id"], unique: false, name: "platform_connections_platform_id_idx" },
      { columns: ["status"], unique: false, name: "platform_connections_status_idx" },
      { columns: ["token_expires_at"], unique: false, name: "platform_connections_token_expires_idx" },
    ],
    relations: [
      { type: "many-to-one", table: "businesses", foreignKey: "business_id", description: "Connection belongs to a business" },
      { type: "many-to-one", table: "influencers", foreignKey: "influencer_id", description: "Connection belongs to an influencer" },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // WAITLIST — pre-onboarding lead capture
  // ═══════════════════════════════════════════════════════════════════════════

  waitlist: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      email: { type: "varchar(255)", nullable: false },
      business_name: { type: "varchar(255)", nullable: true },
      city: { type: "varchar(100)", nullable: true },
      vertical: { type: "varchar(50)", nullable: false, default: "'other'" },
      referrer: { type: "text", nullable: true },
      ip: { type: "varchar(100)", nullable: true },
      // Drip stages: tracks which nurture emails have been sent so the
      // scheduler doesn't double-send.
      day3_sent_at: { type: "timestamptz", nullable: true },
      day7_sent_at: { type: "timestamptz", nullable: true },
      contacted_at: { type: "timestamptz", nullable: true },
      onboarded_at: { type: "timestamptz", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "waitlist_pkey" },
      { columns: ["email"], unique: true, name: "waitlist_email_unique" },
      { columns: ["vertical"], unique: false, name: "waitlist_vertical_idx" },
      { columns: ["created_at"], unique: false, name: "waitlist_created_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // REFERRALS — businesses + influencers can share invite codes
  // Part of the viral-loop platform layer.
  // ═══════════════════════════════════════════════════════════════════════════

  referral_codes: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      // The actor who owns this code. Either business_id OR influencer_id is set, never both.
      // business_id and influencer_id are text, with no foreign key: a real
      // business's id is biz_<user id> and a creator's usr_<16 hex>, both in
      // auth_users, never in the seeded businesses or influencers tables. They
      // were uuids with foreign keys there, which refused every real code,
      // until changeUuidColumnsToText (migrate.ts) changed them.
      business_id: { type: "text", nullable: true },
      influencer_id: { type: "text", nullable: true },
      code: { type: "varchar(50)", nullable: false },
      // Lifecycle metrics surfaced in the owner's dashboard.
      uses_count: { type: "int", nullable: false, default: "0" },
      conversions_count: { type: "int", nullable: false, default: "0" },
      reward_unlocked: { type: "boolean", nullable: false, default: "false" },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "referral_codes_pkey" },
      { columns: ["code"], unique: true, name: "referral_codes_code_unique" },
      { columns: ["business_id"], unique: false, name: "referral_codes_business_idx" },
      { columns: ["influencer_id"], unique: false, name: "referral_codes_influencer_idx" },
    ],
    // No foreign keys: the owner's id is an auth_users id (see business_id).
    relations: [],
  },

  referral_attributions: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      code: { type: "varchar(50)", nullable: false },
      // The thing that got created via this code (one is set). Text, with no
      // foreign key, as referral_codes' owner columns are: signup writes the
      // new business's biz_<user id> or the new creator's usr_<16 hex>.
      attributed_business_id: { type: "text", nullable: true },
      attributed_influencer_id: { type: "text", nullable: true },
      attributed_email: { type: "varchar(255)", nullable: true },
      // NOTE: the shipped DDL in migrations.ts names this `created_at`. Do not
      // rename it here without a migration — a query written against the wrong
      // name throws into a silent catch and zeroes the referrer's commission.
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "referral_attributions_pkey" },
      { columns: ["code"], unique: false, name: "referral_attrs_code_idx" },
      { columns: ["attributed_business_id"], unique: false, name: "referral_attrs_business_idx" },
      { columns: ["attributed_influencer_id"], unique: false, name: "referral_attrs_influencer_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // BUSINESS SUBSCRIPTIONS — durable Stripe subscription state
  // (was an in-memory Map in src/lib/billing/store.ts)
  // ═══════════════════════════════════════════════════════════════════════════

  // ═══════════════════════════════════════════════════════════════════════════
  // INFLUENCER EARNINGS — public-facing ledger that drives /i/[slug]
  // and the leaderboard. Each approved submission writes one row.
  // ═══════════════════════════════════════════════════════════════════════════

  influencer_earnings: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      // influencer_id (usr_<16 hex>) and business_id (biz_<user id>) are text,
      // with no foreign key: both are auth_users ids. They were uuids with
      // foreign keys to influencers and businesses, which refused every real
      // earning and made every creator's earnings read fail, until
      // changeUuidColumnsToText (migrate.ts) changed them.
      influencer_id: { type: "text", nullable: false },
      campaign_id: { type: "varchar(100)", nullable: false },
      business_id: { type: "text", nullable: false },
      submission_id: { type: "varchar(100)", nullable: false },
      amount_cents: { type: "int", nullable: false },
      currency: { type: "varchar(50)", nullable: false, default: "'USD'" },
      // Settlement tracking — Stripe transfer id once payout fires.
      payout_id: { type: "varchar(100)", nullable: true },
      payout_at: { type: "timestamptz", nullable: true },
      awarded_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "influencer_earnings_pkey" },
      { columns: ["influencer_id"], unique: false, name: "influencer_earnings_influencer_idx" },
      { columns: ["business_id"], unique: false, name: "influencer_earnings_business_idx" },
      { columns: ["awarded_at"], unique: false, name: "influencer_earnings_awarded_idx" },
      { columns: ["submission_id"], unique: true, name: "influencer_earnings_submission_unique" },
    ],
    // No foreign keys: both ids are auth_users ids (see influencer_id).
    relations: [],
  },

  business_subscriptions: {
    columns: {
      // NOTE: business_id is text, NOT uuid, and there is no FK to
      // businesses(id). Real business ids are text (biz_usr_…) and live in
      // auth_users, not the seeded `businesses` table — a uuid column or FK
      // rejects every real INSERT. Production's column was a uuid with a
      // foreign key to businesses (its first schema, 2026-05-29) until
      // changeUuidColumnsToText (migrate.ts) changed it; a
      // varchar(100) column, which this schema made from 2026-05-31, is left
      // as it is. id is varchar(100) here and a uuid in production; the app
      // writes crypto.randomUUID(), which fits both.
      id: { type: "varchar(100)", nullable: false },
      business_id: { type: "text", nullable: false },
      stripe_customer_id: { type: "varchar(100)", nullable: false },
      stripe_subscription_id: { type: "varchar(100)", nullable: false },
      plan: { type: "varchar(50)", nullable: false }, // starter | professional | enterprise
      billing_period: { type: "varchar(50)", nullable: false }, // monthly | annual
      status: { type: "varchar(50)", nullable: false }, // active | past_due | canceled | trialing
      current_period_start: { type: "timestamptz", nullable: false },
      current_period_end: { type: "timestamptz", nullable: false },
      cancel_at_period_end: { type: "boolean", nullable: false, default: "false" },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "business_subscriptions_pkey" },
      { columns: ["stripe_subscription_id"], unique: true, name: "business_subs_stripe_sub_unique" },
      { columns: ["business_id"], unique: false, name: "business_subs_business_idx" },
      { columns: ["stripe_customer_id"], unique: false, name: "business_subs_stripe_customer_idx" },
      { columns: ["status"], unique: false, name: "business_subs_status_idx" },
    ],
    // No FK relation to businesses — business_id is a plain string key
    // (auth_users id), not a uuid into the seeded businesses table.
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // MONTHLY USAGE (plan enforcement, free-tier rate gates)
  // Per-business per-month counters for AI generations + completions.
  // Was in-memory only — wiped on every Vercel cold start, breaking
  // limit enforcement.
  // ═══════════════════════════════════════════════════════════════════════════

  monthly_usage: {
    columns: {
      business_id: { type: "varchar(100)", nullable: false },
      month: { type: "varchar(50)", nullable: false }, // YYYY-MM (varchar(50) for type-system simplicity)
      ai_generations: { type: "int", nullable: false, default: "0" },
      completions: { type: "int", nullable: false, default: "0" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["business_id", "month"], unique: true, name: "monthly_usage_pk" },
      { columns: ["month"], unique: false, name: "monthly_usage_month_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // AUTH SESSIONS (JWT/cookie-backed user sessions)
  // Was in-memory — sessions invalidated arbitrarily on cold starts.
  // ═══════════════════════════════════════════════════════════════════════════

  auth_sessions: {
    columns: {
      token: { type: "varchar(100)", nullable: false },
      user_id: { type: "varchar(100)", nullable: false },
      user_role: { type: "varchar(50)", nullable: false },
      email: { type: "varchar(255)", nullable: false },
      business_id: { type: "varchar(100)", nullable: true },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      expires_at: { type: "timestamptz", nullable: false },
      last_activity_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["token"], unique: true, name: "auth_sessions_pkey" },
      { columns: ["user_id"], unique: false, name: "auth_sessions_user_idx" },
      { columns: ["expires_at"], unique: false, name: "auth_sessions_expires_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // RATE LIMIT HITS
  // How many requests one address made to one route in one window
  // (src/lib/security/shared-rate-limit.ts). In the database so the limit on
  // sign-in, password reset and key minting holds across serverless
  // instances; each instance's own counter alone resets on every cold start.
  // Rows older than an hour are cleared as new hits arrive.
  // ═══════════════════════════════════════════════════════════════════════════

  rate_limit_hits: {
    columns: {
      bucket_key: { type: "varchar(255)", nullable: false },
      window_start: { type: "timestamptz", nullable: false },
      hits: { type: "int", nullable: false, default: "1" },
    },
    indexes: [
      { columns: ["bucket_key", "window_start"], unique: true, name: "rate_limit_hits_pkey" },
      { columns: ["window_start"], unique: false, name: "rate_limit_hits_window_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // PASSWORD RESET TOKENS
  // A reset link, until it is used or its hour is up (src/lib/auth/password-reset.ts).
  // In the database so a link sent by one serverless instance works on any.
  // Holds the token's SHA-256, never the token. An account has at most one:
  // asking again replaces it. email is auth_users.email (no foreign key:
  // auth_users is made by the user store, not by this schema).
  // ═══════════════════════════════════════════════════════════════════════════

  password_reset_tokens: {
    columns: {
      token_hash: { type: "varchar(100)", nullable: false },
      email: { type: "varchar(255)", nullable: false },
      expires_at: { type: "timestamptz", nullable: false },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["token_hash"], unique: true, name: "password_reset_tokens_pkey" },
      { columns: ["email"], unique: true, name: "password_reset_tokens_email_key" },
      { columns: ["expires_at"], unique: false, name: "password_reset_tokens_expires_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // AUDIT LOG (security-sensitive operations)
  // Auth events, API key lifecycle, billing changes, submission reviews,
  // cashback approvals, webhook signature failures. NOT routine reads.
  // Console-logged + persisted; queryable for security incident response.
  // ═══════════════════════════════════════════════════════════════════════════

  audit_log: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      action: { type: "varchar(100)", nullable: false },
      actor: { type: "varchar(255)", nullable: false },
      business_id: { type: "varchar(100)", nullable: true },
      resource_id: { type: "varchar(255)", nullable: true },
      ok: { type: "boolean", nullable: false },
      ip: { type: "varchar(50)", nullable: true },
      meta: { type: "jsonb", nullable: true },
      occurred_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "audit_log_pkey" },
      { columns: ["actor"], unique: false, name: "audit_log_actor_idx" },
      { columns: ["business_id"], unique: false, name: "audit_log_business_idx" },
      { columns: ["action"], unique: false, name: "audit_log_action_idx" },
      { columns: ["occurred_at"], unique: false, name: "audit_log_occurred_idx" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // WEBHOOK EVENT DEDUPLICATION
  // Both Stripe webhook idempotency and social-platform webhook replay
  // protection live here. Was in-memory — meant a malicious replay
  // hitting a different cold instance would succeed.
  // ═══════════════════════════════════════════════════════════════════════════

  webhook_events: {
    columns: {
      event_id: { type: "varchar(255)", nullable: false },
      source: { type: "varchar(50)", nullable: false }, // stripe | meta | tiktok | google | …
      received_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["event_id", "source"], unique: true, name: "webhook_events_pkey" },
      { columns: ["received_at"], unique: false, name: "webhook_events_received_idx" },
    ],
    relations: [],
  },

  // ── Drip email sent-state ──
  // Which onboarding/nurture step each user has already received, so the daily
  // cron doesn't re-blast the whole sequence after every serverless cold start
  // (sent-state was an in-memory Map). FK-free string user ids.
  drip_sends: {
    columns: {
      user_id: { type: "varchar(100)", nullable: false },
      step_index: { type: "int", nullable: false },
      sent_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["user_id", "step_index"], unique: true, name: "drip_sends_pkey" },
    ],
    relations: [],
  },

  // ── Durable value loop (perk wallet / payouts / referral ledger / programs) ──
  // App-generated string ids (perk_… / biz_usr_… / ref_… / uuid), FK-free —
  // same rationale as business_subscriptions. Source of truth for these tables;
  // they are also created in prod directly. Columns match the lib queries.
  perk_wallet_entries: {
    columns: {
      id: { type: "text", nullable: false },
      user_id: { type: "text", nullable: false },
      business_id: { type: "text", nullable: false },
      campaign_id: { type: "text", nullable: false },
      submission_id: { type: "text", nullable: false },
      value: { type: "decimal(10,2)", nullable: false },
      type: { type: "text", nullable: false },
      status: { type: "text", nullable: false },
      earned_at: { type: "timestamptz", nullable: false },
      redeemed_at: { type: "timestamptz", nullable: true },
      expires_at: { type: "timestamptz", nullable: false },
      redemption_code: { type: "text", nullable: false },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "perk_wallet_entries_pkey" },
      { columns: ["submission_id"], unique: true, name: "perk_wallet_entries_submission_unique" },
      { columns: ["user_id"], unique: false, name: "idx_perk_wallet_entries_user" },
      { columns: ["business_id"], unique: false, name: "idx_perk_wallet_entries_business" },
      { columns: ["user_id", "business_id"], unique: false, name: "idx_perk_wallet_entries_user_business" },
      { columns: ["status"], unique: false, name: "idx_perk_wallet_entries_status" },
    ],
    relations: [],
  },

  // Durable submissions (cold-start safe). Flat, TEXT-keyed, FK-free. Replaced
  // the v1 `campaign_submissions` table (now dropped from this schema), which was
  // UUID-keyed with FKs to launched_campaigns/users and rejected the engine's
  // `sub_`/`cust_`/`camp_` TEXT ids, so writes to it silently failed and nothing
  // read them back. Mirrors the perk_wallet_entries pattern.
  campaign_submissions_v2: {
    columns: {
      id: { type: "text", nullable: false },
      campaign_id: { type: "text", nullable: false },
      user_id: { type: "text", nullable: false },
      action_id: { type: "text", nullable: false },
      proof_url: { type: "text", nullable: false },
      proof_type: { type: "text", nullable: false },
      status: { type: "text", nullable: false },
      submitted_at: { type: "timestamptz", nullable: false },
      reviewed_at: { type: "timestamptz", nullable: true },
      reviewed_by: { type: "text", nullable: true },
      review_note: { type: "text", nullable: true },
      perk_awarded: { type: "boolean", nullable: false, default: "false" },
      metadata: { type: "text", nullable: true }, // JSON-as-text (we never query inside it)
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "campaign_submissions_v2_pkey" },
      // NOTE: deliberately NO unique on (campaign_id,user_id,action_id) — the
      // engine allows re-submission after rejection/expiry; a unique would throw.
      { columns: ["user_id"], unique: false, name: "idx_campaign_submissions_v2_user" },
      { columns: ["campaign_id"], unique: false, name: "idx_campaign_submissions_v2_campaign" },
      { columns: ["status"], unique: false, name: "idx_campaign_submissions_v2_status" },
    ],
    relations: [],
  },

  // Durable campaign lifecycle (cold-start safe). Flat, TEXT-keyed, FK-free.
  // Replaced the v1 `launched_campaigns` table (now dropped from this schema),
  // which was UUID-keyed with FKs to businesses(id) and used different column
  // names (status/budget_cap/completion_count), so the engine's write-through
  // silently failed against it and every redeploy wiped all campaigns (the
  // dashboard "amnesia" bug). Arrays (actions, ftc_disclosures) and the
  // transition log are stored as JSON-in-TEXT.
  launched_campaign_state: {
    columns: {
      id: { type: "text", nullable: false },
      business_id: { type: "text", nullable: false },
      name: { type: "text", nullable: true },
      description: { type: "text", nullable: true },
      guidelines: { type: "text", nullable: true },
      actions: { type: "text", nullable: true }, // JSON array of action ids
      state: { type: "text", nullable: false },
      budget_allocated: { type: "decimal(10,2)", nullable: false, default: "0" },
      budget_spent: { type: "decimal(10,2)", nullable: false, default: "0" },
      budget_type: { type: "text", nullable: false },
      discount_value: { type: "decimal(10,2)", nullable: true },
      discount_type: { type: "text", nullable: true },
      completions: { type: "int", nullable: false, default: "0" },
      max_completions: { type: "int", nullable: true },
      ftc_disclosures: { type: "text", nullable: true }, // JSON array
      launched_at: { type: "timestamptz", nullable: false },
      expires_at: { type: "timestamptz", nullable: false },
      transitions: { type: "text", nullable: true }, // JSON array of state transitions
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "launched_campaign_state_pkey" },
      { columns: ["business_id"], unique: false, name: "idx_launched_campaign_state_business" },
      { columns: ["state"], unique: false, name: "idx_launched_campaign_state_state" },
      { columns: ["business_id", "state"], unique: false, name: "idx_launched_campaign_state_biz_state" },
    ],
    relations: [],
  },

  // Notification dedup ledger (cold-start safe). Flat, TEXT-keyed, FK-free.
  // Records that a specific notification was already sent so a redeploy can't
  // re-spam recipients (e.g. creator match-notify emails). Keyed by a synthetic
  // id like `match-notify:<campaignId>:<influencerId>`. The previous code
  // (mis)used the uuid-keyed `notifications` table for this — a TEXT id into a
  // uuid PK plus nonexistent columns — so every dedup write silently failed and
  // dedup degraded to a process-local Set wiped on every cold start.
  notify_dedup: {
    columns: {
      id: { type: "text", nullable: false },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "notify_dedup_pkey" },
    ],
    relations: [],
  },

  payout_accounts: {
    columns: {
      influencer_id: { type: "text", nullable: false },
      stripe_account_id: { type: "text", nullable: true },
      status: { type: "text", nullable: false },
      onboarding_url: { type: "text", nullable: true },
      payouts_enabled: { type: "boolean", nullable: false, default: "false" },
      created_at: { type: "timestamptz", nullable: false },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["influencer_id"], unique: true, name: "payout_accounts_pkey" },
      { columns: ["stripe_account_id"], unique: false, name: "idx_payout_accounts_stripe" },
    ],
    relations: [],
  },

  payout_requests: {
    columns: {
      id: { type: "text", nullable: false },
      influencer_id: { type: "text", nullable: false },
      amount: { type: "int", nullable: false },
      currency: { type: "text", nullable: false },
      status: { type: "text", nullable: false },
      stripe_transfer_id: { type: "text", nullable: true },
      created_at: { type: "timestamptz", nullable: false },
      completed_at: { type: "timestamptz", nullable: true },
      failure_reason: { type: "text", nullable: true },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "payout_requests_pkey" },
      { columns: ["influencer_id"], unique: false, name: "idx_payout_requests_influencer" },
      { columns: ["stripe_transfer_id"], unique: false, name: "idx_payout_requests_transfer" },
    ],
    relations: [],
  },

  referrals: {
    columns: {
      id: { type: "text", nullable: false },
      referrer_id: { type: "text", nullable: false },
      referrer_email: { type: "text", nullable: false },
      referee_id: { type: "text", nullable: true },
      referee_email: { type: "text", nullable: false },
      code: { type: "text", nullable: false },
      status: { type: "text", nullable: false },
      credit_amount: { type: "decimal(10,2)", nullable: false },
      created_at: { type: "timestamptz", nullable: false },
      converted_at: { type: "timestamptz", nullable: true },
      credited_at: { type: "timestamptz", nullable: true },
      updated_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "referrals_pkey" },
      { columns: ["referrer_id"], unique: false, name: "idx_referrals_referrer" },
      { columns: ["referee_id"], unique: false, name: "idx_referrals_referee" },
      { columns: ["code"], unique: false, name: "idx_referrals_code" },
    ],
    relations: [],
  },

  business_referral_codes: {
    columns: {
      business_id: { type: "text", nullable: false },
      code: { type: "text", nullable: false },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
    },
    indexes: [
      { columns: ["business_id"], unique: true, name: "business_referral_codes_pkey" },
      { columns: ["code"], unique: true, name: "business_referral_codes_code_unique" },
    ],
    relations: [],
  },

  perk_programs: {
    columns: {
      id: { type: "text", nullable: false },
      business_id: { type: "text", nullable: false },
      name: { type: "text", nullable: false },
      description: { type: "text", nullable: false, default: "''" },
      status: { type: "text", nullable: false },
      rules: { type: "text", nullable: false, default: "'[]'" },
      tiers: { type: "text", nullable: false, default: "'[]'" },
      cycle: { type: "text", nullable: false },
      cycle_start_day: { type: "int", nullable: false, default: "1" },
      created_at: { type: "timestamptz", nullable: false },
      updated_at: { type: "timestamptz", nullable: false },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "perk_programs_pkey" },
      { columns: ["business_id"], unique: false, name: "idx_perk_programs_business" },
    ],
    relations: [],
  },

  program_members: {
    columns: {
      id: { type: "text", nullable: false },
      program_id: { type: "text", nullable: false },
      member_id: { type: "text", nullable: false },
      name: { type: "text", nullable: false, default: "''" },
      email: { type: "text", nullable: false, default: "''" },
      enrolled_at: { type: "timestamptz", nullable: false },
      total_points: { type: "int", nullable: false, default: "0" },
      current_tier: { type: "text", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "program_members_pkey" },
      { columns: ["program_id"], unique: false, name: "idx_program_members_program" },
    ],
    relations: [],
  },

  program_submissions: {
    columns: {
      id: { type: "text", nullable: false },
      program_id: { type: "text", nullable: false },
      member_id: { type: "text", nullable: false },
      action_id: { type: "text", nullable: false },
      platform_id: { type: "text", nullable: false },
      proof_url: { type: "text", nullable: false, default: "''" },
      proof_type: { type: "text", nullable: false, default: "''" },
      points: { type: "int", nullable: false, default: "0" },
      status: { type: "text", nullable: false },
      submitted_at: { type: "timestamptz", nullable: false },
      reviewed_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "program_submissions_pkey" },
      { columns: ["program_id"], unique: false, name: "idx_program_submissions_program" },
    ],
    relations: [],
  },

  program_payouts: {
    columns: {
      id: { type: "text", nullable: false },
      program_id: { type: "text", nullable: false },
      member_id: { type: "text", nullable: false },
      amount: { type: "decimal(10,2)", nullable: false },
      currency: { type: "text", nullable: false, default: "'usd'" },
      status: { type: "text", nullable: false },
      requested_at: { type: "timestamptz", nullable: false },
      processed_at: { type: "timestamptz", nullable: true },
      note: { type: "text", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "program_payouts_pkey" },
      { columns: ["program_id"], unique: false, name: "idx_program_payouts_program" },
    ],
    relations: [],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // PARTNER API (keys and the businesses each partner may read)
  // Not in migrate.ts's rlsTables: scoped in application code, like
  // launched_campaign_state; a business_id tenant policy would hide the
  // partner row from the app's own key lookup.
  // ═══════════════════════════════════════════════════════════════════════════

  partners: {
    columns: {
      id: { type: "uuid", nullable: false, default: "gen_random_uuid()" },
      name: { type: "text", nullable: false },
      key_hash: { type: "text", nullable: false },
      key_prefix: { type: "text", nullable: false },
      created_at: { type: "timestamptz", nullable: false, default: "now()" },
      revoked_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["id"], unique: true, name: "partners_pkey" },
      { columns: ["key_hash"], unique: true, name: "partners_key_hash_unique" },
    ],
    relations: [
      { type: "one-to-many", table: "partner_businesses", foreignKey: "partner_id", description: "Partner is granted many businesses" },
    ],
  },

  partner_businesses: {
    columns: {
      partner_id: {
        type: "uuid",
        nullable: false,
        references: { table: "partners", column: "id", onDelete: "CASCADE" },
      },
      business_id: { type: "text", nullable: false },
      granted_by: { type: "text", nullable: false },
      granted_at: { type: "timestamptz", nullable: false, default: "now()" },
      revoked_at: { type: "timestamptz", nullable: true },
    },
    indexes: [
      { columns: ["partner_id", "business_id"], unique: true, name: "partner_businesses_partner_business_unique" },
    ],
    relations: [
      { type: "many-to-one", table: "partners", foreignKey: "partner_id", description: "Grant belongs to a partner" },
    ],
  },

} as const satisfies Record<string, TableDef>;

// ─── Helper Types ────────────────────────────────────────────────────────────

/** Extract table names from the schema. */
export type TableName = keyof typeof SCHEMA;

/** Extract column names for a given table. */
export type ColumnName<T extends TableName> = keyof (typeof SCHEMA)[T]["columns"];

/** Total number of tables in the schema. */
export const TABLE_COUNT = Object.keys(SCHEMA).length;

/** List all table names. */
export const TABLE_NAMES = Object.keys(SCHEMA) as TableName[];
