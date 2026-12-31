// Command migrate applies the upstream Postgres migrations exactly the
// way internal/database/postgres.RunDBMigrations does (goose, postgres
// dialect, WithAllowMissing, session advisory lock on a dedicated
// connection), with one addition: -to stops at a version so the
// contract harness can seed an old schema and then upgrade it.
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
	"database/sql"
	"flag"
	"fmt"
	"log"
	"os"

	"xprem/internal/database/postgres"
	_ "xprem/internal/database/postgres/migrations"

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
