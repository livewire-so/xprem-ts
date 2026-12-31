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
package main

import (
	"context"
	"database/sql"
	"flag"
	"fmt"
	"log"
	"os"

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
