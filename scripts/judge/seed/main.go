// Command seed is the live judge's database/bucket fixture tool. It is
// driven by scripts/judge/live.mjs (and usable by hand for debugging):
//
//	seed seed            --db-url URL --bucket DIR [--signing-fixture PATH]
//	seed snapshot-db     --db-url URL [--normalize-seed]
//	seed snapshot-bucket --bucket DIR
//	seed create-db       --admin-url URL --name NAME   (exclusive; prints ownership token)
//	seed drop-db         --admin-url URL --name NAME --token TOKEN
//	seed ensure-db       --admin-url URL --name NAME   (stateful judge's dedicated DB only)
//
// Output is JSON on stdout; diagnostics go to stderr. ADMIN_EMAIL,
// ADMIN_PASSWORD and DB_KEYS_MASTER_KEY_B64 are read from the environment
// (test-only defaults are applied when unset so a bare invocation works).
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"xprem/scripts/judge/livekit"
)

func main() {
	if len(os.Args) < 2 {
		fatal("usage: seed <seed|snapshot-db|snapshot-bucket|create-db|drop-db|ensure-db> [flags]")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	switch os.Args[1] {
	case "seed":
		fs := flag.NewFlagSet("seed", flag.ExitOnError)
		dbURL := fs.String("db-url", "", "database URL to migrate and seed")
		bucket := fs.String("bucket", "", "local bucket directory to write")
		fixture := fs.String("signing-fixture", defaultSigningFixture(), "signing.json fixture path")
		_ = fs.Parse(os.Args[2:])
		require(*dbURL != "" && *bucket != "", "--db-url and --bucket are required")
		applyTestEnvDefaults()
		summary, err := livekit.Seed(ctx, *dbURL, *bucket, *fixture)
		if err != nil {
			fatal("seed: %v", err)
		}
		emit(summary)
	case "snapshot-db":
		fs := flag.NewFlagSet("snapshot-db", flag.ExitOnError)
		dbURL := fs.String("db-url", "", "database URL to snapshot")
		normalize := fs.Bool("normalize-seed", false, "normalize seed-volatile values")
		_ = fs.Parse(os.Args[2:])
		require(*dbURL != "", "--db-url is required")
		pool, err := livekit.OpenPool(ctx, *dbURL)
		if err != nil {
			fatal("snapshot-db: %v", err)
		}
		defer pool.Close()
		snapshot, err := livekit.SnapshotDB(ctx, pool)
		if err != nil {
			fatal("snapshot-db: %v", err)
		}
		if *normalize {
			applyTestEnvDefaults()
			normalized, err := livekit.NormalizeSeedSnapshot(snapshot)
			if err != nil {
				fatal("snapshot-db normalize: %v", err)
			}
			snapshot = normalized
		}
		emit(snapshot)
	case "snapshot-bucket":
		fs := flag.NewFlagSet("snapshot-bucket", flag.ExitOnError)
		bucket := fs.String("bucket", "", "local bucket directory to snapshot")
		_ = fs.Parse(os.Args[2:])
		require(*bucket != "", "--bucket is required")
		snapshot, err := livekit.SnapshotBucket(*bucket)
		if err != nil {
			fatal("snapshot-bucket: %v", err)
		}
		emit(snapshot)
	case "create-db":
		fs := flag.NewFlagSet("create-db", flag.ExitOnError)
		adminURL := fs.String("admin-url", "", "maintenance database URL")
		name := fs.String("name", "", "database name to create exclusively")
		_ = fs.Parse(os.Args[2:])
		require(*adminURL != "" && *name != "", "--admin-url and --name are required")
		token, err := livekit.CreateOwnedDatabase(ctx, *adminURL, *name)
		if err != nil {
			fatal("create-db: %v", err)
		}
		emit(map[string]string{"database": *name, "state": "created", "token": token})
	case "ensure-db":
		fs := flag.NewFlagSet("ensure-db", flag.ExitOnError)
		adminURL := fs.String("admin-url", "", "maintenance database URL")
		name := fs.String("name", "", "database name to create")
		_ = fs.Parse(os.Args[2:])
		require(*adminURL != "" && *name != "", "--admin-url and --name are required")
		if err := livekit.EnsureDatabase(ctx, *adminURL, *name); err != nil {
			fatal("ensure-db: %v", err)
		}
		emit(map[string]string{"database": *name, "state": "present"})
	case "drop-db":
		fs := flag.NewFlagSet("drop-db", flag.ExitOnError)
		adminURL := fs.String("admin-url", "", "maintenance database URL")
		name := fs.String("name", "", "database name to drop")
		token := fs.String("token", "", "ownership token from create-db")
		_ = fs.Parse(os.Args[2:])
		require(*adminURL != "" && *name != "" && *token != "",
			"--admin-url, --name and --token are required (only owned databases are dropped)")
		if err := livekit.DropOwnedDatabase(ctx, *adminURL, *name, *token); err != nil {
			fatal("drop-db: %v", err)
		}
		emit(map[string]string{"database": *name, "state": "dropped"})
	default:
		fatal("unknown subcommand %q", os.Args[1])
	}
}

func defaultSigningFixture() string {
	if path := os.Getenv("JUDGE_SIGNING_FIXTURE"); path != "" {
		return path
	}
	// Relative to the repository root, where live.mjs runs.
	return filepath.Join("scripts", "judge", "fixtures", "signing.json")
}

// Test-only defaults, shared with live.mjs: the first-admin seed migration
// and signing-key sealing need these set, and every judge run must use the
// same values on both sides.
func applyTestEnvDefaults() {
	defaults := map[string]string{
		"ADMIN_EMAIL":            "judge-admin@example.com",
		"ADMIN_PASSWORD":         "Judge-Admin-Password-1!",
		"DB_KEYS_MASTER_KEY_B64": "anVkZ2UtbWFzdGVyLWtleS0zMi1ieXRlcy10ZXN0ISE=",
	}
	for key, value := range defaults {
		if os.Getenv(key) == "" {
			_ = os.Setenv(key, value)
		}
	}
}

func emit(value any) {
	encoder := json.NewEncoder(os.Stdout)
	if err := encoder.Encode(value); err != nil {
		fatal("encode output: %v", err)
	}
}

func require(ok bool, message string) {
	if !ok {
		fatal("%s", message)
	}
}

func fatal(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "seed: "+format+"\n", args...)
	os.Exit(1)
}
