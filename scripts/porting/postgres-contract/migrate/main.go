// Command migrate applies the upstream Postgres migrations exactly the
// way production does (goose, postgres dialect, WithAllowMissing,
// session advisory lock on a dedicated connection, and -- like
// internal/router/wire.go -- migrations.SetEngine with a real engine
// before goose runs, so Go migrations that read through the engine,
// e.g. the asset-mapping backfill, actually perform their work
// instead of returning success on a nil engine), with one addition:
// -to stops at a version so the contract harness can seed an old
// schema and then upgrade it. The bucket the backfill reads is the
// env-configured one; the harness points STORAGE_MODE=local at a
// temp directory.
//
// It exists for scripts/porting/postgres-contract/run.mjs. It does not
// modify any migration, schema, or SQL: the SQL files are read from
// internal/database/postgres/migrations and the Go migrations register
// themselves via the blank import, same as production. The only
// divergence from RunDBMigrations is the file source (os.DirFS over the
// repo root instead of the private embed.FS); the file set is the same
// directory.
//
// Usage: go run ./scripts/porting/postgres-contract/migrate -to 0
// DATABASE_URL and ADMIN_EMAIL/ADMIN_PASSWORD come from the environment
// (the seed-admin Go migration requires the latter on a fresh DB).
// EXPECTED_DATABASE, EXPECTED_DATABASE_OID and
// EXPECTED_APPLICATION_NAME are also required: before the lock or
// any migration runs, the connected database identity is verified
// against them, so a URL whose query parameters redirect the
// connection (pgx applies dbname/database after the path) fails
// here instead of writing migrations into the wrong database
// (stage-2 re-review finding 18).
package main

import (
	"context"
	"database/sql"
	"flag"
	"fmt"
	"log"
	"os"
	"strconv"

	"xprem/internal/database"
	"xprem/internal/database/postgres"
	"xprem/internal/database/postgres/migrations"
	"xprem/internal/database/postgres/pgdb"

	"github.com/jackc/pgx/v5/pgxpool"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

func main() {
	to := flag.Int64("to", 0, "migrate up to this version (0 = latest)")
	root := flag.String("root", ".", "repo root containing internal/database/postgres/migrations")
	flag.Parse()

	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		log.Fatal("DATABASE_URL is required")
	}
	expectedDB := os.Getenv("EXPECTED_DATABASE")
	expectedOID, oidErr := strconv.ParseInt(os.Getenv("EXPECTED_DATABASE_OID"), 10, 64)
	expectedApp := os.Getenv("EXPECTED_APPLICATION_NAME")
	if expectedDB == "" || oidErr != nil || expectedApp == "" {
		log.Fatal("EXPECTED_DATABASE, EXPECTED_DATABASE_OID and EXPECTED_APPLICATION_NAME are required (identity check before mutation)")
	}
	db, err := sql.Open("pgx", dbURL)
	if err != nil {
		log.Fatalf("open: %v", err)
	}
	defer db.Close()

	// Production wiring (wire.go): inject the engine before goose.
	pool, err := pgxpool.New(context.Background(), dbURL)
	if err != nil {
		log.Fatalf("pool: %v", err)
	}
	defer pool.Close()

	// Identity before mutation: prove this URL actually connects to
	// the database the harness created (name + OID) under the
	// expected application_name, before SetEngine, the advisory
	// lock, or goose can write anything. The lock and goose
	// connections are opened from the same URL string, so they
	// resolve identically.
	var gotDB, gotApp string
	var gotOID int64
	err = pool.QueryRow(context.Background(),
		`SELECT current_database(),
		        (SELECT oid::bigint FROM pg_database WHERE datname = current_database()),
		        current_setting('application_name')`).Scan(&gotDB, &gotOID, &gotApp)
	if err != nil {
		log.Fatalf("identity query: %v", err)
	}
	if gotDB != expectedDB || gotOID != expectedOID || gotApp != expectedApp {
		log.Fatalf("identity mismatch: connected to database=%s oid=%d application_name=%s, want database=%s oid=%d application_name=%s; refusing to migrate",
			gotDB, gotOID, gotApp, expectedDB, expectedOID, expectedApp)
	}
	fmt.Printf("IDENTITY database=%s oid=%d application_name=%s\n", gotDB, gotOID, gotApp)
	migrations.SetEngine(&database.Engine{Queries: pgdb.New(pool), DB: pool})
	defer migrations.SetEngine(nil)

	goose.SetBaseFS(os.DirFS(*root))
	if err := goose.SetDialect("postgres"); err != nil {
		log.Fatalf("dialect: %v", err)
	}

	release := postgres.AcquireMigrationLock(dbURL, postgres.MigrationLockID)
	defer release()

	dir := "internal/database/postgres/migrations"
	if *to > 0 {
		err = goose.UpTo(db, dir, *to, goose.WithAllowMissing())
	} else {
		err = goose.Up(db, dir, goose.WithAllowMissing())
	}
	if err != nil {
		log.Fatalf("migrate: %v", err)
	}
	version, err := goose.GetDBVersion(db)
	if err != nil {
		log.Fatalf("version: %v", err)
	}
	fmt.Printf("MIGRATED version=%d\n", version)
}
