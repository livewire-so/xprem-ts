// Port of 20260717100100_seed_first_admin_user.go (goose
// AddMigrationContext: transactional). The registration is the
// exported seedFirstAdminUserMigration unit; the composition root
// collects it in filename order instead of Go's init().

import { configLogger, getenv } from "../../../../config/config.ts";
import { sprintf } from "../../../gostd/fmt.ts";
import { toLower, trimSpace } from "../../../gostd/strings.ts";
import {
  hashPassword,
  passwordPolicyDescription,
  validatePasswordPolicy,
} from "../../../crypto/password.ts";
import { newUuidString } from "../../../repository/pgtypes.ts";
import { PortError } from "../../../types/errors.ts";
import type { MigrationUnit } from "../migrations.ts";
import type { Executor } from "../pgdb/runtime.ts";

// SeedAdminDeps is the injected entropy for the seeded user's id
// (PORTING.md section 8: UUID generation is injected, never a
// direct crypto.randomUUID in mirrored code). Without it the
// migration fails closed rather than inventing an id source.
export interface SeedAdminDeps {
  newUuid: () => string;
}

export function defaultSeedAdminDeps(): SeedAdminDeps {
  return { newUuid: () => newUuidString() };
}

let deps: SeedAdminDeps | null = null;

export function initSeedFirstAdminUserMigration(
  injected: SeedAdminDeps | null,
): void {
  deps = injected;
}

// normalizeEmail is repository.NormalizeEmail.
function normalizeEmail(email: string): string {
  return toLower(trimSpace(email));
}

// isPlainEmailAddress is the net/mail ParseAddress check this
// migration needs: the input must be a bare addr-spec, because the
// stored string is matched against login lookups verbatim. A
// mailbox form ("Admin <admin@acme.dev>") parses in Go but its
// Address differs from the input, so it is rejected here too, as
// are display names, comments and group forms.
//
// Go equivalence, not RFC-hostname strictness: net/mail parses
// both the local part and the domain as dot-atom text over the
// atext set, so an underscore domain (admin@acme_dev.com), a
// hyphen-edged label and a single-label domain are all accepted
// exactly as Go accepts them, while empty labels (leading,
// trailing or doubled dots) are rejected on both sides.
// Quoted-string local parts and address-literal domains, which Go
// accepts as bare forms, are accepted; non-ASCII is rejected, as
// Go's atext is ASCII-only.
const dotAtom =
  /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/;

function isPlainEmailAddress(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) {
    return false;
  }
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.startsWith('"')) {
    // Quoted-string: printable ASCII qtext or quoted-pairs.
    if (!/^"(?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*"$/.test(local)) {
      return false;
    }
  } else if (!dotAtom.test(local)) {
    return false;
  }
  if (domain.startsWith("[")) {
    // Address literal: dtext excludes brackets, backslash, space.
    return /^\[[\x21-\x5a\x5e-\x7e]+\]$/.test(domain);
  }
  return dotAtom.test(domain);
}

// resolveSeedAdminCredentials reads and validates the bootstrap
// pair. Missing or malformed values are the fail-fast: the runner
// surfaces the error and the server refuses to boot until the
// operator sets them.
export function resolveSeedAdminCredentials(): [string, string] {
  const email = normalizeEmail(getenv("ADMIN_EMAIL"));
  const password = getenv("ADMIN_PASSWORD");
  if (email === "" || password === "") {
    throw new PortError(
      "control-plane mode requires both ADMIN_EMAIL and ADMIN_PASSWORD to be set: " +
        "they create the first admin user of the dashboard. Set them and restart the server " +
        "(they can be removed once this migration has run)",
    );
  }
  if (!isPlainEmailAddress(email)) {
    throw new PortError(
      sprintf(
        "ADMIN_EMAIL %q is not a plain email address, use the bare form, e.g. admin@example.com",
        email,
      ),
    );
  }
  // Hold the first admin's bootstrap password to the same policy
  // other dashboard users face in the UI, and
  // spell the whole policy out: the operator reading this log has
  // no checklist in front of them.
  try {
    validatePasswordPolicy(password);
  } catch (err) {
    throw new PortError(
      sprintf(
        "ADMIN_PASSWORD seeds the first dashboard admin and must meet the dashboard password policy (%s): %v. " +
          "Set a compliant ADMIN_PASSWORD and restart the server, it can be changed from the dashboard afterwards",
        passwordPolicyDescription,
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }
  return [email, password];
}

// upSeedFirstAdminUser creates the first dashboard user from
// ADMIN_EMAIL and ADMIN_PASSWORD. In control-plane mode dashboard
// logins are checked against the users table, so a database with
// no user would be a dashboard nobody can ever enter, that is why
// missing values fail the migration (and the boot) instead of
// being skipped.
//
// The env pair is only read here, once: after this migration is
// recorded the dashboard is managed from its own Users page and
// the variables can be dropped from the deployment.
export async function upSeedFirstAdminUser(
  ctx: AbortSignal,
  tx: Executor,
): Promise<void> {
  // A user row can already exist when goose replays history
  // against a restored database whose goose_db_version table was
  // lost. The table being non-empty means the bootstrap already
  // happened, re-seeding could only conflict with it.
  let userCount: bigint;
  try {
    const result = await tx.query("SELECT COUNT(*) FROM users", [], ctx);
    userCount = BigInt(result.rows[0]?.[0] as string);
  } catch (err) {
    throw new PortError(
      sprintf(
        "failed to count existing users: %v",
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }
  if (userCount > 0n) {
    configLogger().printf(
      "⏭️ [DATABASE] Users already exist, skipping first admin user creation.",
    );
    return;
  }

  const [email, password] = resolveSeedAdminCredentials();

  if (deps === null) {
    throw new PortError("seed first admin user: no UUID source is wired");
  }

  const passwordHash = await hashPassword(password);

  try {
    await tx.query(
      "INSERT INTO users (id, email, password_hash, is_admin) VALUES ($1, $2, $3, TRUE)",
      [deps.newUuid(), email, passwordHash],
      ctx,
    );
  } catch (err) {
    throw new PortError(
      sprintf(
        "failed to create the first admin user: %v",
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }
  configLogger().printf(
    "👤 [DATABASE] Created the first admin user %s from ADMIN_EMAIL/ADMIN_PASSWORD.",
    email,
  );
}

// downSeedFirstAdminUser keeps the users: rolling back the schema
// migration drops the table anyway, and deleting "the seeded
// user" specifically would guess at which row that is.
export async function downSeedFirstAdminUser(
  _ctx: AbortSignal,
  _tx: Executor,
): Promise<void> {}

export const seedFirstAdminUserMigration: MigrationUnit = {
  version: 20260717100100n,
  name: "20260717100100_seed_first_admin_user.go",
  transactional: true,
  up: upSeedFirstAdminUser,
  down: downSeedFirstAdminUser,
};
