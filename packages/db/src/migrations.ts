import type { Db } from './db';

/**
 * Migrations run in order, once each, recorded in schema_migrations.
 * Never edit a migration that has been merged: add a new one.
 */
export const migrations: Array<{ id: string; sql: string }> = [
  {
    id: '001_event_log',
    sql: `
      CREATE TABLE events (
        stream      text        NOT NULL,
        seq         bigint      NOT NULL,
        id          text        PRIMARY KEY,
        type        text        NOT NULL,
        version     integer     NOT NULL,
        occurred_at timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT now(),
        actor_kind  text        NOT NULL,
        actor_id    text        NOT NULL,
        subject     text        NOT NULL,
        op_id       text,
        payload     jsonb       NOT NULL,
        prev_hash   char(64)    NOT NULL,
        hash        char(64)    NOT NULL,
        UNIQUE (stream, seq)
      );
      CREATE INDEX events_subject ON events (subject);
      CREATE INDEX events_type ON events (type);

      -- The event log is append-only: nothing changes quietly; corrections are new events.
      CREATE FUNCTION events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'events are append-only';
      END;
      $$;
      CREATE TRIGGER events_no_update BEFORE UPDATE OR DELETE ON events
        FOR EACH ROW EXECUTE FUNCTION events_append_only();

      -- Each outbox operation is applied once only; a retry returns the stored result.
      CREATE TABLE applied_ops (
        op_id      text        PRIMARY KEY,
        user_id    text        NOT NULL,
        kind       text        NOT NULL,
        result     jsonb       NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '002_identity',
    sql: `
      -- YuhID accounts. Email is kept only for sign-in; no birth date is ever stored (L4).
      CREATE TABLE users (
        id         text        PRIMARY KEY,
        email      text        NOT NULL UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      -- One-time sign-in links: only a hash of the token is kept.
      CREATE TABLE email_links (
        token_hash char(64)    PRIMARY KEY,
        email      text        NOT NULL,
        expires_at timestamptz NOT NULL,
        used_at    timestamptz
      );
      -- Sessions: only a hash of the token is kept.
      CREATE TABLE sessions (
        token_hash  char(64)    PRIMARY KEY,
        user_id     text        NOT NULL REFERENCES users (id),
        created_at  timestamptz NOT NULL DEFAULT now(),
        expires_at  timestamptz NOT NULL,
        revoked_at  timestamptz
      );
      CREATE INDEX sessions_user ON sessions (user_id);
    `,
  },
  {
    id: '003_usernames_age',
    sql: `
      -- Usernames (Username and Handle Framework): one current name per owner; old names stay
      -- the owner's forever and redirect, and are never reissued to anyone else.
      CREATE TABLE usernames (
        name       text        PRIMARY KEY,
        owner_id   text        NOT NULL REFERENCES users (id),
        status     text        NOT NULL CHECK (status IN ('current', 'previous')),
        claimed_at timestamptz NOT NULL
      );
      CREATE UNIQUE INDEX usernames_one_current ON usernames (owner_id) WHERE status = 'current';
      ALTER TABLE users ADD COLUMN username_changed_at timestamptz;
      -- Age check (L4): only adult yes, method and date are kept, never a birth date or document.
      ALTER TABLE users ADD COLUMN age_checked_at timestamptz;
      ALTER TABLE users ADD COLUMN age_method text;
      CREATE TABLE age_checks (
        id           text        PRIMARY KEY,
        user_id      text        NOT NULL REFERENCES users (id),
        method       text        NOT NULL,
        provider     text        NOT NULL,
        provider_ref text        NOT NULL,
        status       text        NOT NULL CHECK (status IN ('pending', 'passed')),
        created_at   timestamptz NOT NULL,
        finished_at  timestamptz
      );
      CREATE INDEX age_checks_user ON age_checks (user_id);
    `,
  },
  {
    id: '004_person_names',
    sql: `
      -- Real name (never shown to other members, never searchable) and the public display name (L19).
      ALTER TABLE users ADD COLUMN real_name text;
      ALTER TABLE users ADD COLUMN display_name text;
      ALTER TABLE users ADD COLUMN real_name_changed_at timestamptz;
    `,
  },
  {
    id: '005_connections',
    sql: `
      -- Staff roles for Yuhshi's private side, and the state of every partner connection.
      -- Keys never live here: only which fields are filled (the vault holds the values).
      CREATE TABLE staff (
        user_id  text        PRIMARY KEY REFERENCES users (id),
        roles    text[]      NOT NULL,
        added_at timestamptz NOT NULL
      );
      CREATE TABLE connections (
        connector_id  text        NOT NULL,
        environment   text        NOT NULL CHECK (environment IN ('test', 'live')),
        fields_set    text[]      NOT NULL DEFAULT '{}',
        countries     text[]      NOT NULL DEFAULT '{}',
        last_test_at  timestamptz,
        last_test_ok  boolean,
        last_test_msg text,
        updated_by    text        NOT NULL,
        updated_at    timestamptz NOT NULL,
        PRIMARY KEY (connector_id, environment)
      );
    `,
  },
  {
    id: '006_connection_safeguards',
    sql: `
      -- Signed contract on file before going live, and two different staff for every live switch.
      ALTER TABLE connections ADD COLUMN contract_ref text;
      ALTER TABLE connections ADD COLUMN contract_signed_on date;
      CREATE TABLE connection_approvals (
        id           text        PRIMARY KEY,
        connector_id text        NOT NULL,
        environment  text        NOT NULL CHECK (environment IN ('test', 'live')),
        countries    text[]      NOT NULL,
        requested_by text        NOT NULL,
        requested_at timestamptz NOT NULL,
        decided_by   text,
        decided_at   timestamptz,
        status       text        NOT NULL CHECK (status IN ('waiting', 'approved', 'withdrawn'))
      );
    `,
  },
  {
    id: '007_passkeys_sessions',
    sql: `
      -- Passkeys (only the public half), one-use challenges, and sessions you can see and end per device.
      CREATE TABLE passkeys (
        id           text        PRIMARY KEY,
        user_id      text        NOT NULL REFERENCES users (id),
        public_key   text        NOT NULL,
        counter      bigint      NOT NULL DEFAULT 0,
        transports   text[]      NOT NULL DEFAULT '{}',
        name         text        NOT NULL,
        created_at   timestamptz NOT NULL,
        last_used_at timestamptz
      );
      CREATE INDEX passkeys_user ON passkeys (user_id);
      CREATE TABLE webauthn_challenges (
        id         text        PRIMARY KEY,
        user_id    text,
        challenge  text        NOT NULL,
        purpose    text        NOT NULL CHECK (purpose IN ('register', 'signin')),
        expires_at timestamptz NOT NULL,
        used_at    timestamptz
      );
      ALTER TABLE sessions ADD COLUMN id text;
      ALTER TABLE sessions ADD COLUMN method text NOT NULL DEFAULT 'email-link';
      ALTER TABLE sessions ADD COLUMN device_name text;
      CREATE UNIQUE INDEX sessions_id ON sessions (id);
      ALTER TABLE email_links ADD COLUMN next_path text;
    `,
  },
  {
    id: '008_outside_sign_in',
    sql: `
      -- Outside sign-in (L17): matched by the provider's permanent number, never by email.
      -- One-use flows keep only hashes of the state; any name from the provider is sealed and read once.
      CREATE TABLE sign_in_flows (
        id             text        PRIMARY KEY,
        provider       text        NOT NULL CHECK (provider IN ('google', 'microsoft', 'apple')),
        intent         text        NOT NULL CHECK (intent IN ('signin', 'link')),
        user_id        text        REFERENCES users (id),
        state_hash     text        NOT NULL UNIQUE,
        nonce          text        NOT NULL,
        code_verifier  text        NOT NULL,
        next_path      text,
        device_name    text,
        created_at     timestamptz NOT NULL,
        expires_at     timestamptz NOT NULL,
        used_at        timestamptz
      );
      CREATE TABLE outside_accounts (
        provider          text        NOT NULL CHECK (provider IN ('google', 'microsoft', 'apple')),
        subject           text        NOT NULL, -- scrambled lookup value, never the provider's raw id
        user_id           text        NOT NULL REFERENCES users (id),
        added_at          timestamptz NOT NULL,
        last_used_at      timestamptz,
        revoke_token_seal text,
        PRIMARY KEY (provider, subject)
      );
      CREATE INDEX outside_accounts_user ON outside_accounts (user_id);
      CREATE UNIQUE INDEX outside_accounts_one_per_provider ON outside_accounts (user_id, provider);
      CREATE TABLE outside_pending (
        token_hash  text        PRIMARY KEY,
        provider    text        NOT NULL,
        subject     text        NOT NULL,
        email       text        NOT NULL,
        next_path   text,
        expires_at  timestamptz NOT NULL,
        used_at     timestamptz
      );
      CREATE TABLE name_prefills (
        user_id     text        PRIMARY KEY REFERENCES users (id),
        name_seal   text        NOT NULL,
        expires_at  timestamptz NOT NULL
      );
    `,
  },
  {
    id: '009_exchange_media',
    sql: `
      -- Exchange and chat media on Yuhshi's servers (G9): deleted after 90 days unless every person in the
      -- exchange saved it. Only the storage key is kept here; the file is in file storage.
      CREATE TABLE media_items (
        id            text        PRIMARY KEY,
        exchange_id   text        NOT NULL,
        owner_id      text        NOT NULL REFERENCES users (id),
        participants  text[]      NOT NULL,
        saved_by      text[]      NOT NULL DEFAULT '{}',
        storage_key   text        NOT NULL,
        bytes         bigint      NOT NULL,
        stored_at     timestamptz NOT NULL,
        deleted_at    timestamptz
      );
      CREATE INDEX media_items_expiry ON media_items (stored_at) WHERE deleted_at IS NULL;
    `,
  },
  {
    id: '010_lock_keys',
    sql: `
      -- One key per person for work kept locked on a shared phone after sign-out (W3). The key is sealed
      -- with the platform key and handed only to the signed-in owner, so locked work stays unreadable on
      -- the phone until its owner signs in again.
      CREATE TABLE lock_keys (
        user_id     text        PRIMARY KEY REFERENCES users (id),
        sealed_key  text        NOT NULL,
        created_at  timestamptz NOT NULL
      );
    `,
  },
  {
    id: '011_safety',
    sql: `
      -- YuhSafe (W4): blocks, reports, decisions and appeals. Reviewers never see who reported, and the
      -- reported person never learns it. A report hides the thing from the reporter at once.
      CREATE TABLE blocks (
        blocker_id  text        NOT NULL REFERENCES users (id),
        blocked_id  text        NOT NULL REFERENCES users (id),
        created_at  timestamptz NOT NULL,
        PRIMARY KEY (blocker_id, blocked_id)
      );
      CREATE INDEX blocks_blocked ON blocks (blocked_id);
      CREATE TABLE reports (
        id            text        PRIMARY KEY,
        reporter_id   text        NOT NULL REFERENCES users (id),
        target_id     text        REFERENCES users (id),
        subject_kind  text        NOT NULL,
        subject_id    text,
        reason        text        NOT NULL,
        note          text,
        queue         text        NOT NULL,
        status        text        NOT NULL DEFAULT 'open',
        created_at    timestamptz NOT NULL,
        decision_id   text
      );
      CREATE INDEX reports_open ON reports (queue, created_at) WHERE status = 'open';
      CREATE INDEX reports_reporter ON reports (reporter_id, created_at);
      CREATE TABLE hidden_items (
        user_id       text        NOT NULL REFERENCES users (id),
        subject_kind  text        NOT NULL,
        subject_id    text        NOT NULL,
        created_at    timestamptz NOT NULL,
        PRIMARY KEY (user_id, subject_kind, subject_id)
      );
      CREATE TABLE decisions (
        id           text        PRIMARY KEY,
        report_id    text        NOT NULL REFERENCES reports (id),
        reviewer_id  text        NOT NULL REFERENCES users (id),
        target_id    text        REFERENCES users (id),
        outcome      text        NOT NULL,
        rule         text        NOT NULL,
        decided_at   timestamptz NOT NULL,
        until        timestamptz,
        reversed_at  timestamptz
      );
      CREATE INDEX decisions_target ON decisions (target_id, decided_at);
      CREATE TABLE appeals (
        id            text        PRIMARY KEY,
        decision_id   text        NOT NULL REFERENCES decisions (id),
        appellant_id  text        NOT NULL REFERENCES users (id),
        note          text,
        status        text        NOT NULL DEFAULT 'open',
        outcome       text,
        reviewer_id   text        REFERENCES users (id),
        created_at    timestamptz NOT NULL,
        decided_at    timestamptz,
        UNIQUE (decision_id, appellant_id)
      );
      CREATE INDEX appeals_open ON appeals (created_at) WHERE status = 'open';
    `,
  },
  {
    id: '012_giving_settings',
    sql: `
      -- Giving (L25, W4): each member's own controls. Receiving is off until the member turns it on after
      -- the age check. A self-pause can be lengthened but never shortened. A raised monthly limit waits
      -- before it applies; a lowered one applies at once.
      CREATE TABLE giving_settings (
        user_id               text        PRIMARY KEY REFERENCES users (id),
        receiving             boolean     NOT NULL DEFAULT false,
        monthly_limit_minor   integer,
        pending_limit_minor   integer,
        pending_limit_from    timestamptz,
        cooling_off           boolean     NOT NULL DEFAULT false,
        paused_until          timestamptz,
        updated_at            timestamptz NOT NULL
      );
      -- Gifts held for a person to review (fraud signals); never refused by a machine.
      CREATE TABLE gift_reviews (
        id            text        PRIMARY KEY,
        given_id      text        NOT NULL,
        giver_id      text        NOT NULL REFERENCES users (id),
        recipient_id  text        NOT NULL REFERENCES users (id),
        signals       text        NOT NULL,
        status        text        NOT NULL DEFAULT 'open',
        created_at    timestamptz NOT NULL,
        decided_at    timestamptz,
        reviewer_id   text        REFERENCES users (id)
      );
      CREATE INDEX gift_reviews_open ON gift_reviews (created_at) WHERE status = 'open';
    `,
  },
  {
    id: '013_profile_photos',
    sql: `
      -- Profile and cover photos (L26). Status: checking, shown, held (a person reviews) or refused (the
      -- picture is deleted at once; only the reason stays). A replaced or removed photo is deleted, row and
      -- file. Photos are never written to the event log.
      CREATE TABLE profile_photos (
        id          text        PRIMARY KEY,
        user_id     text        NOT NULL REFERENCES users (id),
        kind        text        NOT NULL,
        status      text        NOT NULL,
        file_key    text,
        bytes       integer     NOT NULL,
        reason      text,
        rule        text,
        created_at  timestamptz NOT NULL,
        checked_at  timestamptz
      );
      CREATE INDEX profile_photos_user ON profile_photos (user_id, kind, status);
      CREATE INDEX profile_photos_held ON profile_photos (created_at) WHERE status = 'held';
      CREATE TABLE photo_settings (
        user_id   text  PRIMARY KEY REFERENCES users (id),
        profile   text  NOT NULL DEFAULT 'connected',
        cover     text  NOT NULL DEFAULT 'connected'
      );
    `,
  },
  {
    id: '014_profile_pictures',
    sql: `
      -- What each person shows as their picture (L26): photo, Yuhshi avatar or initials, and their avatar parts.
      CREATE TABLE profile_pictures (
        user_id     text        PRIMARY KEY REFERENCES users (id),
        use         text        NOT NULL DEFAULT 'initials',
        avatar      text,
        updated_at  timestamptz NOT NULL
      );
    `,
  },
  {
    id: '015_profile_covers',
    sql: `
      -- The cover each person shows (L26): photo, Yuhshi cover or none, and their Yuhshi cover parts.
      ALTER TABLE profile_pictures ADD COLUMN cover_use text NOT NULL DEFAULT 'none';
      ALTER TABLE profile_pictures ADD COLUMN cover text;
    `,
  },
  {
    id: '016_image_scan',
    sql: `
      -- Yuhshi's own image scan service (L26, W5). Each photo is stored only as clean WebP rebuilds at the
      -- widths listed in sizes; scanned_by records the checks and versions behind its decision.
      ALTER TABLE profile_photos ADD COLUMN sizes text;
      ALTER TABLE profile_photos ADD COLUMN scanned_by text;
      ALTER TABLE profile_photos ADD COLUMN scan_attempts integer NOT NULL DEFAULT 0;
      -- Fingerprint lists (child-protection bodies' lists and Yuhshi's own confirmed cases): fingerprints only,
      -- never pictures, never linked to a member.
      CREATE TABLE picture_fingerprints (
        list text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('md5', 'sha1', 'pdq')),
        value text NOT NULL,
        added_at timestamptz NOT NULL,
        PRIMARY KEY (list, kind, value)
      );
      CREATE INDEX picture_fingerprints_value ON picture_fingerprints (kind, value);
    `,
  },
  {
    id: '017_cases',
    sql: `
      -- YuhSafe cases from outside the in-app reports (registers/cases.v1.json): mail to safety@, appeals@,
      -- lawenforcement@ and copyright@, copyright notices and counter-notices, trademark claims, brand reports and
      -- username review. Decided only by a person; nobody decides a case about themselves.
      CREATE TABLE cases (
        id              text        PRIMARY KEY,
        kind            text        NOT NULL,
        source          text        NOT NULL,
        queue           text        NOT NULL,
        status          text        NOT NULL DEFAULT 'open',
        subject_user_id text        REFERENCES users (id),
        subject_ref     text,
        filed_by        text        REFERENCES users (id),
        contact_email   text,
        body            jsonb       NOT NULL,
        created_at      timestamptz NOT NULL,
        due_at          timestamptz NOT NULL,
        decided_at      timestamptz,
        decided_by      text        REFERENCES users (id),
        outcome         text,
        note            text,
        act_at          timestamptz,
        delete_after    timestamptz NOT NULL
      );
      CREATE INDEX cases_open ON cases (queue, due_at) WHERE status = 'open';
      CREATE INDEX cases_email ON cases (contact_email, created_at);
      -- A decision can come from a case (a copyright removal) as well as from a report.
      ALTER TABLE decisions ALTER COLUMN report_id DROP NOT NULL;
      ALTER TABLE decisions ADD COLUMN case_id text REFERENCES cases (id);
      -- Usernames held for a trademark owner: nobody else can take them.
      CREATE TABLE name_holds (
        name     text        PRIMARY KEY,
        case_id  text        NOT NULL REFERENCES cases (id),
        held_at  timestamptz NOT NULL
      );
      -- Photos withheld for a copyright notice are kept, unseen, so they can be put back after a counter-notice.
      ALTER TABLE profile_photos ADD COLUMN withheld_case text REFERENCES cases (id);
      -- Sessions started on a shared phone end sooner and keep nothing to remember the person by.
      ALTER TABLE sessions ADD COLUMN shared boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '018_shared_phone_sign_in',
    sql: `
      -- The shared-phone choice made before a sign-in link or an outside sign-in is kept with it, so the
      -- session that starts later on that phone is a shared-phone session.
      ALTER TABLE email_links ADD COLUMN shared boolean NOT NULL DEFAULT false;
      ALTER TABLE sign_in_flows ADD COLUMN shared boolean NOT NULL DEFAULT false;
    `,
  },  {
    id: '019_exchanges',
    sql: `
      -- The account's country (stamps, matching, availability). Changed at most once every 30 days.
      ALTER TABLE users ADD COLUMN country text;
      ALTER TABLE users ADD COLUMN country_changed_at timestamptz;
      -- A Yuhshi (registers/exchanges.v1.json). Only ids, choices and times: the words live in exchange_turns.
      CREATE TABLE exchanges (
        id           text        PRIMARY KEY,
        asker_id     text        NOT NULL REFERENCES users(id),
        partner_id   text        REFERENCES users(id),
        status       text        NOT NULL,
        length       text        NOT NULL,
        matching     text        NOT NULL,
        prompt       text,
        asked_to     text        REFERENCES users(id),
        created_at   timestamptz NOT NULL,
        matched_at   timestamptz,
        due_at       timestamptz NOT NULL,
        completed_at timestamptz,
        ended_at     timestamptz,
        ended_by     text,
        kept_by      text[]      NOT NULL DEFAULT '{}',
        merged_into  text
      );
      CREATE INDEX exchanges_matching ON exchanges (status, created_at);
      CREATE INDEX exchanges_people ON exchanges (asker_id, partner_id);
      CREATE TABLE exchange_turns (
        exchange_id  text        NOT NULL REFERENCES exchanges(id),
        user_id      text        NOT NULL REFERENCES users(id),
        step         text        NOT NULL,
        words        text,
        card         text,
        created_at   timestamptz NOT NULL,
        delete_after timestamptz NOT NULL,
        PRIMARY KEY (exchange_id, user_id, step)
      );
      -- Passport stamps: awarded only by the server, once per country and kind.
      CREATE TABLE passport_stamps (
        user_id     text        NOT NULL REFERENCES users(id),
        country     text        NOT NULL,
        kind        text        NOT NULL,
        exchange_id text,
        awarded_at  timestamptz NOT NULL,
        PRIMARY KEY (user_id, country, kind)
      );
      -- One person's yes to keeping in touch; a Mutual Yes is both directions.
      CREATE TABLE keep_in_touch (
        user_id     text        NOT NULL REFERENCES users(id),
        other_id    text        NOT NULL REFERENCES users(id),
        exchange_id text,
        at          timestamptz NOT NULL,
        PRIMARY KEY (user_id, other_id)
      );
    `,
  },  {
    id: '020_exchange_media',
    sql: `
      -- Photo and voice turns (W6.2). Exchange photos go through the same scan as profile photos.
      ALTER TABLE profile_photos ADD COLUMN exchange_id text;
      ALTER TABLE exchange_turns ADD COLUMN photo_id text;
      ALTER TABLE exchange_turns ADD COLUMN media_id text;
      ALTER TABLE media_items ADD COLUMN content_type text;
      -- Languages a person chooses to show for Shared language (at most five).
      ALTER TABLE users ADD COLUMN languages text[] NOT NULL DEFAULT '{}';
      -- Private feedback after a Yuhshi: never shown to the other person.
      CREATE TABLE exchange_feedback (
        exchange_id text        NOT NULL REFERENCES exchanges(id),
        user_id     text        NOT NULL REFERENCES users(id),
        about_id    text        NOT NULL REFERENCES users(id),
        choices     text[]      NOT NULL,
        at          timestamptz NOT NULL,
        PRIMARY KEY (exchange_id, user_id)
      );
    `,
  },  {
    id: '021_save_ok',
    sql: `
      -- Create and Save (L27): the person who sent a turn says whether the other person may save it.
      ALTER TABLE exchange_turns ADD COLUMN save_ok boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '022_video_turns',
    sql: `
      -- Video and sign-language turns (W6.4, L27). Voice notes are 'voice' and shown at once; videos wait for
      -- Yuhshi's own scan of sampled frames, like photos ('checking', 'held', 'shown', 'refused', 'escalated').
      ALTER TABLE media_items ADD COLUMN kind text NOT NULL DEFAULT 'voice';
      ALTER TABLE media_items ADD COLUMN status text NOT NULL DEFAULT 'shown';
      ALTER TABLE media_items ADD COLUMN seconds real;
      ALTER TABLE media_items ADD COLUMN width integer;
      ALTER TABLE media_items ADD COLUMN height integer;
      ALTER TABLE media_items ADD COLUMN reason text;
      ALTER TABLE media_items ADD COLUMN rule text;
      ALTER TABLE media_items ADD COLUMN scanned_by text;
      ALTER TABLE media_items ADD COLUMN checked_at timestamptz;
      ALTER TABLE media_items ADD COLUMN scan_attempts integer NOT NULL DEFAULT 0;
      CREATE INDEX media_items_checking ON media_items (stored_at) WHERE status = 'checking';
      ALTER TABLE exchange_turns ADD COLUMN video_id text;
      ALTER TABLE exchange_turns ADD COLUMN signed boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '023_video_posts',
    sql: `
      -- YuhGlints and YuhYarns (L28). Copies made on the phone, cleaned on the server, checked frame by frame before
      -- anyone sees them; a person reviews a new account's first 3 public videos and anything a check holds.
      CREATE TABLE video_uploads (
        id           text        PRIMARY KEY,
        owner_id     text        NOT NULL REFERENCES users(id),
        format       text        NOT NULL,
        copy         text        NOT NULL,
        storage_key  text        NOT NULL,
        content_type text        NOT NULL,
        bytes        bigint      NOT NULL,
        seconds      real        NOT NULL,
        width        integer     NOT NULL,
        height       integer     NOT NULL,
        created_at   timestamptz NOT NULL,
        used_by      text
      );
      CREATE TABLE video_posts (
        id              text        PRIMARY KEY,
        owner_id        text        NOT NULL REFERENCES users(id),
        format          text        NOT NULL,
        status          text        NOT NULL,
        visibility      text        NOT NULL,
        comments        text        NOT NULL,
        hold_comments   boolean     NOT NULL DEFAULT false,
        open_to_requests boolean    NOT NULL DEFAULT false,
        title           text,
        description     text,
        language        text,
        country         text,
        seconds         real        NOT NULL,
        width           integer     NOT NULL,
        height          integer     NOT NULL,
        copies          jsonb       NOT NULL,
        cover_key       text,
        rule            text,
        reason          text,
        scanned_by      text,
        scan_attempts   integer     NOT NULL DEFAULT 0,
        reviewed_by     text,
        appealed        boolean     NOT NULL DEFAULT false,
        removed_at      timestamptz,
        created_at      timestamptz NOT NULL,
        posted_at       timestamptz,
        deleted_at      timestamptz
      );
      CREATE INDEX video_posts_feed ON video_posts (format, posted_at) WHERE status = 'posted';
      CREATE INDEX video_posts_owner ON video_posts (owner_id, created_at);
      CREATE TABLE video_reactions (
        video_id text NOT NULL REFERENCES video_posts(id),
        user_id  text NOT NULL REFERENCES users(id),
        kind     text NOT NULL,
        at       timestamptz NOT NULL,
        PRIMARY KEY (video_id, user_id)
      );
      CREATE TABLE video_comments (
        id       text PRIMARY KEY,
        video_id text NOT NULL REFERENCES video_posts(id),
        user_id  text NOT NULL REFERENCES users(id),
        words    text NOT NULL,
        status   text NOT NULL,
        at       timestamptz NOT NULL
      );
      CREATE INDEX video_comments_video ON video_comments (video_id, at);
      -- Keep up with: private both ways, no public list or number.
      CREATE TABLE keep_up (
        user_id    text NOT NULL REFERENCES users(id),
        creator_id text NOT NULL REFERENCES users(id),
        at         timestamptz NOT NULL,
        PRIMARY KEY (user_id, creator_id)
      );
      -- Viewing history: used only to make sets, kept 90 days, seen, paused and cleared by the person.
      CREATE TABLE video_views (
        user_id  text NOT NULL REFERENCES users(id),
        video_id text NOT NULL REFERENCES video_posts(id),
        at       timestamptz NOT NULL,
        PRIMARY KEY (user_id, video_id)
      );
      CREATE TABLE video_hidden (
        user_id  text NOT NULL REFERENCES users(id),
        target   text NOT NULL,
        at       timestamptz NOT NULL,
        PRIMARY KEY (user_id, target)
      );
      ALTER TABLE users ADD COLUMN video_history_paused boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '024_loudness',
    sql: `
      -- Even volume (registers/video.v1.json loudness): how loud each video and voice note is, measured once when it
      -- arrives (ITU-R BS.1770-4), so every player can play it at the same level. Removed with the file.
      ALTER TABLE video_uploads ADD COLUMN loudness jsonb;
      ALTER TABLE video_posts ADD COLUMN loudness jsonb;
      ALTER TABLE video_posts ADD COLUMN music boolean NOT NULL DEFAULT false;
      ALTER TABLE media_items ADD COLUMN loudness jsonb;
    `,
  },
  {
    id: '025_captions',
    sql: `
      -- Captions and dual captions (registers/video.v1.json captions): up to two languages of timed lines, written by
      -- the creator or made on the phone (marked machine-made). Kept with the video and removed with it.
      ALTER TABLE video_posts ADD COLUMN captions jsonb;
    `,
  },
  {
    id: '026_save_to_phone',
    sql: `
      -- Save to phone for Glints and Yarns (registers/video.v1.json saveToPhone): others may save a video only when its
      -- creator allows it. Off by default.
      ALTER TABLE video_posts ADD COLUMN saveable boolean NOT NULL DEFAULT false;
    `,
  },

  {
    id: '027_sign_in_security',
    sql: `
      -- Sign-Up and Sign-In Framework (owner, 2026-12-03). Email or phone, each confirmed with a 6-digit code; the other
      -- asked as a second way back in (Do later allowed). Phone numbers are sealed (AES-GCM, key in the vault) and found
      -- by a keyed hash; never shown to other members, searched or used to find contacts.
      ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
      ALTER TABLE users ADD COLUMN email_confirmed_at timestamptz;
      UPDATE users SET email_confirmed_at = created_at WHERE email IS NOT NULL;
      ALTER TABLE users ADD COLUMN phone_hash text UNIQUE;
      ALTER TABLE users ADD COLUMN phone_sealed text;
      ALTER TABLE users ADD COLUMN phone_last2 text;
      ALTER TABLE users ADD COLUMN phone_confirmed_at timestamptz;
      -- Passwords: Argon2id only, never the password.
      ALTER TABLE users ADD COLUMN password_hash text;
      ALTER TABLE users ADD COLUMN password_set_at timestamptz;
      -- Sign-up: finished when the person agrees; an unfinished account can only continue sign-up.
      ALTER TABLE users ADD COLUMN signup_completed_at timestamptz;
      UPDATE users SET signup_completed_at = created_at;
      -- "Keep your account safe": Do later and its reminders.
      ALTER TABLE users ADD COLUMN safe_later_at timestamptz;
      ALTER TABLE users ADD COLUMN safe_snoozed_until timestamptz;
      ALTER TABLE users ADD COLUMN safe_card_dismissed_at timestamptz;
      ALTER TABLE users ADD COLUMN safe_notified_at timestamptz;
      -- After a recovery: 24 restricted hours.
      ALTER TABLE users ADD COLUMN restricted_until timestamptz;
      -- "Someone else got into my account": everything stops until recovery.
      ALTER TABLE users ADD COLUMN frozen_at timestamptz;
      -- Sessions: how they started, Confirm it's you, and the end of a session that was removed.
      ALTER TABLE sessions ADD COLUMN confirmed_until timestamptz;
      ALTER TABLE sessions ADD COLUMN remember boolean NOT NULL DEFAULT true;
      -- 6-digit codes, by email or text message: only a hash of the code and of where it went.
      CREATE TABLE sign_in_codes (
        id          text        PRIMARY KEY,
        purpose     text        NOT NULL CHECK (purpose IN ('sign-in', 'add-contact', 'confirm', 'recover')),
        channel     text        NOT NULL CHECK (channel IN ('email', 'phone')),
        target_hash text        NOT NULL,
        target      text,
        code_hash   text        NOT NULL,
        user_id     text,
        tries       integer     NOT NULL DEFAULT 0,
        next_path   text,
        shared      boolean     NOT NULL DEFAULT false,
        created_at  timestamptz NOT NULL,
        expires_at  timestamptz NOT NULL,
        used_at     timestamptz
      );
      CREATE INDEX sign_in_codes_target ON sign_in_codes (target_hash, created_at);
      -- Wrong tries: a growing wait after 5, never a wipe. Keyed by account or by a hash of what was typed.
      CREATE TABLE sign_in_waits (
        key        text        PRIMARY KEY,
        failures   integer     NOT NULL DEFAULT 0,
        wait_until timestamptz,
        updated_at timestamptz NOT NULL
      );
      -- One recovery code and 10 backup codes, each kept only as a hash and used once.
      CREATE TABLE recovery_codes (
        user_id    text        NOT NULL REFERENCES users (id),
        kind       text        NOT NULL CHECK (kind IN ('recovery', 'backup')),
        code_hash  text        NOT NULL,
        created_at timestamptz NOT NULL,
        used_at    timestamptz,
        PRIMARY KEY (user_id, code_hash)
      );
      -- The 3 Passport Friends a person chose to help them back in; 2 must approve.
      CREATE TABLE recovery_friends (
        user_id    text        NOT NULL REFERENCES users (id),
        friend_id  text        NOT NULL REFERENCES users (id),
        added_at   timestamptz NOT NULL,
        PRIMARY KEY (user_id, friend_id)
      );
      -- Getting back in: the way, its wait, approvals, and the one-time secret that finishes it on the new device.
      CREATE TABLE recovery_requests (
        id           text        PRIMARY KEY,
        user_id      text        NOT NULL REFERENCES users (id),
        method       text        NOT NULL,
        status       text        NOT NULL CHECK (status IN ('waiting-approvals', 'waiting', 'ready', 'done', 'cancelled', 'refused')),
        secret_hash  text        NOT NULL,
        ready_at     timestamptz,
        partner_ref  text,
        approvals    text[]      NOT NULL DEFAULT '{}',
        created_at   timestamptz NOT NULL,
        ended_at     timestamptz
      );
      CREATE INDEX recovery_requests_user ON recovery_requests (user_id, created_at);
      -- Approve on another device and QR sign-in: the new device waits; a signed-in device approves.
      CREATE TABLE device_approvals (
        id           text        PRIMARY KEY,
        user_id      text,
        code_hash    text        NOT NULL,
        poll_hash    text        NOT NULL,
        device_name  text,
        status       text        NOT NULL CHECK (status IN ('waiting', 'approved', 'declined', 'used')),
        approved_by  text,
        created_at   timestamptz NOT NULL,
        expires_at   timestamptz NOT NULL
      );
    `,
  },
  {
    id: '028_identity_partner_result',
    sql: `
      -- Real ID-check partners (Sign-Up and Sign-In Framework, decision F): a partner that answers by callback leaves
      -- only yes or no here, already compared with the account's real name. The partner's reference is kept sealed.
      ALTER TABLE recovery_requests ADD COLUMN partner_outcome text CHECK (partner_outcome IN ('match', 'no-match', 'failed'));
    `,
  },
  {
    id: '029_two_step',
    sql: `
      -- Two-step check, 2FA (Sign-Up and Sign-In Framework; owner, 2026-12-03): an authenticator app (TOTP, the secret
      -- sealed with the vault key) or a security key (a WebAuthn credential that never signs in alone). A device that
      -- passed the check is trusted for 30 days by a token kept only as a hash.
      ALTER TABLE users ADD COLUMN totp_sealed text;
      ALTER TABLE users ADD COLUMN totp_pending_sealed text;
      ALTER TABLE users ADD COLUMN totp_on_at timestamptz;
      ALTER TABLE users ADD COLUMN totp_last_step bigint;
      ALTER TABLE passkeys ADD COLUMN kind text NOT NULL DEFAULT 'passkey' CHECK (kind IN ('passkey', 'security-key'));
      ALTER TABLE sign_in_flows ADD COLUMN trust_hash text;
      CREATE TABLE trusted_devices (
        id          text        PRIMARY KEY,
        user_id     text        NOT NULL REFERENCES users (id),
        token_hash  text        NOT NULL UNIQUE,
        created_at  timestamptz NOT NULL,
        expires_at  timestamptz NOT NULL
      );
      CREATE INDEX trusted_devices_user ON trusted_devices (user_id);
      CREATE TABLE two_step_tickets (
        id           text        PRIMARY KEY,
        token_hash   text        NOT NULL UNIQUE,
        user_id      text        NOT NULL REFERENCES users (id),
        method       text        NOT NULL,
        is_new       boolean     NOT NULL DEFAULT false,
        next_path    text,
        shared       boolean     NOT NULL DEFAULT false,
        device_name  text,
        tries        integer     NOT NULL DEFAULT 0,
        created_at   timestamptz NOT NULL,
        expires_at   timestamptz NOT NULL,
        used_at      timestamptz
      );
    `,
  },

];

export async function migrate(db: Db): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id));
  const applied: string[] = [];
  for (const m of migrations) {
    if (done.has(m.id)) continue;
    await db.transaction(async (tx) => {
      for (const statement of splitSql(m.sql)) await tx.query(statement);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
    });
    applied.push(m.id);
  }
  return applied;
}

/** Splits a migration into statements, keeping $$ function bodies whole. */
function splitSql(sql: string): string[] {
  const out: string[] = [];
  let current = '';
  let inBody = false;
  for (const line of sql.split('\n')) {
    if (line.trim().startsWith('--')) continue;
    if ((line.match(/\$\$/g) ?? []).length % 2 === 1) inBody = !inBody;
    current += line + '\n';
    if (!inBody && line.trim().endsWith(';')) {
      out.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
